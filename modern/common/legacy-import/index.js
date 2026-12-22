import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { estimatePdfPageCount, parseLegacyStorage } from './archive-core.js';
import { extractTarToMap, extractTarToMapAsync } from './tar.js';

export { estimatePdfPageCount, parseLegacyStorage };

const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;

/**
 * 从文件系统只读收集旧版 storage 目录内容为虚拟文件映射，强制执行体积上限。
 * @param {string} storageDir
 * @param {{ maxBytes?: number, maxEntries?: number }} [options]
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function readLegacyStorageDirectory(storageDir, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const maxEntries = options.maxEntries ?? 20_000;
  const info = await stat(storageDir);
  if (!info.isDirectory()) throw new Error('指定的旧版存储路径不是目录。');
  /** @type {Map<string, Uint8Array>} */
  const files = new Map();

  // 如果用户选中了外层目录且内部存在 storage/ 子目录，自动进入
  let root = storageDir;
  const topEntries = await readdir(storageDir, { withFileTypes: true });
  if (!topEntries.some((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'main.db')
      && topEntries.some((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'storage')) {
    const storageEntry = topEntries.find((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'storage');
    root = join(storageDir, storageEntry.name);
  }

  let totalBytes = 0;
  let entryCount = 0;
  const dirs = await readdir(root, { withFileTypes: true });
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    if (!/\.(?:db|files)$/i.test(dir.name)) continue;
    const subPath = join(root, dir.name);
    const items = await readdir(subPath, { withFileTypes: true });
    for (const item of items) {
      if (!item.isFile()) continue;
      entryCount += 1;
      if (entryCount > maxEntries) throw new Error('旧版数据目录内文件数量超出允许上限。');
      const fullPath = join(subPath, item.name);
      const itemStat = await stat(fullPath);
      totalBytes += itemStat.size;
      if (totalBytes > maxBytes) throw new Error('旧版数据目录体积超出允许上限。');
      const bytes = await readFile(fullPath);
      files.set(`${dir.name}/${item.name}`, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
  }
  return files;
}

/**
 * 从文件路径（.tar / .tar.gz / .tgz 或旧 storage 目录）只读解析全部旧版委员会数据。
 * @param {string} sourcePath
 * @param {{ maxBytes?: number, maxEntries?: number, targetConferenceId?: string }} [options]
 */
export async function readLegacySource(sourcePath, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const info = await stat(sourcePath);
  if (info.isDirectory()) {
    return parseLegacyStorage(await readLegacyStorageDirectory(sourcePath, options), options);
  }
  if (!info.isFile()) {
    throw new Error('请选择常规旧版归档文件或旧版 storage 目录。');
  }
  if (info.size > maxBytes) {
    throw new Error('旧版归档文件超出允许体积上限。');
  }
  const raw = await readFile(sourcePath);
  const filesMap = await extractTarToMapAsync(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), options);
  return parseLegacyStorage(filesMap, options);
}

/**
 * 从 tar 字节缓冲区同步只读解析旧版委员会数据（主要用于单测与小归档场景）。
 * @param {Uint8Array} tarBytes
 * @param {{ maxBytes?: number, maxEntries?: number, targetConferenceId?: string }} [options]
 */
export function readLegacyTarBytes(tarBytes, options = {}) {
  return parseLegacyStorage(extractTarToMap(tarBytes, options), options);
}

/**
 * 从 tar 字节缓冲区异步流式只读解析旧版委员会数据（避免大 gzip 阻塞事件循环）。
 * @param {Uint8Array} tarBytes
 * @param {{ maxBytes?: number, maxEntries?: number, targetConferenceId?: string }} [options]
 */
export async function readLegacyTarBytesAsync(tarBytes, options = {}) {
  return parseLegacyStorage(await extractTarToMapAsync(tarBytes, options), options);
}

/**
 * 将单个旧版委员会数据转换为本地版 v4 会议草稿及附件列表。
 * @param {ReturnType<typeof parseLegacyStorage>['conferences'][number]} conference
 */
export function convertLegacyToLocalDraft(conference) {
  const timers = conference.timers.length
    ? conference.timers.slice(0, 100).map((item) => ({
      id: randomUUID(),
      label: item.label,
      duration: item.duration,
      remainingMs: item.left * 1000,
      deadline: null,
    }))
    : [{ id: randomUUID(), label: '发言时间', duration: 90, remainingMs: 90_000, deadline: null }];

  const speakerLists = conference.speakerLists.length
    ? conference.speakerLists.slice(0, 50).map((item) => {
      const entries = item.entries.slice(0, 500);
      const currentIndex = entries.length === 0 ? -1 : Math.min(Math.max(item.currentIndex, -1), entries.length);
      return {
        id: randomUUID(),
        name: item.name,
        entries,
        currentIndex,
        speech: {
          current: { duration: item.eachSeconds, remainingMs: item.eachLeftSeconds * 1000, deadline: null },
          total: { duration: item.totalSeconds, remainingMs: item.totalLeftSeconds * 1000, deadline: null },
        },
      };
    })
    : [{
      id: randomUUID(),
      name: '主发言名单',
      entries: [],
      currentIndex: -1,
      speech: {
        current: { duration: 90, remainingMs: 90_000, deadline: null },
        total: { duration: 0, remainingMs: 0, deadline: null },
      },
    }];

  const firstList = speakerLists[0];
  const seats = conference.seats.slice(0, 500).map((seat) => ({
    name: seat.name,
    status: seat.present ? 'present' : 'pending',
  }));

  const votes = conference.votes.slice(0, 100).map((vote) => {
    const rule = vote.target === -1 ? 'legacy-two-thirds' : vote.target > 0 ? 'fixed' : 'none';
    const target = rule === 'fixed' ? Math.min(vote.target, 500) : null;
    const hasActivity = vote.iteration > 0 || vote.matrix.some((row) => row.status !== 'pending');
    const records = vote.matrix.slice(0, 500);
    return {
      id: randomUUID(),
      title: vote.title,
      rule,
      target,
      rounds: hasActivity && records.length
        ? [{ kind: 'fresh', closed: !vote.running, records }]
        : [],
    };
  });

  const attachments = conference.files.map((file) => ({
    id: randomUUID(),
    name: basename(file.name) || '未命名文件',
    type: file.mimeType,
    kind: file.kind,
    page: 1,
    bytes: file.bytes,
  }));

  const meeting = {
    version: 4,
    title: conference.name,
    subtitle: '',
    detail: '',
    timers,
    selectedTimerId: timers[0].id,
    timer: {
      label: timers[0].label,
      duration: timers[0].duration,
      remainingMs: timers[0].remainingMs,
      deadline: null,
    },
    speakerLists,
    selectedSpeakerListId: firstList.id,
    speech: {
      current: { ...firstList.speech.current },
      total: { ...firstList.speech.total },
    },
    currentSpeaker: firstList.currentIndex >= 0 ? (firstList.entries[firstList.currentIndex] ?? '') : '',
    speakers: firstList.currentIndex >= 0 ? firstList.entries.slice(firstList.currentIndex + 1) : [...firstList.entries],
    seats,
    votes,
    selectedVoteId: votes[0]?.id ?? null,
  };

  return {
    meeting,
    attachments,
    warnings: [...conference.warnings],
  };
}
