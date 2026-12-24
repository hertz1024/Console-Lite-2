import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { constants, createGzip } from 'node:zlib';

export const fileKind = 'console-lite-meeting';
export const maxDocumentBytes = 512 * 1024 * 1024;
export const chunkBytes = 3 * 1024 * 1024;

async function* archiveChunks(draft, readChunks) {
  const { files, ...snapshot } = draft;
  let size = 0;
  function count(chunk) {
    size += Buffer.byteLength(chunk);
    if (size > maxDocumentBytes) throw new Error('会议附件过大。请移除不需要的文件后再保存。');
    return chunk;
  }

  const metadata = JSON.stringify({ kind: fileKind, version: 1, ...snapshot });
  yield count(`${metadata.slice(0, -1)},"files":[`);
  for (const [index, file] of files.entries()) {
    const { id, name, type, page } = file;
    const entry = JSON.stringify({ id, name, type, page });
    yield count(`${index ? ',' : ''}${entry.slice(0, -1)},"data":"`);
    const encoder = new StringDecoder('base64');
    let hasData = false;
    for await (const bytes of readChunks(file)) {
      if (!bytes.byteLength) continue;
      hasData = true;
      yield count(encoder.write(bytes));
    }
    if (!hasData) throw new Error(`附件 ${file.name} 缺失。`);
    yield count(`${encoder.end()}"}`);
  }
  yield count(']}');
}

// 两个入口都写入临时文件。桌面版保存后替换原件，迁移命令只创建新文件。
export function writeArchive(path, draft, readChunks) {
  return pipeline(
    archiveChunks(draft, readChunks),
    createGzip({ level: constants.Z_BEST_SPEED }),
    createWriteStream(path, { flags: 'wx', flush: true }),
  );
}
