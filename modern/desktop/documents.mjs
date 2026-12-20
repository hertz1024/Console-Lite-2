import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open as openFile, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { constants, createGzip, gunzip } from 'node:zlib';
import { MODES, readMeeting } from '../local/model.js';

const decode = promisify(gunzip);
const fileKind = 'console-lite-meeting';
const assetId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const supportedType = /^(?:application\/pdf|image\/(?:png|jpeg|gif|webp|bmp))$/;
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
    for await (const bytes of createReadStream(join(attachments, file.id))) {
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
    for (const id of unused) await rm(join(this.assets, id), { force: true });
    return { draft, filename: this.filename, dirty: Boolean(saved.dirty) };
  }

  saveRecovery(value, dirty) {
    const draft = readSnapshot(value);
    const body = JSON.stringify({ draft, path: this.path, dirty });
    this.pending = this.pending.catch(() => {}).then(() =>
      replaceFile(this.recovery, (temporary) => writeFile(temporary, body, { flag: 'wx', flush: true })));
    return this.pending;
  }

  async putAttachment(data) {
    const id = randomUUID();
    await writeFile(join(this.assets, id), data, { flag: 'wx' });
    return id;
  }

  readAttachment(id) {
    if (!assetId.test(id)) throw new Error('附件编号无效。');
    return readFile(join(this.assets, id));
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
    const data = await readFile(path);
    let content;
    if (isGzip) {
      try {
        content = JSON.parse(await decode(data, { maxOutputLength: maxDocumentBytes }));
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('会议文件过大，无法打开。');
        throw error;
      }
    } else {
      content = JSON.parse(data);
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
        const { data: bytes } = content.files[index];
        if (typeof bytes !== 'string' || !bytes.length) throw new Error(`附件 ${attachment.name} 缺失。`);
        const previous = attachment.id;
        const id = await this.putAttachment(Buffer.from(bytes, 'base64'));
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
