import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertUnifiedVersions } from '../common/release-meta.mjs';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 读取指定根目录下四份清单与三份锁文件并校验版本号一致性。
 * @param {string} rootDir
 * @param {string} [tag]
 * @param {{ requireTag?: boolean }} [options]
 */
export async function verifyWorkspaceVersions(rootDir = modernRoot, tag, options = {}) {
  const [modernPkg, desktopPkg, cloudPkg, cfPkg, modernLock, desktopLock, cfLock] = await Promise.all([
    readFile(resolve(rootDir, 'package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'desktop/package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'cloud-desktop/package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'cloudflare/package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'package-lock.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'desktop/package-lock.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'cloudflare/package-lock.json'), 'utf8').then(JSON.parse),
  ]);
  return assertUnifiedVersions(
    {
      modern: modernPkg.version,
      desktop: desktopPkg.version,
      cloudDesktop: cloudPkg.version,
      cloudflare: cfPkg.version ?? null,
      modernLock: modernLock.version ?? null,
      modernLockRoot: modernLock.packages?.['']?.version ?? null,
      desktopLock: desktopLock.version ?? null,
      desktopLockRoot: desktopLock.packages?.['']?.version ?? null,
      cloudflareLock: cfLock.version ?? null,
      cloudflareLockRoot: cfLock.packages?.['']?.version ?? null,
    },
    tag,
    options,
  );
}

/**
 * 解析命令行参数，支持 --tag=<val> / --tag <val> 与 --require-tag，拒绝缺值与未知参数。
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ tag: string | undefined, requireTag: boolean }}
 */
export function parseVerifyArgs(argv, env = process.env) {
  let tag;
  let tagExplicit = false;
  let requireTag = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require-tag') {
      requireTag = true;
      continue;
    }
    if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
      tagExplicit = true;
      continue;
    }
    if (arg === '--tag') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --tag.');
      tag = argv[++i];
      tagExplicit = true;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!tagExplicit && env.RELEASE_TAG !== undefined) {
    tag = env.RELEASE_TAG;
  }
  if (tagExplicit && tag === '') {
    throw new Error('Option --tag cannot be empty.');
  }
  return { tag, requireTag };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32'
    ? import.meta.url.toLowerCase() === entry.toLowerCase()
    : import.meta.url === entry;
}

if (isDirectRun()) {
  const { tag, requireTag } = parseVerifyArgs(process.argv.slice(2));
  const result = await verifyWorkspaceVersions(modernRoot, tag, { requireTag });
  console.log(JSON.stringify(result));
}
