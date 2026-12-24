#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants, copyFile, link, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chunkBytes, writeArchive } from '../meeting-archive.mjs';
import { sanitizeFilename } from '../save-filename.mjs';
import { convertLegacyToLocalDraft, readLegacySource } from './index.js';
import { readMeeting } from '../../local/model.js';

function* attachmentChunks({ bytes }) {
  for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
    yield bytes.subarray(offset, offset + chunkBytes);
  }
}

async function publishArchive(tempPath, outDir, base, usedNames) {
  for (let suffix = 1; ; suffix += 1) {
    const filename = `${base}${suffix === 1 ? '' : '-' + suffix}.clmeeting`;
    const key = filename.toLowerCase();
    if (usedNames.has(key)) continue;
    const path = join(outDir, filename);
    try {
      // 原子创建且不覆盖已有文件。移动磁盘等不支持硬链接的卷改用排他复制。
      await link(tempPath, path).catch((error) => {
        if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
        return copyFile(tempPath, path, constants.COPYFILE_EXCL);
      });
      usedNames.add(key);
      return path;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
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
    const { meeting, attachments: files } = convertLegacyToLocalDraft(conf);
    const draft = { meeting: readMeeting(meeting), mode: 'cover', selected: files[0]?.id ?? null, files };
    const tempPath = join(outDir, `.${randomUUID()}.tmp`);
    try {
      await writeArchive(tempPath, draft, attachmentChunks);
      const targetPath = await publishArchive(tempPath, outDir, sanitizeFilename(conf.name), usedNames);
      console.log(`已导出：${targetPath}`);
    } finally {
      await rm(tempPath, { force: true });
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
