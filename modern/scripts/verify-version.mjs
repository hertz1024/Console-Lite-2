import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertUnifiedVersions } from '../common/release-meta.mjs';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 读取指定根目录下三份清单并校验版本号一致性。
 * @param {string} rootDir
 * @param {string} [tag]
 */
export async function verifyWorkspaceVersions(rootDir = modernRoot, tag) {
  const [modernPkg, desktopPkg, cloudPkg] = await Promise.all([
    readFile(resolve(rootDir, 'package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'desktop/package.json'), 'utf8').then(JSON.parse),
    readFile(resolve(rootDir, 'cloud-desktop/package.json'), 'utf8').then(JSON.parse),
  ]);
  return assertUnifiedVersions(
    { modern: modernPkg.version, desktop: desktopPkg.version, cloudDesktop: cloudPkg.version },
    tag,
  );
}

/**
 * 解析命令行中的 --tag 参数。
 * @param {string[]} argv
 * @returns {string | undefined}
 */
export function parseTagArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--tag=')) return arg.slice('--tag='.length);
    if (arg === '--tag' && i + 1 < argv.length) return argv[i + 1];
  }
  return process.env.RELEASE_TAG || undefined;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32'
    ? import.meta.url.toLowerCase() === entry.toLowerCase()
    : import.meta.url === entry;
}

if (isDirectRun()) {
  const tag = parseTagArg(process.argv.slice(2));
  const result = await verifyWorkspaceVersions(modernRoot, tag);
  console.log(JSON.stringify(result));
}
