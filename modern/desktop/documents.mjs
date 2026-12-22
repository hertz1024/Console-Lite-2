import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open as openFile, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { constants, createGzip, gunzip } from 'node:zlib';
import { MODES, readMeeting } from '../local/model.js';
import { convertLegacyToLocalDraft, readLegacySource } from '../common/legacy-import/index.js';

const decode = promisify(gunzip);
const fileKind = 'console-lite-meeting';
const assetId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const supportedType = /^(?:application\/pdf|text\/markdown|image\/(?:png|jpeg|gif|webp|bmp))$/;
const maxDocumentBytes = 512 * 1024 * 1024;
const maxJsonDocumentBytes = 64 * 1024 * 1024;

async function replaceFile(path, write) {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await write(temporary);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function* archiveChunks(draft, attachments) {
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
    const entry = JSON.stringify(file);
    yield count(`${index ? ',' : ''}${entry.slice(0, -1)},"data":"`);
    const encoder = new StringDecoder('base64');
    for await (const bytes of createReadStream(join(attachments, file.id), { highWaterMark: 3 * 1024 * 1024 })) {
      yield count(encoder.write(bytes));
    }
    yield count(`${encoder.end()}"}`);
  }
  yield count(']}');
}

function readSnapshot(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.files) || !Object.hasOwn(MODES, value.mode)) {
    throw new Error('会议文件格式无效。');
  }
  const ids = new Set();
  const files = value.files.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('会议附件格式无效。');
    const { id, name, type, page } = item;
    if (!assetId.test(id) || ids.has(id) || typeof name !== 'string' || !name.trim()
        || !supportedType.test(type) || !Number.isSafeInteger(page) || page < 1) {
      throw new Error('会议附件格式无效。');
    }
    ids.add(id);
    return { id, name, type, page };
  });
  const { mode, selected } = value;
  return { meeting: readMeeting(value.meeting), mode, files, selected: ids.has(selected) ? selected : null };
}

export class Documents {
  constructor(root) {
    this.root = root;
    this.assets = join(root, 'attachments');
    this.recovery = join(root, 'recovery.json');
    this.path = null;
    this.pending = Promise.resolve();
    this.nextRecovery = null;
    this.recoveryRunning = false;
    this.cleanupPromise = null;
  }

  flushCleanup() {
    return this.cleanupPromise;
  }

  get filename() {
    return this.path ? basename(this.path) : null;
  }

