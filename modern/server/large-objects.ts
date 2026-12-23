import { Readable } from 'node:stream';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './database.js';
import { AppError } from './errors.js';
import { matchesFileMagic, normalizeUploadMimeType, type MeetingFileKind } from './files.js';

// PostgreSQL Large Object 读写标志与分块大小（64 KiB），保持单次上传/下载常数内存占用。
const INV_WRITE = 0x00020000;
const INV_READ = 0x00040000;
export const LARGE_OBJECT_CHUNK_BYTES = 64 * 1024;

function parseOid(raw: string | number): string {
  const text = String(raw);
  if (!/^\d+$/.test(text) || Number(text) <= 0) {
    throw new Error(`Invalid PostgreSQL Large Object OID: ${text}`);
  }
  return text;
}

async function createAndOpenWrite(client: PoolClient): Promise<{ oid: string; fd: number }> {
  const { rows: [created] } = await client.query<{ oid: string }>('select lo_create(0)::text as oid');
  const oid = parseOid(created!.oid);
  const { rows: [opened] } = await client.query<{ fd: number }>('select lo_open($1::oid, $2::int) as fd', [oid, INV_WRITE]);
  return { oid, fd: opened!.fd };
}

async function writeChunked(client: PoolClient, fd: number, buffer: Buffer): Promise<void> {
  for (let offset = 0; offset < buffer.length; offset += LARGE_OBJECT_CHUNK_BYTES) {
    const slice = offset === 0 && buffer.length <= LARGE_OBJECT_CHUNK_BYTES
      ? buffer
      : buffer.subarray(offset, Math.min(offset + LARGE_OBJECT_CHUNK_BYTES, buffer.length));
    await client.query('select lowrite($1::int, $2::bytea)', [fd, slice]);
  }
}

/**
 * 将内存 Buffer 按 64 KiB 分块写入 PostgreSQL Large Object（供旧版归档批量导入使用，避免 bytea[] hex 翻倍内存）。
 */
export async function writeLargeObjectFromBuffer(client: PoolClient, buffer: Buffer): Promise<string> {
  const { oid, fd } = await createAndOpenWrite(client);
  await writeChunked(client, fd, buffer);
  await client.query('select lo_close($1::int)', [fd]);
  return oid;
}

/**
 * 将 HTTP 上传流边校验边分块写入独立短事务的 PostgreSQL Large Object：
 * - 上传网络 I/O 期间不持有会议行锁，杜绝慢速上传阻塞同场会议操作；
 * - 任一校验失败或断流立即回滚事务，PostgreSQL 自动丢弃未提交 LO；
 * - 若后续绑定事务失败，调用方须调用 unlinkLargeObjectBestEffort 回收。
 */
export async function streamUploadToLargeObject(
  pool: Pool,
  stream: AsyncIterable<Buffer | Uint8Array>,
  contentType: string,
  declaredSizeBytes?: number,
): Promise<{ oid: string; kind: MeetingFileKind; mimeType: string; sizeBytes: number }> {
  const { kind, mimeType, maxBytes } = normalizeUploadMimeType(contentType);
  if (declaredSizeBytes !== undefined && declaredSizeBytes > maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
    );
  }

  return transaction(pool, async (client) => {
    const { oid, fd } = await createAndOpenWrite(client);
    let sizeBytes = 0;
    let magicChecked = kind === 'markdown';
    const headChunks: Buffer[] = [];
    let headLen = 0;
    const utf8Decoder = kind === 'markdown' ? new TextDecoder('utf-8', { fatal: true }) : null;

    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      if (chunk.length === 0) continue;

      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) {
        throw new AppError(
          413,
          'FILE_TOO_LARGE',
          kind === 'markdown' ? 'Markdown 文档不能超过 2 MB。' : '单个资料文件不能超过 20 MB。',
        );
      }

      if (kind === 'markdown') {
        if (chunk.includes(0)) {
          throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
        }
        try {
          utf8Decoder!.decode(chunk, { stream: true });
        } catch {
          throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
        }
      } else if (!magicChecked) {
        const needed = Math.min(chunk.length, 16 - headLen);
        if (needed > 0) {
          headChunks.push(chunk.subarray(0, needed));
          headLen += needed;
        }
        if (headLen >= 16) {
          const head = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks, headLen);
          if (!matchesFileMagic(head, mimeType)) {
            throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
          }
          magicChecked = true;
          headChunks.length = 0;
        }
      }

      await writeChunked(client, fd, chunk);
    }

    if (sizeBytes === 0) {
      throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
    }
    if (kind === 'markdown') {
      try {
        utf8Decoder!.decode();
      } catch {
        throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
      }
    } else if (!magicChecked) {
      const head = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks, headLen);
      if (!matchesFileMagic(head, mimeType)) {
        throw new AppError(400, 'INVALID_FILE_TYPE', '仅支持有效的 PDF、Markdown (.md) 或 PNG／JPEG／GIF／WebP 图片。');
      }
    }

    await client.query('select lo_close($1::int)', [fd]);
    return { oid, kind, mimeType, sizeBytes };
  });
}

