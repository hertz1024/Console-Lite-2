import { uncompressSnappy } from './snappy.js';

const TABLE_MAGIC = 0xdb4775248b80fb57n;
const FOOTER_SIZE = 48;
const LOG_BLOCK_SIZE = 32768;
const LOG_HEADER_SIZE = 7;
const EMPTY_BYTES = new Uint8Array(0);

const DEFAULT_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_KEY_VALUE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 100_000;
const DEFAULT_MAX_KEY_BYTES = 4096;
const DEFAULT_MAX_BLOCKS_PER_TABLE = 16_384;

const decoder = new TextDecoder('utf-8');

export function createLevelDbBudget(options = {}) {
  return {
    maxDecompressedBytes: options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
    maxKeyValueBytes: options.maxKeyValueBytes ?? DEFAULT_MAX_KEY_VALUE_BYTES,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxKeyBytes: options.maxKeyBytes ?? DEFAULT_MAX_KEY_BYTES,
    maxBlocksPerTable: options.maxBlocksPerTable ?? DEFAULT_MAX_BLOCKS_PER_TABLE,
    decompressedBytes: 0,
    keyValueBytes: 0,
    entries: 0,
  };
}

function chargeKeyValue(budget, keyLen, valLen) {
  if (keyLen > budget.maxKeyBytes) {
    throw new Error('LevelDB 键长度超出允许上限。');
  }
  budget.entries += 1;
  if (budget.entries > budget.maxEntries) {
    throw new Error('LevelDB 条目数量超出允许上限。');
  }
  budget.keyValueBytes += keyLen + valLen;
  if (budget.keyValueBytes > budget.maxKeyValueBytes) {
    throw new Error('LevelDB 键值解析体积超出允许上限。');
  }
}

/**
 * 读取无符号 32 位 varint。
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {{ value: number, next: number }}
 */
function readVarint32(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 28) {
    const b = buf[pos++];
    if (shift === 28 && (b & 0xf0) !== 0) throw new Error('LevelDB varint32 溢出。');
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
  }
  throw new Error('LevelDB varint32 数据损坏。');
}

/**
 * 读取无符号 64 位 varint（返回 BigInt）。
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {{ value: bigint, next: number }}
 */
function readVarint64(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const b = BigInt(buf[pos++]);
    result |= (b & 0x7fn) << shift;
    if ((b & 0x80n) === 0n) return { value: result, next: pos };
    shift += 7n;
  }
  throw new Error('LevelDB varint64 数据损坏。');
}

function readUint16LE(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readUint32LE(buf, offset) {
  return (buf[offset]
    | (buf[offset + 1] << 8)
    | (buf[offset + 2] << 16)
    | (buf[offset + 3] << 24)) >>> 0;
}

function readUint64LE(buf, offset) {
  const low = BigInt(readUint32LE(buf, offset));
  const high = BigInt(readUint32LE(buf, offset + 4));
  return (high << 32n) | low;
}

function readLengthPrefixed(buf, offset) {
  const { value: length, next } = readVarint32(buf, offset);
  if (next + length > buf.length) throw new Error('LevelDB 长度前缀字段越界。');
  return { bytes: buf.subarray(next, next + length), next: next + length };
}

function toSafeNumber(bigintValue, label) {
  if (bigintValue < 0n || bigintValue > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`LevelDB ${label} 超出安全整数范围。`);
  }
  return Number(bigintValue);
}

/**
 * 读取 LevelDB 32 KiB 物理分块日志（用于 MANIFEST-* 与 *.log）。
 * @param {Uint8Array} bytes
 * @param {ReturnType<typeof createBudget>} budget
 * @returns {Uint8Array[]}
 */