  async restore() {
    await mkdir(this.assets, { recursive: true });
    let saved;
    try {
      saved = JSON.parse(await readFile(this.recovery, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
    const draft = readSnapshot(saved.draft);
    this.path = typeof saved.path === 'string' ? saved.path : null;
    const keep = new Set(draft.files.map(({ id }) => id));
    const unused = (await readdir(this.assets)).filter((id) => assetId.test(id) && !keep.has(id));
    if (unused.length) {
      const prior = this.cleanupPromise;
      const current = Promise.all([
        ...(prior ? [prior] : []),
        ...unused.map((id) => rm(join(this.assets, id), { force: true }).catch(() => {})),
      ]).then(() => {}).finally(() => {
        if (this.cleanupPromise === current) this.cleanupPromise = null;
      });
      this.cleanupPromise = current;
    }
    return { draft, filename: this.filename, dirty: Boolean(saved.dirty) };
  }

  saveRecovery(value, dirty) {
    const draft = readSnapshot(value);
    const body = JSON.stringify({ draft, path: this.path, dirty });
    if (this.nextRecovery) {
      this.nextRecovery.body = body;
      return this.nextRecovery.promise;
    }
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.nextRecovery = { body, promise, resolve, reject };
    if (!this.recoveryRunning) {
      this.recoveryRunning = true;
      void this.drainRecovery();
    }
    this.pending = promise;
    return promise;
  }

  async drainRecovery() {
    while (this.nextRecovery) {
      const current = this.nextRecovery;
      this.nextRecovery = null;
      try {
        await replaceFile(this.recovery, (temporary) => writeFile(temporary, current.body, { flag: 'wx', flush: true }));
        current.resolve();
      } catch (error) {
        current.reject(error);
      }
    }
    this.recoveryRunning = false;
  }

  async putAttachment(data) {
    await mkdir(this.assets, { recursive: true });
    const id = randomUUID();
    await writeFile(join(this.assets, id), data, { flag: 'wx' });
    return id;
  }

  attachmentPath(id) {
    if (typeof id !== 'string' || !assetId.test(id)) throw new Error('附件编号无效。');
    return join(this.assets, id);
  }

  readAttachment(id) {
    return readFile(this.attachmentPath(id));
  }

  async open(path) {
    const info = await stat(path);
    if (info.size > maxDocumentBytes) throw new Error('会议文件过大，无法打开。');
    const magic = Buffer.alloc(2);
    const handle = await openFile(path, 'r');
    try {
      await handle.read(magic, 0, 2, 0);
    } finally {
      await handle.close();
    }
    const isGzip = magic[0] === 0x1f && magic[1] === 0x8b;
    if (!isGzip && info.size > maxJsonDocumentBytes) {
      throw new Error('会议文件过大，无法打开。');
    }
    let data = await readFile(path);
    let content;
    if (isGzip) {
      try {
        const unpacked = await decode(data, { maxOutputLength: maxDocumentBytes });
        data = null;
        content = JSON.parse(unpacked);
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('会议文件过大，无法打开。', { cause: error });
        throw error;
      }
    } else {
      content = JSON.parse(data);
      data = null;
    }
    if (!content || typeof content !== 'object' || Array.isArray(content) || content.kind !== fileKind) {
      const meeting = readMeeting(content);
      this.path = null;
      return { draft: { meeting, mode: 'cover', files: [], selected: null }, filename: null, dirty: true };
    }
    if (content.version !== 1) throw new Error('此会议文件需要更新的 Console Lite。');
    const draft = readSnapshot(content);
    const createdIds = [];
    try {
      for (const [index, attachment] of draft.files.entries()) {
        const entry = content.files[index];
        if (typeof entry.data !== 'string' || !entry.data.length) throw new Error(`附件 ${attachment.name} 缺失。`);
        const payload = Buffer.from(entry.data, 'base64');
        entry.data = undefined;
        const previous = attachment.id;
        const id = await this.putAttachment(payload);
        createdIds.push(id);
        attachment.id = id;
        if (draft.selected === previous) draft.selected = attachment.id;
      }
    } catch (error) {
      for (const id of createdIds) {
        await rm(join(this.assets, id), { force: true }).catch(() => {});
      }
      throw error;
    }
    this.path = path;
    return { draft, filename: this.filename, dirty: false };
  }

  async readLegacyConferences(sourcePath) {
    const { conferences } = await readLegacySource(sourcePath);
    if (!conferences.length) throw new Error('未在旧版数据中找到可导入的委员会。');
    return conferences;
  }

  async inspectLegacy(sourcePath) {
    const conferences = await this.readLegacyConferences(sourcePath);
    return conferences.map((conf) => ({
      id: conf.id,
      name: conf.name,
      seatCount: conf.seats.length,
      timerCount: conf.timers.length,
      speakerListCount: conf.speakerLists.length,
      voteCount: conf.votes.length,
      fileCount: conf.files.length,
      warnings: conf.warnings,
    }));
  }

  async importLegacyConference(target) {
    await mkdir(this.assets, { recursive: true });
    const converted = convertLegacyToLocalDraft(target);
    const meeting = readMeeting(converted.meeting);
    const warnings = [...converted.warnings];
    const maxMarkdownBytes = 10 * 1024 * 1024;
    const maxSingleAttachmentBytes = 100 * 1024 * 1024;
    // base64 膨胀约 4/3，预留安全预算确保后续保存 .clmeeting 不会超过 512 MiB 归档上限
    const maxTotalRawBytes = Math.floor(maxDocumentBytes * 0.72);
    const createdIds = [];
    const files = [];
    let totalRawBytes = 0;
    try {
      for (const att of converted.attachments) {
        const limit = att.kind === 'markdown' ? maxMarkdownBytes : maxSingleAttachmentBytes;
        if (att.bytes.byteLength <= 0 || att.bytes.byteLength > limit) {
          warnings.push(`资料「${att.name}」超出单文件大小上限，已跳过。`);
          continue;
        }
        if (totalRawBytes + att.bytes.byteLength > maxTotalRawBytes) {
          warnings.push(`会议附件总大小超出归档上限，已跳过「${att.name}」。`);
          continue;
        }
        const id = await this.putAttachment(Buffer.from(att.bytes.buffer, att.bytes.byteOffset, att.bytes.byteLength));
        createdIds.push(id);
        files.push({ id, name: att.name, type: att.type, page: 1 });
        totalRawBytes += att.bytes.byteLength;
      }
    } catch (error) {
      for (const id of createdIds) {
        await rm(join(this.assets, id), { force: true }).catch(() => {});
      }
      throw error;
    }
    this.path = null;
    return {
      draft: { meeting, mode: 'cover', files, selected: files[0]?.id ?? null },
      filename: null,
      dirty: true,
      warnings,
    };
  }

  async importLegacy(sourcePath, conferenceId) {
    const conferences = await this.readLegacyConferences(sourcePath);
    const target = conferenceId
      ? conferences.find((item) => item.id === conferenceId)
      : conferences[0];
    if (!target) throw new Error('未找到指定的旧版委员会。');
    return this.importLegacyConference(target);
  }

  async save(value, path) {
    const draft = readSnapshot(value);
    await replaceFile(path, (temporary) => pipeline(
      archiveChunks(draft, this.assets),
      createGzip({ level: constants.Z_BEST_SPEED }),
      createWriteStream(temporary, { flags: 'wx', flush: true }),
    ));
    this.path = path;
    return this.filename;
  }
}
