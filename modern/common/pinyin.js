import { pinyin } from 'pinyin-pro';

const MAX_COMBINATIONS = 64;
const MAX_KEY_CACHE_SIZE = 2000;
const pinyinKeysCache = new Map();
const EN_COLLATOR = new Intl.Collator('en');
const ZH_COLLATOR = new Intl.Collator('zh-CN');

/**
 * 将单个字符规范化为用于前缀索引的小写字符。
 * @param {string} ch
 * @returns {string}
 */
function normalizeChar(ch) {
  return ch.toLowerCase();
}

class PinyinTrieNode {
  constructor() {
    /** @type {Set<string>} */
    this.entries = new Set();
    /** @type {Map<string, PinyinTrieNode>} */
    this.children = new Map();
  }

  /**
   * 插入一条索引键并把词条挂到沿途所有节点上，便于前缀补全。
   * @param {string} key
   * @param {string} entry
   */
  insert(key, entry) {
    if (!key) return;
    let node = this;
    for (const raw of key) {
      const ch = normalizeChar(raw);
      if (/\s/.test(ch)) continue;
      let next = node.children.get(ch);
      if (!next) {
        next = new PinyinTrieNode();
        node.children.set(ch, next);
      }
      node = next;
      node.entries.add(entry);
    }
  }

  /**
   * 按前缀定位节点。
   * @param {string} prefix
   * @returns {PinyinTrieNode | null}
   */
  find(prefix) {
    let node = this;
    for (const raw of prefix) {
      const ch = normalizeChar(raw);
      if (/\s/.test(ch)) continue;
      const next = node.children.get(ch);
      if (!next) return null;
      node = next;
    }
    return node;
  }
}

/**
 * 为单个字符生成候选无声调拼音集合（支持多音字）。
 * @param {string} ch
 * @returns {string[]}
 */
function charPinyinOptions(ch) {
  if (ch.charCodeAt(0) <= 127) {
    const cleaned = normalizeChar(ch).trim();
    return cleaned ? [cleaned] : [];
  }
  const raw = pinyin(ch, { toneType: 'none', multiple: true, type: 'array', nonZh: 'consecutive' });
  const unique = [...new Set(raw.map((item) => item.trim().toLowerCase()).filter(Boolean))];
  return unique.length ? unique : [ch.toLowerCase()];
}

/**
 * 为词条生成受上限约束的全拼和首字母简拼路径。
 * @param {string} entry
 * @returns {string[]}
 */
function buildPinyinKeys(entry) {
  const cached = pinyinKeysCache.get(entry);
  if (cached) {
    pinyinKeysCache.delete(entry);
    pinyinKeysCache.set(entry, cached);
    return cached;
  }

  const keys = new Set();
  const compact = entry.replace(/\s+/g, '');
  if (compact) keys.add(compact);

  const chars = Array.from(compact);
  if (!chars.length) return [];

  // 先加入整词规范读音的全拼与首字母简拼，避免长词多音字截断时漏掉常见词组读音（如“重庆”）。
  const canonicalSegments = pinyin(compact, { toneType: 'none', type: 'array', nonZh: 'consecutive' })
    .map((seg) => seg.trim().toLowerCase())
    .filter(Boolean);
  if (canonicalSegments.length) {
    keys.add(canonicalSegments.join(''));
    keys.add(canonicalSegments.map((seg) => Array.from(seg)[0] ?? '').join(''));
  }

  let fullPaths = [''];
  let initialPaths = [''];
  for (const ch of chars) {
    const options = charPinyinOptions(ch);
    if (!options.length) continue;

    const nextFull = [];
    for (const prefix of fullPaths) {
      for (const opt of options) {
        nextFull.push(prefix + opt);
        if (nextFull.length >= MAX_COMBINATIONS) break;
      }
      if (nextFull.length >= MAX_COMBINATIONS) break;
    }
    fullPaths = nextFull;

    const initials = [...new Set(options.map((opt) => Array.from(opt)[0] ?? '').filter(Boolean))];
    const nextInitials = [];
    for (const prefix of initialPaths) {
      for (const init of initials) {
        nextInitials.push(prefix + init);
        if (nextInitials.length >= MAX_COMBINATIONS) break;
      }
      if (nextInitials.length >= MAX_COMBINATIONS) break;
    }
    initialPaths = nextInitials;
  }

  for (const key of fullPaths) if (key) keys.add(key);
  for (const key of initialPaths) if (key) keys.add(key);
  const result = [...keys];
  if (pinyinKeysCache.size >= MAX_KEY_CACHE_SIZE) {
    const oldest = pinyinKeysCache.keys().next().value;
    pinyinKeysCache.delete(oldest);
  }
  pinyinKeysCache.set(entry, result);
  return result;
}