/**
 * 兜底清理未能成功绑定到 meeting_files 的临时 Large Object。
 */
export async function unlinkLargeObjectBestEffort(pool: Pool, oid: string): Promise<void> {
  try {
    await pool.query('select lo_unlink($1::oid)', [oid]);
  } catch {
    // 忽略对象已不存在或兜底回收失败，避免覆盖原始业务错误。
  }
}

/**
 * 将已打开的 PostgreSQL 只读事务中的 Large Object 包装为 Node Readable 流。
 * 无论是正常读完、读取报错还是 HTTP 客户端提前断开，均保证等待当前 loread 查询完成后
 * 执行 lo_close -> rollback -> client.release()，彻底杜绝连接泄漏或并发释放异常。
 */
export async function createLargeObjectReadStream(client: PoolClient, oid: string): Promise<Readable> {
  const { rows: [opened] } = await client.query<{ fd: number }>('select lo_open($1::oid, $2::int) as fd', [oid, INV_READ]);
  const fd = opened!.fd;
  let closed = false;
  let finalizePromise: Promise<void> | null = null;
  let activeQuery: Promise<unknown> | null = null;
  let reading = false;
  let streamRef: Readable | null = null;

  const finalize = (skipLoClose = false): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    closed = true;
    finalizePromise = (async () => {
      if (activeQuery) {
        try {
          await activeQuery;
        } catch {
          // 忽略中断时在途查询的错误。
        }
      }
      let releaseError: Error | undefined;
      if (!skipLoClose) {
        try {
          await client.query('select lo_close($1::int)', [fd]);
        } catch {
          // 事务即将回滚，句柄将随事务结束自动释放。
        }
      }
      try {
        await client.query('rollback');
      } catch {
        releaseError = new Error('PostgreSQL read transaction could not be rolled back.');
      } finally {
        client.release(releaseError);
      }
    })();
    return finalizePromise;
  };

  const stream = new Readable({
    highWaterMark: LARGE_OBJECT_CHUNK_BYTES,
    read() {
      if (closed || reading) return;
      reading = true;
      const run = async () => {
        try {
          const promise = client.query<{ chunk: Buffer }>('select loread($1::int, $2::int) as chunk', [fd, LARGE_OBJECT_CHUNK_BYTES]);
          activeQuery = promise;
          const { rows: [row] } = await promise;
          activeQuery = null;
          if (closed) return;
          const chunk = row?.chunk;
          if (!chunk || chunk.length === 0) {
            closed = true;
            await finalize(false);
            streamRef?.push(null);
            return;
          }
          reading = false;
          streamRef?.push(chunk);
        } catch (error) {
          activeQuery = null;
          const err = error instanceof Error ? error : new Error('Failed to read PostgreSQL Large Object.');
          await finalize(true);
          streamRef?.destroy(err);
        }
      };
      void run();
    },
    destroy(error, callback) {
      void finalize(Boolean(error)).then(() => callback(error), (err) => callback(err instanceof Error ? err : error));
    },
  });
  streamRef = stream;
  return stream;
}