function readLogRecords(bytes, budget) {
  /** @type {Uint8Array[]} */
  const records = [];
  /** @type {Uint8Array[]} */
  let fragments = [];
  let fragmentBytes = 0;
  let inFragment = false;
  let totalLogBytes = 0;
  let blockStart = 0;

  while (blockStart < bytes.length) {
    const blockEnd = Math.min(blockStart + LOG_BLOCK_SIZE, bytes.length);
    let pos = blockStart;

    while (pos + LOG_HEADER_SIZE <= blockEnd) {
      const length = readUint16LE(bytes, pos + 4);
      const type = bytes[pos + 6];
      pos += LOG_HEADER_SIZE;

      if (type === 0 && length === 0) {
        fragments = [];
        fragmentBytes = 0;
        inFragment = false;
        break;
      }
      if (pos + length > blockEnd) {
        fragments = [];
        fragmentBytes = 0;
        inFragment = false;
        break;
      }
      const payload = bytes.subarray(pos, pos + length);
      pos += length;

      if (type === 1) {
        // FULL
        fragments = [];
        fragmentBytes = 0;
        inFragment = false;
        totalLogBytes += payload.length;
        if (totalLogBytes > budget.maxKeyValueBytes) throw new Error('LevelDB 日志体积超出允许上限。');
        records.push(payload);
      } else if (type === 2) {
        // FIRST
        fragments = [payload];
        fragmentBytes = payload.length;
        inFragment = true;
      } else if (type === 3) {
        // MIDDLE
        if (inFragment) {
          fragmentBytes += payload.length;
          if (fragmentBytes > budget.maxKeyValueBytes) throw new Error('LevelDB 分片日志记录超出允许上限。');
          fragments.push(payload);
        }
      } else if (type === 4) {
        // LAST
        if (inFragment) {
          fragmentBytes += payload.length;
          totalLogBytes += fragmentBytes;
          if (totalLogBytes > budget.maxKeyValueBytes) throw new Error('LevelDB 日志体积超出允许上限。');
          fragments.push(payload);
          const merged = new Uint8Array(fragmentBytes);
          let cursor = 0;
          for (const part of fragments) {
            merged.set(part, cursor);
            cursor += part.length;
          }
          records.push(merged);
          fragments = [];
          fragmentBytes = 0;
          inFragment = false;
        }
      } else {
        fragments = [];
        fragmentBytes = 0;
        inFragment = false;
      }
    }
    blockStart += LOG_BLOCK_SIZE;
  }

  return records;
}

/**
 * 解析 MANIFEST 文件，按 (level, fileNumber) 追踪活跃 SSTable 集合与日志基线编号。
 * @param {Uint8Array} manifestBytes
 * @param {ReturnType<typeof createBudget>} budget
 * @returns {{ activeFiles: Set<number>, logNumber: number, prevLogNumber: number }}
 */
function parseManifest(manifestBytes, budget) {
  /** @type {Set<string>} */
  const activeLevelFiles = new Set();
  let logNumber = 0;
  let prevLogNumber = 0;

  for (const record of readLogRecords(manifestBytes, budget)) {
    let pos = 0;
    while (pos < record.length) {
      const tagRes = readVarint32(record, pos);
      const tag = tagRes.value;
      pos = tagRes.next;

      switch (tag) {
        case 1: {
          // kComparator
          pos = readLengthPrefixed(record, pos).next;
          break;
        }
        case 2: {
          // kLogNumber
          const num = readVarint64(record, pos);
          logNumber = toSafeNumber(num.value, 'logNumber');
          pos = num.next;
          break;
        }
        case 3:
        case 4: {
          // kNextFileNumber / kLastSequence
          pos = readVarint64(record, pos).next;
          break;
        }
        case 5: {
          // kCompactPointer: level + key
          pos = readVarint32(record, pos).next;
          pos = readLengthPrefixed(record, pos).next;
          break;
        }
        case 6: {
          // kDeletedFile: level + fileNumber
          const levelRes = readVarint32(record, pos);
          const fileNum = readVarint64(record, levelRes.next);
          activeLevelFiles.delete(`${levelRes.value}:${toSafeNumber(fileNum.value, 'fileNumber')}`);
          pos = fileNum.next;
          break;
        }
        case 7: {
          // kNewFile: level + fileNumber + fileSize + smallest + largest
          const levelRes = readVarint32(record, pos);
          const fileNum = readVarint64(record, levelRes.next);
          activeLevelFiles.add(`${levelRes.value}:${toSafeNumber(fileNum.value, 'fileNumber')}`);
          pos = readVarint64(record, fileNum.next).next;
          pos = readLengthPrefixed(record, pos).next;
          pos = readLengthPrefixed(record, pos).next;
          break;
        }
        case 9: {
          // kPrevLogNumber
          const num = readVarint64(record, pos);
          prevLogNumber = toSafeNumber(num.value, 'prevLogNumber');
          pos = num.next;
          break;
        }
        default:
          // 遇到未知扩展 tag 时安全终止当前记录，兼容变体
          pos = record.length;
          break;
      }
    }
  }

  /** @type {Set<number>} */
  const activeFiles = new Set();
  for (const key of activeLevelFiles) {
    const colon = key.indexOf(':');
    activeFiles.add(Number.parseInt(key.slice(colon + 1), 10));
  }
  return { activeFiles, logNumber, prevLogNumber };
}

