#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createGzip } from 'node:zlib';
import { convertLegacyToLocalDraft, readLegacySource } from './index.js';
import { readMeeting } from '../../local/model.js';

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_CLMEETING_BYTES = 512 * 1024 * 1024;

function sanitizeFilename(title) {
  let cleaned = (typeof title === 'string' ? title : '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned) cleaned = '未命名会议';
  if (WINDOWS_RESERVED_NAME.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned;
}

async function* streamArchiveChunks(meeting, attachments) {
  let size = 0;
  function count(chunk) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_CLMEETING_BYTES) {
      throw new Error('导出的会议文件超出 512 MiB 上限，请清理部分大型附件后再试。');
    }
    return chunk;
  }

  const head = JSON.stringify({
    kind: 'console-lite-meeting',
    version: 1,
    meeting,
    mode: 'cover',
    selected: attachments[0]?.id ?? null,
  });
  yield count(`${head.slice(0, -1)},"files":[`);
  for (const [index, att] of attachments.entries()) {
    const meta = JSON.stringify({ id: att.id, name: att.name, type: att.type, page: 1 });
    yield count(`${index ? ',' : ''}${meta.slice(0, -1)},"data":"`);
    // 按 3 MiB 倍数分段编码 base64，防止一次性拼接超大字符串
    const chunkBytes = 3 * 1024 * 1024;
    for (let offset = 0; offset < att.bytes.byteLength; offset += chunkBytes) {
      const slice = att.bytes.subarray(offset, Math.min(offset + chunkBytes, att.bytes.byteLength));
      yield count(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'));
    }
    yield count('"}');
  }
  yield count(']}');
}

function usage() {
  console.log([
    '用法：npm run import:legacy -- <旧版 clexport.tar 或 storage 目录> [--out <输出目录>] [--list]',
    '',
    '选项：',
    '  --list          仅列出旧版归档中的委员会摘要，不写出文件',
    '  --out <目录>    指定 .clmeeting 输出目录（支持 --out=<目录>，默认为当前工作目录）',
  ].join('\n'));
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    usage();
    process.exitCode = args.length ? 0 : 1;
    return;
  }

  let sourcePath = '';
  let outDir = process.cwd();
  let listOnly = false;
  let positionalOnly = false;

  for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg === '--list') {
      listOnly = true;
      continue;
    }
    if (!positionalOnly && arg === '--out') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        console.error('错误：--out 后必须指定输出目录。');
        process.exitCode = 1;
        return;
      }
      outDir = resolve(next);
      i += 1;
      continue;
    }
    if (!positionalOnly && arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) {
        console.error('错误：--out= 后必须指定输出目录。');
        process.exitCode = 1;
        return;
      }
      outDir = resolve(value);
      continue;
    }
    if (!positionalOnly && arg.startsWith('-')) {
      console.error(`错误：未知选项 ${arg}。`);
      usage();
      process.exitCode = 1;
      return;
    }
    if (sourcePath) {
      console.error(`错误：多余的位置参数 ${arg}。`);
      usage();
      process.exitCode = 1;
      return;
    }
    sourcePath = resolve(arg);
  }

  if (!sourcePath) {
    usage();
    process.exitCode = 1;
    return;
  }

  const { conferences } = await readLegacySource(sourcePath);
  if (!conferences.length) {
    console.error('未在指定路径中找到任何旧版 Console Lite 委员会数据。');
    process.exitCode = 1;
    return;
  }

  console.log(`在旧版数据中共发现 ${conferences.length} 个委员会：`);
  for (const conf of conferences) {
    console.log(
      `- ${conf.name} [${conf.id}]：${conf.seats.length} 席位，${conf.timers.length} 计时器，`
      + `${conf.speakerLists.length} 发言名单，${conf.votes.length} 表决，${conf.files.length} 资料`,
    );
    for (const warning of conf.warnings) {
      console.warn(`  ! ${warning}`);
    }
  }

  if (listOnly) return;

  await mkdir(outDir, { recursive: true });
  const usedNames = new Set();
  for (const conf of conferences) {
    const converted = convertLegacyToLocalDraft(conf);
    const meeting = readMeeting(converted.meeting);
    const base = sanitizeFilename(conf.name);
    let filename = `${base}.clmeeting`;
    let suffix = 2;
    while (usedNames.has(filename.toLowerCase())) {
      filename = `${base}-${suffix++}.clmeeting`;
    }
    usedNames.add(filename.toLowerCase());
    const targetPath = join(outDir, filename);
    const tempPath = join(outDir, `.${filename}.${randomUUID()}.tmp`);
    try {
      await pipeline(
        streamArchiveChunks(meeting, converted.attachments),
        createGzip({ level: constants.Z_BEST_SPEED }),
        createWriteStream(tempPath, { flags: 'wx' }),
      );
      await rename(tempPath, targetPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    console.log(`已导出：${targetPath}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
