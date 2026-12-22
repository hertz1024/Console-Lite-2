import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expectedReleaseFiles, formatReleaseNotes, isPrereleaseVersion } from '../common/release-meta.mjs';

/**
 * 流式计算文件 SHA-256 十六进制摘要。
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolveDone, rejectDone) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolveDone);
    stream.on('error', rejectDone);
  });
  return hash.digest('hex');
}

/**
 * 核验全部 13 个预期发布产物齐全且非空，生成 SHA256SUMS.txt 及可选 Release Notes 文件。
 * @param {{ dir: string, version: string, outNotes?: string }} options
 */
export async function prepareReleaseAssets({ dir, version, outNotes }) {
  const targetDir = resolve(dir);
  const expected = expectedReleaseFiles(version);
  const missing = [];
  const lines = [];

  for (const name of [...expected].sort((a, b) => a.localeCompare(b))) {
    const fullPath = join(targetDir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile() || info.size <= 0) {
        missing.push(name);
        continue;
      }
      const digest = await sha256File(fullPath);
      lines.push(`${digest}  ${name}`);
    } catch {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Missing or empty release artifacts: ${missing.join(', ')}`);
  }

  const checksumsPath = join(targetDir, 'SHA256SUMS.txt');
  await writeFile(checksumsPath, `${lines.join('\n')}\n`, 'utf8');

  let notesPath = null;
  if (outNotes) {
    notesPath = resolve(outNotes);
    await writeFile(notesPath, formatReleaseNotes(version), 'utf8');
  }

  return {
    version,
    prerelease: isPrereleaseVersion(version),
    count: lines.length,
    checksumsPath,
    notesPath,
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' && i + 1 < argv.length) { options.dir = argv[++i]; continue; }
    if (arg.startsWith('--dir=')) { options.dir = arg.slice('--dir='.length); continue; }
    if (arg === '--version' && i + 1 < argv.length) { options.version = argv[++i]; continue; }
    if (arg.startsWith('--version=')) { options.version = arg.slice('--version='.length); continue; }
    if (arg === '--out-notes' && i + 1 < argv.length) { options.outNotes = argv[++i]; continue; }
    if (arg.startsWith('--out-notes=')) { options.outNotes = arg.slice('--out-notes='.length); continue; }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.dir || !options.version) {
    throw new Error('Usage: node scripts/prepare-release.mjs --dir <artifactsDir> --version <semver> [--out-notes <file>]');
  }
  return options;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32'
    ? import.meta.url.toLowerCase() === entry.toLowerCase()
    : import.meta.url === entry;
}

if (isDirectRun()) {
  const result = await prepareReleaseAssets(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result));
}