/**
 * 构建拼音与原文前缀自动补全 Trie（继承原版 shared/trie.js 思路，额外支持汉字直接前缀与声母简拼）。
 * @param {readonly string[]} entries
 * @returns {PinyinTrieNode}
 */
export function createPinyinTrie(entries) {
  const root = new PinyinTrieNode();
  for (const raw of entries) {
    const entry = typeof raw === 'string' ? raw.trim() : '';
    if (!entry) continue;
    for (const key of buildPinyinKeys(entry)) {
      root.insert(key, entry);
    }
  }
  return root;
}

/**
 * 根据输入前缀返回至多 limit 条候选席位名。
 * @param {PinyinTrieNode | null | undefined} trie
 * @param {string} prefix
 * @param {number} [limit=5]
 * @returns {string[]}
 */
export function resolvePinyinAC(trie, prefix, limit = 5) {
  if (!trie || !Number.isFinite(limit) || limit <= 0) return [];
  const cleaned = typeof prefix === 'string' ? prefix.replace(/\s+/g, '') : '';
  if (!cleaned) return [];
  const node = trie.find(cleaned);
  if (!node) return [];
  return [...node.entries].slice(0, Math.floor(limit));
}

/**
 * 继承原版 seats.js 的席位拼音排序规则：
 * 1. 同位置 ASCII 字符排在非 ASCII 字符之前并按字典序比较；
 * 2. 中文及非 ASCII 名称按无声调拼音逐段比较；
 * 3. 同音按原文 localeCompare 稳定收尾。
 * @param {readonly string[]} names
 * @returns {string[]}
 */
export function sortSeatNamesByPinyin(names) {
  const decorated = names
    .map((name) => name.trim())
    .filter(Boolean)
    .map((original) => ({
      original,
      segments: pinyin(original, { toneType: 'none', type: 'array', nonZh: 'consecutive' })
        .map((seg) => seg.trim().toLowerCase())
        .filter(Boolean),
    }));

  decorated.sort((a, b) => {
    const maxLen = Math.max(a.original.length, b.original.length);
    for (let i = 0; i <= maxLen; ++i) {
      if (i === b.original.length) return i === a.original.length ? 0 : 1;
      if (i === a.original.length) return -1;
      const codeA = a.original.charCodeAt(i);
      const codeB = b.original.charCodeAt(i);
      if (codeA > 127) {
        if (codeB > 127) break;
        return 1;
      }
      if (codeB > 127) return -1;
      const cmp = EN_COLLATOR.compare(a.original.charAt(i), b.original.charAt(i));
      if (cmp !== 0) return cmp;
    }

    for (let i = 0; i < a.segments.length; ++i) {
      if (i === b.segments.length) return 1;
      const cmp = EN_COLLATOR.compare(a.segments[i], b.segments[i]);
      if (cmp !== 0) return cmp;
    }
    if (a.segments.length < b.segments.length) return -1;
    return ZH_COLLATOR.compare(a.original, b.original);
  });

  return decorated.map((item) => item.original);
}
