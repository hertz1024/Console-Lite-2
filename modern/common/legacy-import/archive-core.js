import { isValidMarkdownBytes } from '../markdown-bytes.js';
import { createLevelDbBudget, readLevelDbJson } from './leveldb.js';

const MAX_TIMER_SECONDS = 24 * 60 * 60 - 1;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const DEFAULT_MAX_CONFERENCES = 200;
const DEFAULT_MAX_FILES_PER_CONFERENCE = 200;
const VALID_BMP_DIB_HEADERS = new Set([12, 40, 52, 56, 108, 124]);
const latin1Decoder = new TextDecoder('latin1');

function isSafeSegment(value) {
  return typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..' && SAFE_SEGMENT.test(value);
}

function isValidBmpHeader(bytes) {
  if (bytes.length < 18 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return false;
  // BMP 保留字节（offset 6..9）必须为 0
  if (bytes[6] !== 0 || bytes[7] !== 0 || bytes[8] !== 0 || bytes[9] !== 0) return false;
  const pixelOffset = (bytes[10] | (bytes[11] << 8) | (bytes[12] << 16) | ((bytes[13] << 24) >>> 0)) >>> 0;
  const dibSize = (bytes[14] | (bytes[15] << 8) | (bytes[16] << 16) | ((bytes[17] << 24) >>> 0)) >>> 0;
  return pixelOffset >= 14 && pixelOffset < bytes.length && VALID_BMP_DIB_HEADERS.has(dibSize);
}

/**
 * 在 Uint8Array 中查找纯 ASCII 子串偏移，零 Buffer 依赖（Node 与浏览器通用）。
 * @param {Uint8Array} haystack
 * @param {string} needle
 * @param {number} [fromIndex=0]
 * @returns {number}
 */
function indexOfAscii(haystack, needle, fromIndex = 0) {
  const nLen = needle.length;
  const limit = haystack.length - nLen;
  if (nLen === 0 || fromIndex > limit) return -1;
  const first = needle.charCodeAt(0);
  outer: for (let i = Math.max(0, fromIndex); i <= limit; i += 1) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < nLen; j += 1) {
      if (haystack[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * 按字节魔数与扩展名识别旧版附件的合法媒体类型。
 * @param {Uint8Array} bytes
 * @param {string} name
 * @param {string} declaredType
 * @returns {{ kind: 'pdf' | 'image' | 'markdown', mimeType: string } | null}
 */
export function detectLegacyFileType(bytes, name, declaredType) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return null;
  const mime = (declaredType || '').split(';')[0].trim().toLowerCase();
  const lower = (name || '').toLowerCase();

  if (bytes.length >= 8 && /^%PDF-[12]\.\d/.test(String.fromCharCode(...bytes.subarray(0, 8)))) {
    return { kind: 'pdf', mimeType: 'application/pdf' };
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { kind: 'image', mimeType: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', mimeType: 'image/jpeg' };
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(...bytes.subarray(0, 6));
    if (head === 'GIF87a' || head === 'GIF89a') return { kind: 'image', mimeType: 'image/gif' };
  }
  if (bytes.length >= 12
      && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') {
    return { kind: 'image', mimeType: 'image/webp' };
  }
  // 先识别明确声明且合法 UTF-8 的 Markdown，避免以 "BM" 开头的 Markdown 被误判为 BMP。
  if ((mime === 'text/markdown' || mime === 'text/x-markdown' || lower.endsWith('.md') || lower.endsWith('.markdown'))
      && isValidMarkdownBytes(bytes)) {
    return { kind: 'markdown', mimeType: 'text/markdown' };
  }
  if (isValidBmpHeader(bytes)) {
    return { kind: 'image', mimeType: 'image/bmp' };
  }
  return null;
}

/**
 * 零拷贝轻量识别未加密 PDF 文档页数（零 Node Buffer 依赖，Node 与浏览器通用）。
 * @param {Uint8Array} bytes
 * @param {number} [maxPages=5000]
 * @returns {number | null}
 */
export function estimatePdfPageCount(bytes, maxPages = 5000) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) return null;
  // 若存在加密词典则无法在字节层可靠扫描
  if (indexOfAscii(bytes, '/Encrypt') !== -1) return null;

  const isDelim = (code) => code === undefined || code <= 32
    || code === 0x2f || code === 0x3c || code === 0x3e || code === 0x5b || code === 0x5d || code === 0x28 || code === 0x29;

  // 1. 优先寻找 /Type /Pages 附近的 /Count <n>（避免增量更新重复计页，且兼容对象流）
  let maxTreeCount = 0;
  let searchPos = 0;
  while (searchPos < bytes.length) {
    const idx = indexOfAscii(bytes, '/Pages', searchPos);
    if (idx === -1) break;
    searchPos = idx + 6;
    if (!isDelim(bytes[idx + 6])) continue;
    const winStart = Math.max(0, idx - 256);
    const winEnd = Math.min(bytes.length, idx + 512);
    const snippet = latin1Decoder.decode(bytes.subarray(winStart, winEnd));
    if (!/\/Type\s*\/Pages(?![A-Za-z0-9_])/.test(snippet)) continue;
    const countMatch = snippet.match(/\/Count\s+(\d{1,6})\b/);
    if (countMatch) {
      const value = Number.parseInt(countMatch[1], 10);
      if (Number.isSafeInteger(value) && value >= 1 && value > maxTreeCount) {
        maxTreeCount = value;
      }
    }
  }
  if (maxTreeCount >= 1) {
    return maxPages > 0 ? Math.min(maxTreeCount, maxPages) : maxTreeCount;
  }

  // 2. 回退：零拷贝计数独立的 /Type /Page 词典
  let pageCount = 0;
  searchPos = 0;
  while (searchPos < bytes.length) {
    const idx = indexOfAscii(bytes, '/Type', searchPos);
    if (idx === -1) break;
    let p = idx + 5;
    while (p < bytes.length && (bytes[p] === 0x20 || bytes[p] === 0x09 || bytes[p] === 0x0a || bytes[p] === 0x0d)) p += 1;
    if (p + 5 <= bytes.length
        && bytes[p] === 0x2f && bytes[p + 1] === 0x50 && bytes[p + 2] === 0x61 && bytes[p + 3] === 0x67 && bytes[p + 4] === 0x65
        && isDelim(bytes[p + 5])) {
      pageCount += 1;
      if (maxPages > 0 && pageCount >= maxPages) return maxPages;
      searchPos = p + 5;
    } else {
      searchPos = idx + 5;
    }
  }
  return pageCount >= 1 ? pageCount : null;
}

/**
 * 清洗文本：移除控制字符与孤立代理项，按 Unicode 码点截断防止劈断代理对，同时保证 UTF-16 length 不超过 maxLen。
 * @param {unknown} value
 * @param {string} fallback
 * @param {number} [maxLen]
 * @returns {string}
 */
function cleanText(value, fallback, maxLen = 120) {
  if (typeof value !== 'string') return fallback;
  const wellFormed = typeof value.toWellFormed === 'function' ? value.toWellFormed() : value;
  const stripped = wellFormed
    .replace(/[\u0000-\u001F\u007F\uD800-\uDFFF\uFFFD]/g, '')
    .trim();
  if (!stripped) return fallback;
  if (stripped.length <= maxLen) return stripped;
  let out = '';
  for (const ch of stripped) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trim() || fallback;
}

function cleanFileName(value, fallback = '未命名文件', maxLen = 120) {
  const raw = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
  const leaf = raw.split('/').pop() ?? raw;
  return cleanText(leaf, fallback, maxLen);
}

function clampSeconds(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function mapLegacyBallot(code) {
  if (code === 1) return 'yes';
  if (code === -2) return 'no';
  if (code === -1) return 'abstain';
  return 'pending';
}

/**
 * 按虚拟文件映射（键为 `<dir>/<file>`）解析旧版 Console Lite 委员会结构（零 Node 依赖）。
 * @param {Map<string, Uint8Array>} filesMap
 * @param {{ targetConferenceId?: string, maxConferences?: number, maxFilesPerConference?: number, maxDbDecompressedBytes?: number }} [options]
 */
export function parseLegacyStorage(filesMap, options = {}) {
  const maxConferences = options.maxConferences ?? DEFAULT_MAX_CONFERENCES;
  const maxFilesPerConference = options.maxFilesPerConference ?? DEFAULT_MAX_FILES_PER_CONFERENCE;
  const targetConferenceId = typeof options.targetConferenceId === 'string' && options.targetConferenceId.trim()
    ? options.targetConferenceId.trim()
    : null;
  const sharedBudget = createLevelDbBudget(
    options.maxDbDecompressedBytes
      ? { maxDecompressedBytes: options.maxDbDecompressedBytes, maxKeyValueBytes: options.maxDbDecompressedBytes }
      : undefined,
  );
  const dbBudgetOptions = { budget: sharedBudget };

  /** @type {Map<string, Map<string, Uint8Array>>} */
  const dbGroups = new Map();
  /** @type {Map<string, Map<string, Uint8Array>>} */
  const assetGroups = new Map();

  for (const [relPath, bytes] of filesMap.entries()) {
    const slash = relPath.indexOf('/');
    if (slash <= 0 || slash === relPath.length - 1) continue;
    const dir = relPath.slice(0, slash);
    const file = relPath.slice(slash + 1);
    if (file.includes('/')) continue;

    const lowerDir = dir.toLowerCase();
    if (lowerDir.endsWith('.db')) {
      const dbName = dir.slice(0, -3);
      const key = dbName.toLowerCase() === 'main' ? 'main' : dbName;
      let group = dbGroups.get(key);
      if (!group) {
        group = new Map();
        dbGroups.set(key, group);
      }
      group.set(file, bytes);
    } else if (lowerDir.endsWith('.files')) {
      const confId = dir.slice(0, -6);
      let group = assetGroups.get(confId);
      if (!group) {
        group = new Map();
        assetGroups.set(confId, group);
      }
      group.set(file, bytes);
    }
  }

  const mainDbFiles = dbGroups.get('main');
  if (!mainDbFiles) {
    throw new Error('未找到旧版 Console Lite 的 main.db 索引数据库。');
  }
  const mainKv = readLevelDbJson(mainDbFiles, dbBudgetOptions);
  const rawConfList = Array.isArray(mainKv.get('list')) ? mainKv.get('list') : [];

  const conferences = [];
  const seenConfIds = new Set();
  for (const entry of rawConfList) {
    if (conferences.length >= maxConferences) break;
    if (!entry || typeof entry !== 'object') continue;
    const confId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!isSafeSegment(confId) || seenConfIds.has(confId)) continue;
    seenConfIds.add(confId);
    if (targetConferenceId && confId !== targetConferenceId) continue;
    const confDbFiles = dbGroups.get(confId);
    if (!confDbFiles) continue;

    const kv = readLevelDbJson(confDbFiles, dbBudgetOptions);
    const assetMap = assetGroups.get(confId) ?? new Map();
    const warnings = [];

    // 1. 席位
    const rawSeats = Array.isArray(kv.get('seats')) ? kv.get('seats') : [];
    const seenSeats = new Set();
    const seats = [];
    for (const item of rawSeats) {
      const name = cleanText(item?.name, '', 100);
      if (!name || seenSeats.has(name)) continue;
      seenSeats.add(name);
      seats.push({ name, present: Boolean(item?.present) });
    }

    // 2. 计时器（独立计时器 + 发言名单绑定时钟）
    const rawTimers = Array.isArray(kv.get('timers')) ? kv.get('timers') : [];
    const standaloneTimers = [];
    /** @type {Map<string, { duration: number, left: number }>} */
    const listCurrentTimers = new Map();
    /** @type {Map<string, { duration: number, left: number }>} */
    const listTotalTimers = new Map();

    for (const item of rawTimers) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const rawValue = kv.get(`timer:${item.id}`);
      const rawLeft = kv.get(`timer:${item.id}:left`);
      if (item.type === 'standalone') {
        const duration = clampSeconds(rawValue, 1, MAX_TIMER_SECONDS);
        const left = clampSeconds(rawLeft ?? duration, 0, duration);
        standaloneTimers.push({
          id: item.id,
          label: cleanText(item.name, '计时器', 80),
          duration,
          left,
        });
      } else if (item.type === 'list-current' && typeof item.name === 'string') {
        const duration = clampSeconds(rawValue, 1, MAX_TIMER_SECONDS);
        const left = clampSeconds(rawLeft ?? duration, 0, duration);
        listCurrentTimers.set(item.name, { duration, left });
      } else if (item.type === 'list-total' && typeof item.name === 'string') {
        const duration = clampSeconds(rawValue, 0, MAX_TIMER_SECONDS);
        const left = duration > 0 ? clampSeconds(rawLeft ?? duration, 0, duration) : 0;
        listTotalTimers.set(item.name, { duration, left });
      }
    }

    // 3. 发言名单
    const rawLists = Array.isArray(kv.get('lists')) ? kv.get('lists') : [];
    const speakerLists = [];
    for (const item of rawLists) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const rawEntries = kv.get(`list:${item.id}:seats`);
      const entries = Array.isArray(rawEntries)
        ? rawEntries.map((seat) => cleanText(seat?.name, '', 100)).filter(Boolean)
        : [];
      const rawPtr = kv.get(`list:${item.id}:ptr`);
      const currentIndex = entries.length === 0 ? -1 : clampSeconds(rawPtr ?? 0, 0, entries.length);
      const currentClock = listCurrentTimers.get(item.id) ?? { duration: 90, left: 90 };
      const totalClock = listTotalTimers.get(item.id) ?? { duration: 0, left: 0 };
      speakerLists.push({
        id: item.id,
        name: cleanText(item.name, '发言名单', 100),
        entries,
        currentIndex,
        eachSeconds: currentClock.duration,
        eachLeftSeconds: currentClock.left,
        totalSeconds: totalClock.duration,
        totalLeftSeconds: totalClock.left,
      });
    }

    // 4. 投票
    const rawVotes = Array.isArray(kv.get('votes')) ? kv.get('votes') : [];
    const votes = [];
    for (const item of rawVotes) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const status = kv.get(`vote:${item.id}:status`) ?? { iteration: 0, running: false };
      const rawMatrix = kv.get(`vote:${item.id}:matrix`);
      const seenVoters = new Set();
      const matrix = Array.isArray(rawMatrix)
        ? rawMatrix.flatMap((row) => {
          const name = cleanText(row?.name, '', 100);
          if (!name || seenVoters.has(name)) return [];
          seenVoters.add(name);
          return [{ name, status: mapLegacyBallot(row?.vote) }];
        })
        : [];
      const target = Number.isInteger(item.target) ? item.target : 0;
      const rounds = Number.isInteger(item.rounds) && item.rounds >= 0 ? Math.min(item.rounds, 100) : 0;
      const iteration = Number.isInteger(status?.iteration) && status.iteration > 0 ? status.iteration : 0;
      const running = Boolean(status?.running);
      votes.push({
        id: item.id,
        title: cleanText(item.name, '表决', 120),
        target,
        roundLimit: rounds,
        iteration,
        running,
        matrix,
      });
    }

    // 5. 资料附件（按 fileId 去重并限制总数）
    const rawFiles = Array.isArray(kv.get('files')) ? kv.get('files') : [];
    const files = [];
    const seenFileIds = new Set();
    for (const item of rawFiles) {
      if (files.length >= maxFilesPerConference) {
        warnings.push(`资料数量超出上限（${maxFilesPerConference}），多余文件已忽略。`);
        break;
      }
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const fileId = item.id.trim();
      const name = cleanFileName(item.name, '未命名文件', 120);
      if (!isSafeSegment(fileId)) {
        warnings.push(`已跳过非法文件编号的资料「${name}」。`);
        continue;
      }
      if (seenFileIds.has(fileId)) continue;
      seenFileIds.add(fileId);
      const bytes = assetMap.get(fileId);
      if (!bytes || bytes.byteLength === 0) {
        warnings.push(`资料「${name}」缺失原始文件，已跳过。`);
        continue;
      }
      const detected = detectLegacyFileType(bytes, name, typeof item.type === 'string' ? item.type : '');
      if (!detected) {
        warnings.push(`资料「${name}」格式不受现代放映支持，已跳过。`);
        continue;
      }
      files.push({
        id: fileId,
        name,
        kind: detected.kind,
        mimeType: detected.mimeType,
        bytes,
      });
    }

    conferences.push({
      id: confId,
      name: cleanText(entry.name, '未命名会议', 100),
      seats,
      timers: standaloneTimers,
      speakerLists,
      votes,
      files,
      warnings,
    });
  }

  return { conferences };
}
