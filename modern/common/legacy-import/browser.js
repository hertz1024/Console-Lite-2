import { estimatePdfPageCount, parseLegacyStorage } from './archive-core.js';
import { normalizeTarOptions, parseTarBuffer } from './tar-core.js';

export { estimatePdfPageCount };

/**
 * 在浏览器环境使用原生 DecompressionStream 流式解压 gzip，达到 maxBytes 立刻中止防解压炸弹。
 * @param {Uint8Array} input
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
async function gunzipBrowserBounded(input, maxBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前浏览器不支持 .tar.gz 解压，请先解压为 .tar 后重试。');
  }
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('归档解压失败或超出允许体积上限。');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('体积上限')) throw error;
    throw new Error('归档解压失败或超出允许体积上限。');
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 浏览器端纯 JS 只读解析旧版 .tar / .tar.gz 归档（零 Node 依赖，绕开边缘 Worker 128 MB 内存限制）。
 * @param {Uint8Array} input
 * @param {{ maxBytes?: number, maxEntries?: number, targetConferenceId?: string, maxConferences?: number, maxFilesPerConference?: number, maxDbDecompressedBytes?: number }} [options]
 */
export async function readLegacyTarBytesInBrowser(input, options = {}) {
  const { maxBytes, maxEntries } = normalizeTarOptions(options);
  if (!(input instanceof Uint8Array) || input.byteLength < 2) {
    throw new Error('请选择有效的旧版 TAR 导出归档。');
  }
  const isGzip = input[0] === 0x1f && input[1] === 0x8b;
  let tarBytes;
  if (isGzip) {
    tarBytes = await gunzipBrowserBounded(input, maxBytes);
  } else {
    if (input.byteLength > maxBytes) throw new Error('归档文件超出允许体积上限。');
    tarBytes = input;
  }
  const filesMap = parseTarBuffer(tarBytes, maxBytes, maxEntries);
  return parseLegacyStorage(filesMap, options);
}