/**
 * 读取并按需解压单个 SSTable Block，扣减全局解压预算。
 * @param {Uint8Array} tableBytes
 * @param {number} offset
 * @param {number} size
 * @param {ReturnType<typeof createBudget>} budget
 * @returns {Uint8Array}
 */
function readTableBlock(tableBytes, offset, size, budget) {
  if (offset < 0 || size < 0 || offset + size + 5 > tableBytes.length) {
    throw new Error('LevelDB SSTable 数据块偏移越界。');
  }
  const remaining = budget.maxDecompressedBytes - budget.decompressedBytes;
  if (remaining <= 0) {
    throw new Error('LevelDB 解压总体积超出允许上限。');
  }
  const raw = tableBytes.subarray(offset, offset + size);
  const compressionType = tableBytes[offset + size];
  if (compressionType === 0) {
    if (raw.length > remaining) throw new Error('LevelDB 解压总体积超出允许上限。');
    budget.decompressedBytes += raw.length;
    return raw;
  }
  if (compressionType === 1) {
    const uncompressed = uncompressSnappy(raw, remaining);
    budget.decompressedBytes += uncompressed.length;
    return uncompressed;
  }
  throw new Error(`不支持的 LevelDB 块压缩类型：${compressionType}`);
}

/**
 * 流式解析 SSTable Block 内的全部 (key, value) 对（支持前缀压缩与 Restart Points），避免整块数组累积与前缀放大。
 * @param {Uint8Array} blockBytes
 * @param {(key: Uint8Array, value: Uint8Array) => void} onEntry
 * @param {ReturnType<typeof createBudget>} budget
 */
function forEachBlockEntry(blockBytes, onEntry, budget) {
  if (blockBytes.length < 4) return;
  const numRestarts = readUint32LE(blockBytes, blockBytes.length - 4);
  const dataLimit = blockBytes.length - 4 - numRestarts * 4;
  if (dataLimit < 0) throw new Error('LevelDB Block Restart 索引损坏。');

  let prevKey = EMPTY_BYTES;
  let pos = 0;

  while (pos < dataLimit) {
    const sharedRes = readVarint32(blockBytes, pos);
    const nonSharedRes = readVarint32(blockBytes, sharedRes.next);
    const valueLenRes = readVarint32(blockBytes, nonSharedRes.next);
    const shared = sharedRes.value;
    const nonShared = nonSharedRes.value;
    const valueLen = valueLenRes.value;
    pos = valueLenRes.next;

    const fullKeyLen = shared + nonShared;
    if (shared > prevKey.length || pos + nonShared + valueLen > dataLimit) {
      throw new Error('LevelDB Block 键/值长度越界。');
    }
    chargeKeyValue(budget, fullKeyLen, valueLen);

    const key = new Uint8Array(fullKeyLen);
    if (shared > 0) key.set(prevKey.subarray(0, shared), 0);
    if (nonShared > 0) key.set(blockBytes.subarray(pos, pos + nonShared), shared);
    pos += nonShared;

    const value = blockBytes.subarray(pos, pos + valueLen);
    pos += valueLen;

    prevKey = key;
    onEntry(key, value);
  }
}

