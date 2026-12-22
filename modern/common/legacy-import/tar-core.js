const BLOCK_SIZE = 512;
const DEFAULT_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 20_000;
const decoder = new TextDecoder('utf-8');

export function normalizeTarOptions(optionsOrMaxBytes) {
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

/**
 * 纯 JS 只读解析未压缩 TAR 缓冲区（零 Node 依赖，Node 与浏览器通用）。
 * @param {Uint8Array} bytes
 * @param {number} maxBytes
 * @param {number} maxEntries
 * @returns {Map<string, Uint8Array>}
 */
export function parseTarBuffer(bytes, maxBytes, maxEntries) {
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
