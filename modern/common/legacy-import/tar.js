import { createGunzip, gunzipSync } from 'node:zlib';
import { normalizeTarOptions, parseTarBuffer } from './tar-core.js';

/**
 * 异步流式解压 gzip，达到 maxBytes 上限时立刻中止，不阻塞事件循环。
 * @param {Uint8Array} input
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
function gunzipBoundedAsync(input, maxBytes) {
  return new Promise((resolve, reject) => {
    const gunzip = createGunzip({ maxOutputLength: maxBytes });
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (message) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      gunzip.destroy();
      reject(new Error(message));
    };

    gunzip.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail('归档解压失败或超出允许体积上限。');
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on('error', () => fail('归档解压失败或超出允许体积上限。'));
    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      const merged = Buffer.concat(chunks, total);
      chunks.length = 0;
      resolve(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
    });
    gunzip.end(input);
  });
}

/**
 * 纯 JS 只读解析 POSIX ustar / PAX / GNU tar（同步版，自动支持 gzip 压缩的 .tar.gz / .tgz）。
 * 绝不写入磁盘，自动剥离旧版导出的 storage/ 顶层前缀，严格阻断路径穿越与符号链接。
 * @param {Uint8Array} input
 * @param {number | { maxBytes?: number, maxEntries?: number }} [optionsOrMaxBytes]
 * @returns {Map<string, Uint8Array>}
 */
export function extractTarToMap(input, optionsOrMaxBytes) {
  const { maxBytes, maxEntries } = normalizeTarOptions(optionsOrMaxBytes);
  if (!(input instanceof Uint8Array) || input.byteLength < 2) {
    throw new Error('请选择有效的旧版 TAR 导出归档。');
  }
  const isGzip = input[0] === 0x1f && input[1] === 0x8b;
  let bytes;
  if (isGzip) {
    try {
      bytes = new Uint8Array(gunzipSync(input, { maxOutputLength: maxBytes }));
    } catch {
      throw new Error('归档解压失败或超出允许体积上限。');
    }
  } else {
    if (input.byteLength > maxBytes) throw new Error('归档文件超出允许体积上限。');
    bytes = input;
  }
  return parseTarBuffer(bytes, maxBytes, maxEntries);
}

/**
 * 纯 JS 只读解析 POSIX ustar / PAX / GNU tar（异步流式版，适用于云端服务与桌面大归档导入）。
 * @param {Uint8Array} input
 * @param {number | { maxBytes?: number, maxEntries?: number }} [optionsOrMaxBytes]
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function extractTarToMapAsync(input, optionsOrMaxBytes) {
  const { maxBytes, maxEntries } = normalizeTarOptions(optionsOrMaxBytes);
  if (!(input instanceof Uint8Array) || input.byteLength < 2) {
    throw new Error('请选择有效的旧版 TAR 导出归档。');
  }
  const isGzip = input[0] === 0x1f && input[1] === 0x8b;
  let bytes;
  if (isGzip) {
    bytes = await gunzipBoundedAsync(input, maxBytes);
  } else {
    if (input.byteLength > maxBytes) throw new Error('归档文件超出允许体积上限。');
    bytes = input;
  }
  return parseTarBuffer(bytes, maxBytes, maxEntries);
}