/**
 * 解析单个 SSTable（.ldb / .sst），把带 InternalKey 序号的记录合并进 entriesMap。
 * @param {Uint8Array} tableBytes
 * @param {(key: string, seq: bigint, type: number, value: Uint8Array) => void} accept
 * @param {ReturnType<typeof createBudget>} budget
 */
function parseSSTable(tableBytes, accept, budget) {
  if (tableBytes.length < FOOTER_SIZE) throw new Error('LevelDB SSTable 文件过短。');
  const footerStart = tableBytes.length - FOOTER_SIZE;
  const magic = readUint64LE(tableBytes, tableBytes.length - 8);
  if (magic !== TABLE_MAGIC) throw new Error('LevelDB SSTable 魔数校验失败。');

  // 跳过 metaindex handle，读取 index handle
  const metaOffset = readVarint64(tableBytes, footerStart);
  const metaSize = readVarint64(tableBytes, metaOffset.next);
  const indexOffset = readVarint64(tableBytes, metaSize.next);
  const indexSize = readVarint64(tableBytes, indexOffset.next);
  if (indexSize.next > tableBytes.length - 8) {
    throw new Error('LevelDB SSTable Footer 索引句柄越界。');
  }

  const indexOffNum = toSafeNumber(indexOffset.value, 'indexOffset');
  const indexSizeNum = toSafeNumber(indexSize.value, 'indexSize');
  const indexBlock = readTableBlock(tableBytes, indexOffNum, indexSizeNum, budget);

  /** @type {Set<string>} */
  const seenBlocks = new Set();
  let blockCount = 0;

  forEachBlockEntry(indexBlock, (_indexKey, indexValue) => {
    blockCount += 1;
    if (blockCount > budget.maxBlocksPerTable) {
      throw new Error('LevelDB SSTable 数据块数量超出允许上限。');
    }
    const dataOffset = readVarint64(indexValue, 0);
    const dataSize = readVarint64(indexValue, dataOffset.next);
    const offNum = toSafeNumber(dataOffset.value, 'dataOffset');
    const sizeNum = toSafeNumber(dataSize.value, 'dataSize');
    const blockKey = `${offNum}:${sizeNum}`;
    if (seenBlocks.has(blockKey)) {
      throw new Error('LevelDB SSTable 存在重复的数据块引用。');
    }
    seenBlocks.add(blockKey);

    const dataBlock = readTableBlock(tableBytes, offNum, sizeNum, budget);
    forEachBlockEntry(dataBlock, (itemKey, itemValue) => {
      if (itemKey.length < 8) return;
      const tag = readUint64LE(itemKey, itemKey.length - 8);
      const valueType = Number(tag & 0xffn);
      const seq = tag >> 8n;
      const userKey = decoder.decode(itemKey.subarray(0, itemKey.length - 8));
      accept(userKey, seq, valueType, itemValue);
    }, budget);
  }, budget);
}

/**
 * 解析单个 WAL（.log），应用全部 WriteBatch 记录。
 * @param {Uint8Array} logBytes
 * @param {(key: string, seq: bigint, type: number, value: Uint8Array) => void} accept
 * @param {ReturnType<typeof createBudget>} budget
 */
function parseWalLog(logBytes, accept, budget) {
  for (const record of readLogRecords(logBytes, budget)) {
    if (record.length < 12) continue;
    const baseSeq = readUint64LE(record, 0);
    const count = readUint32LE(record, 8);
    let pos = 12;

    for (let i = 0; i < count && pos < record.length; ++i) {
      const valueType = record[pos++];
      if (valueType !== 0 && valueType !== 1) break;
      const keyRes = readLengthPrefixed(record, pos);
      pos = keyRes.next;
      const userKey = decoder.decode(keyRes.bytes);

      if (valueType === 1) {
        const valRes = readLengthPrefixed(record, pos);
        pos = valRes.next;
        chargeKeyValue(budget, keyRes.bytes.length, valRes.bytes.length);
        accept(userKey, baseSeq + BigInt(i), 1, valRes.bytes);
      } else {
        chargeKeyValue(budget, keyRes.bytes.length, 0);
        accept(userKey, baseSeq + BigInt(i), 0, EMPTY_BYTES);
      }
    }
  }
}

