import { createGunzip, gunzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;
const DEFAULT_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 20_000;
const decoder = new TextDecoder('utf-8');

function normalizeOptions(optionsOrMaxBytes) {
  if (typeof optionsOrMaxBytes === 'number') {
    return { maxBytes: optionsOrMaxBytes, maxEntries: DEFAULT_MAX_ENTRIES };
  }
  const maxBytes = typeof optionsOrMaxBytes?.maxBytes === 'number' && optionsOrMaxBytes.maxBytes > 0
    ? optionsOrMaxBytes.maxBytes
    : DEFAULT_MAX_ARCHIVE_BYTES;
  const maxEntries = typeof optionsOrMaxBytes?.maxEntries === 'number' && optionsOrMaxBytes.maxEntries > 0
    ? optionsOrMaxBytes.maxEntries
    : DEFAULT_MAX_ENTRIES;
  return { maxBytes, maxEntries };
}

function readNullTerminated(bytes, start, length) {
  let end = start;
  const max = Math.min(start + length, bytes.length);
  while (end < max && bytes[end] !== 0) end += 1;
  return decoder.decode(bytes.subarray(start, end));
}

function parseTarNumber(bytes, start, length) {
  const first = bytes[start];
  if ((first & 0x80) !== 0) {
    // GNU base-256 编码：拒绝补码负数（次高位为 1），并纳入首字节低 7 位
    if ((first & 0x40) !== 0) throw new Error('TAR 文件大小字段无效。');
    let value = first & 0x7f;
    for (let i = 1; i < length; ++i) {
      value = value * 256 + bytes[start + i];
      if (!Number.isSafeInteger(value)) throw new Error('TAR 文件大小字段溢出。');
    }
    return value;
  }
  const text = readNullTerminated(bytes, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('TAR 文件大小字段无效。');
  const parsed = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('TAR 文件大小字段无效。');
  return parsed;
}

/**
 * 按 POSIX PAX 规范以 UTF-8 字节长度解析扩展头（格式：`<byteLen> <key>=<value>\n`）。
 * @param {Uint8Array} bytes
 * @returns {Record<string, string>}
 */
function parsePaxHeader(bytes) {
  /** @type {Record<string, string>} */
  const attrs = Object.create(null);
  let pos = 0;
  while (pos < bytes.length) {
    let space = pos;
    while (space < bytes.length && bytes[space] !== 0x20) space += 1;
    if (space <= pos || space >= bytes.length) break;
    const lenText = decoder.decode(bytes.subarray(pos, space));
    if (!/^\d+$/.test(lenText)) break;
    const len = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(len) || len <= (space - pos) + 2 || pos + len > bytes.length) break;
    const recordEnd = pos + len;
    if (bytes[recordEnd - 1] !== 0x0a) break;
    const record = decoder.decode(bytes.subarray(space + 1, recordEnd - 1));
    const eq = record.indexOf('=');
    if (eq > 0) attrs[record.slice(0, eq)] = record.slice(eq + 1);
    pos = recordEnd;
  }
  return attrs;
}

/**
 * 规范化并严格校验 tar 条目相对路径，阻断绝对路径、Windows 盘符和 .. 穿越。
 * @param {string} rawPath
 * @returns {string | null}
 */
function sanitizeTarPath(rawPath) {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const parts = normalized.split('/').filter((segment) => segment && segment !== '.');
  if (!parts.length || parts.some((segment) => segment === '..' || /^[a-zA-Z]:/.test(segment))) return null;
  return parts.join('/');
}

function isZeroBlock(bytes, offset) {
  const end = Math.min(offset + BLOCK_SIZE, bytes.length);
  for (let i = offset; i < end; ++i) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function parseTarBuffer(bytes, maxBytes, maxEntries) {
  if (bytes.byteLength < BLOCK_SIZE) {
    throw new Error('请选择有效的旧版 TAR 导出归档。');
  }

  /** @type {Map<string, Uint8Array>} */
  const rawFiles = new Map();
  /** @type {Record<string, string> | null} */
  let nextPax = null;
  /** @type {string | null} */
  let nextLongName = null;
  let totalExtracted = 0;
  let entryCount = 0;
  let pos = 0;

  while (pos + BLOCK_SIZE <= bytes.length) {
    if (isZeroBlock(bytes, pos)) {
      pos += BLOCK_SIZE;
      continue;
    }

    const nameField = readNullTerminated(bytes, pos, 100);
    const sizeField = parseTarNumber(bytes, pos + 124, 12);
    const typeFlag = bytes[pos + 156];
    const typeChar = typeFlag === 0 ? '0' : String.fromCharCode(typeFlag);
    const prefixField = readNullTerminated(bytes, pos + 345, 155);
    pos += BLOCK_SIZE;

    const isMetaHeader = typeChar === 'x' || typeChar === 'g' || typeChar === 'L';
    let declaredSize = sizeField;
    if (!isMetaHeader && nextPax?.size !== undefined) {
      if (!/^\d+$/.test(nextPax.size)) throw new Error('TAR PAX 大小字段无效。');
      declaredSize = Number.parseInt(nextPax.size, 10);
    }
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0 || pos + declaredSize > bytes.length) {
      throw new Error('TAR 归档内容截断或损坏。');
    }
    const payload = bytes.subarray(pos, pos + declaredSize);
    const padded = Math.ceil(declaredSize / BLOCK_SIZE) * BLOCK_SIZE;
    pos += padded;

    if (typeChar === 'x') {
      nextPax = parsePaxHeader(payload);
      continue;
    }
    if (typeChar === 'g') {
      // 全局 PAX 头忽略即可
      continue;
    }
    if (typeChar === 'L') {
      nextLongName = readNullTerminated(payload, 0, payload.length);
      continue;
    }

    const combinedName = nextPax?.path
      ?? nextLongName
      ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    nextPax = null;
    nextLongName = null;

    if (typeChar !== '0') continue;
    const safePath = sanitizeTarPath(combinedName);
    if (!safePath) continue;

    entryCount += 1;
    if (entryCount > maxEntries) throw new Error('归档内文件数量超出允许上限。');

    totalExtracted += payload.byteLength;
    if (totalExtracted > maxBytes) throw new Error('归档解包体积超出允许上限。');
    // 复制独立切片，防止持有整块 tar 大缓冲
    rawFiles.set(safePath, payload.slice());
  }

  // 若不存在顶层 main.db/ 而存在 storage/main.db/（忽略大小写），则自动剥离并仅保留 storage/ 前缀条目
  const entries = [...rawFiles.entries()];
  const hasRootMain = entries.some(([path]) => /^main\.db\//i.test(path));
  const hasStorageMain = entries.some(([path]) => /^storage\/main\.db\//i.test(path));
  const allStoragePrefix = entries.length > 0 && entries.every(([path]) => /^storage\//i.test(path));
  if (!allStoragePrefix && (hasRootMain || !hasStorageMain)) return rawFiles;

  /** @type {Map<string, Uint8Array>} */
  const stripped = new Map();
  for (const [path, data] of entries) {
    if (/^storage\//i.test(path)) {
      stripped.set(path.slice('storage/'.length), data);
    }
  }
  return stripped;
}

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
  const { maxBytes, maxEntries } = normalizeOptions(optionsOrMaxBytes);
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
  const { maxBytes, maxEntries } = normalizeOptions(optionsOrMaxBytes);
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