/**
 * 从文件名提取 6 位文件序号，例如 000012.ldb -> 12。
 * @param {string} filename
 * @returns {number | null}
 */
function parseFileNumber(filename) {
  const match = filename.match(/^(\d+)\.(?:ldb|sst|log)$/i);
  return match ? Number.parseInt(match[1], 10) : null;
}

/**
 * 只读解析一个 LevelDB 目录文件映射，返回最新存活的 (key -> Uint8Array) 键值表。
 * @param {Map<string, Uint8Array>} dbFiles 文件名（不含目录前缀）到字节内容的映射
 * @param {object} [options]
 * @returns {Map<string, Uint8Array>}
 */
export function readLevelDb(dbFiles, options) {
  const budget = options?.budget ?? createLevelDbBudget(options);
  /** @type {Map<string, { seq: bigint, type: number, value: Uint8Array }>} */
  const merged = new Map();

  /** @param {string} key @param {bigint} seq @param {number} type @param {Uint8Array} value */
  function accept(key, seq, type, value) {
    const existing = merged.get(key);
    if (!existing || seq >= existing.seq) {
      // 对值做独立切片拷贝，避免小 value 钉住整块 64 MiB 解压缓冲区
      const detached = type === 1 && value.length > 0 ? value.slice() : EMPTY_BYTES;
      merged.set(key, { seq, type, value: detached });
    }
  }

  let activeTableNumbers = null;
  let minLogNumber = 0;
  let prevLogNumber = 0;

  const currentBytes = dbFiles.get('CURRENT');
  if (currentBytes) {
    const manifestName = decoder.decode(currentBytes).trim();
    const manifestBytes = dbFiles.get(manifestName);
    if (manifestBytes) {
      const parsed = parseManifest(manifestBytes, budget);
      activeTableNumbers = parsed.activeFiles;
      minLogNumber = parsed.logNumber;
      prevLogNumber = parsed.prevLogNumber;
    }
  }

  for (const [name, bytes] of dbFiles.entries()) {
    if (!/\.(?:ldb|sst)$/i.test(name)) continue;
    const num = parseFileNumber(name);
    if (num === null) continue;
    if (activeTableNumbers && !activeTableNumbers.has(num)) continue;
    parseSSTable(bytes, accept, budget);
  }

  const logEntries = [...dbFiles.entries()]
    .filter(([name]) => /\.log$/i.test(name))
    .map(([name, bytes]) => ({ name, num: parseFileNumber(name), bytes }))
    .filter(({ num }) => num !== null && (!activeTableNumbers || num >= minLogNumber || (prevLogNumber > 0 && num === prevLogNumber)))
    .sort((a, b) => a.num - b.num);

  for (const entry of logEntries) {
    parseWalLog(entry.bytes, accept, budget);
  }

  /** @type {Map<string, Uint8Array>} */
  const result = new Map();
  for (const [key, entry] of merged.entries()) {
    if (entry.type === 1) result.set(key, entry.value);
  }
  return result;
}

/**
 * 读取以 JSON 编码值存储的旧版 LevelDB 数据库（encoding-down valueEncoding: 'json'）。
 * @param {Map<string, Uint8Array>} dbFiles
 * @param {object} [options]
 * @returns {Map<string, unknown>}
 */
export function readLevelDbJson(dbFiles, options) {
  const raw = readLevelDb(dbFiles, options);
  /** @type {Map<string, unknown>} */
  const parsed = new Map();
  for (const [key, bytes] of raw.entries()) {
    const text = decoder.decode(bytes);
    try {
      parsed.set(key, JSON.parse(text));
    } catch {
      parsed.set(key, text);
    }
  }
  return parsed;
}
