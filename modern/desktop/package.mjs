import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { flipFuses, FuseState, FuseVersion, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { normalizeDefaultOrigin } from '../cloud-desktop/helpers.mjs';
import { semverToWindowsVersion } from '../common/release-meta.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const dist = resolve(here, '../dist');

const rawArgs = process.argv.slice(2);
const allowedFlags = new Set(['--installer', '--no-archive']);
const flags = new Set();
const positional = [];
for (const arg of rawArgs) {
  if (arg.startsWith('--')) {
    if (!allowedFlags.has(arg)) throw new Error(`Unknown packaging option: ${arg}`);
    flags.add(arg);
  } else {
    positional.push(arg);
  }
}

const cloud = positional[0] === 'cloud';
const edition = cloud ? 'cloud-desktop' : 'desktop';
const out = join(dist, edition);
const [platform = process.platform, arch = process.arch] = positional.slice(cloud ? 1 : 0);
const buildInstaller = flags.has('--installer') || process.env.CONSOLE_LITE_BUILD_INSTALLER === '1';
// 仅用于冒烟测试的打包轮次：跳过 .zip 归档（安全校验与签名照常执行，--installer 仍会生成安装包）。
const skipArchiveReason = flags.has('--no-archive') ? '--no-archive'
  : process.env.CONSOLE_LITE_SKIP_ARCHIVE === '1' ? 'CONSOLE_LITE_SKIP_ARCHIVE=1' : null;
const skipArchive = Boolean(skipArchiveReason);
const disableInspect = process.env.CONSOLE_LITE_DISABLE_INSPECT === '1';

if (platform !== process.platform || !['win32', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
  throw new Error('Build on Windows or macOS using its native Electron runtime. Supported architectures: x64 and arm64.');
}

const source = resolve(here, '..', edition);
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const toolchain = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'));
const windowsVersion = semverToWindowsVersion(manifest.version);
const defaultOrigin = cloud ? normalizeDefaultOrigin(process.env.CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN) : '';

/**
 * 脱敏执行外部命令：失败时仅输出操作名与退出码，绝不暴露命令行中的密码/凭据。
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').ExecFileSyncOptions} [options]
 */
function runRedacted(label, command, args, options = {}) {
  try {
    execFileSync(command, args, options);
  } catch (error) {
    const status = typeof error?.status === 'number' ? error.status : 'unknown';
    throw new Error(`${label} failed (exit code ${status}).`);
  }
}

/**
 * 定位 Windows NSIS 编译器 makensis.exe。
 * @returns {string}
 */
function findMakensis() {
  const candidates = [
    process.env.MAKENSIS?.trim(),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    execFileSync('makensis', ['/VERSION'], { stdio: 'ignore', windowsHide: true });
    return 'makensis';
  } catch {
    throw new Error('NSIS (makensis) is required when building Windows installers. Install NSIS or set MAKENSIS.');
  }
}

/**
 * 定位 Windows SDK signtool.exe（优先环境变量，其次探测 Windows Kits 安装目录）。
 * @returns {string}
 */
function findSigntool() {
  const explicit = process.env.WINDOWS_SIGN_TOOL?.trim();
  if (explicit) {
    if (!existsSync(explicit)) throw new Error('Configured WINDOWS_SIGN_TOOL path does not exist.');
    return explicit;
  }
  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (existsSync(kitsBin)) {
    // 优先使用最新版本号目录下的 x64 signtool.exe
    const archDir = process.arch === 'arm64' ? 'arm64' : 'x64';
    const versions = execFileSync('cmd.exe', ['/c', 'dir', '/b', '/ad', '/o-n', kitsBin], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).map((line) => line.trim()).filter((line) => /^\d+\./.test(line));
    for (const ver of versions) {
      const candidate = join(kitsBin, ver, archDir, 'signtool.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'signtool.exe';
}

/**
 * 预留 Windows 代码签名钩子：仅在显式配置证书路径时通过 signtool 对目标二进制执行 SHA-256 签名，失败报错脱敏。
 * @param {string} targetFile
 */
function signWindowsFile(targetFile) {
  const pfx = process.env.WINDOWS_SIGN_PFX?.trim();
  const password = process.env.WINDOWS_SIGN_PASSWORD;
  if (!pfx) return;
  if (!existsSync(pfx)) {
    throw new Error('WINDOWS_SIGN_PFX must point to an existing PFX certificate file.');
  }
  const timestamp = process.env.WINDOWS_SIGN_TIMESTAMP_URL?.trim() || 'https://timestamp.digicert.com';
  let tsUrl;
  try {
    tsUrl = new URL(timestamp);
  } catch {
    throw new Error('WINDOWS_SIGN_TIMESTAMP_URL must be a valid http(s) URL.');
  }
  if (tsUrl.protocol !== 'https:' && tsUrl.protocol !== 'http:') {
    throw new Error('WINDOWS_SIGN_TIMESTAMP_URL must use https:// or http://.');
  }
  const signtool = findSigntool();
  const args = ['sign', '/fd', 'SHA256', '/tr', tsUrl.href, '/td', 'SHA256', '/f', pfx];
  if (password) args.push('/p', password);
  args.push(targetFile);
  runRedacted('Windows code signing', signtool, args, { stdio: 'inherit', windowsHide: true });
}

/**
 * 返回 macOS 公证工具（xcrun notarytool）认证参数；未配置凭据时返回 null。
 * @returns {string[] | null}
 */
function appleNotaryAuthArgs() {
  const keyPath = process.env.APPLE_NOTARY_KEY_PATH?.trim();
  const keyId = process.env.APPLE_NOTARY_KEY_ID?.trim();
  const issuer = process.env.APPLE_NOTARY_ISSUER?.trim();
  if (keyPath && keyId && issuer) {
    if (!existsSync(keyPath)) throw new Error('APPLE_NOTARY_KEY_PATH must point to an existing .p8 key file.');
    return ['--key', keyPath, '--key-id', keyId, '--issuer', issuer];
  }
  const appleId = process.env.APPLE_ID?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const password = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  if (appleId && teamId && password) {
    return ['--apple-id', appleId, '--team-id', teamId, '--password', password];
  }
  return null;
}

/**
 * 提交 macOS 产物公证并在公证通过后将票据装订到目标 .app 或 .dmg（失败报错脱敏）。
 * @param {string} submitArtifact
 * @param {string} stapleTarget
 * @param {string[]} authArgs
 */
function notarizeAndStapleMac(submitArtifact, stapleTarget, authArgs) {
  runRedacted('Apple notarization submit', 'xcrun', ['notarytool', 'submit', submitArtifact, ...authArgs, '--wait'], { stdio: 'inherit' });
  runRedacted('Apple stapler', 'xcrun', ['stapler', 'staple', stapleTarget], { stdio: 'inherit' });
}

/**
 * 为 NSIS 卸载段生成精确的文件与子目录清理清单，确保绝不误删用户同目录个人文件。
 * @param {string} appDir
 * @param {string} outPath
 */
async function writeNsisUninstallManifest(appDir, outPath) {
  const files = [];
  const dirs = [];
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = relative(appDir, full).replaceAll('/', '\\');
      if (entry.isDirectory()) {
        dirs.push(rel);
        await walk(full);
      } else {
        files.push(rel);
      }
    }
  }
  await walk(appDir);
  const escapeNsis = (value) => value.replaceAll('$', () => '$$').replaceAll('"', () => '$\\"');
  files.sort();
  dirs.sort((a, b) => b.split('\\').length - a.split('\\').length || b.localeCompare(a));
  const lines = [
    ...files.map((rel) => `Delete "$INSTDIR\\${escapeNsis(rel)}"`),
    ...dirs.map((rel) => `RMDir "$INSTDIR\\${escapeNsis(rel)}"`),
  ];
  await writeFile(outPath, `${lines.join('\n')}\n`, 'utf8');
}

/**
 * 带重试创建 macOS DMG 镜像，避免 CI 环境 Spotlight 扫描导致间歇性 Resource busy。
 * @param {string} volname
 * @param {string} srcfolder
 * @param {string} dmgPath
 */
async function createMacDmg(volname, srcfolder, dmgPath) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await rm(dmgPath, { force: true });
    try {
      execFileSync('hdiutil', [
        'create', '-volname', volname, '-srcfolder', srcfolder, '-fs', 'HFS+', '-ov', '-format', 'UDZO', dmgPath,
      ], { stdio: 'inherit' });
      execFileSync('hdiutil', ['verify', dmgPath], { stdio: 'inherit' });
      return;
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      await new Promise((done) => setTimeout(done, attempt * 2500));
    }
  }
}

/**
 * 打包完成后回读 Electron 二进制熔丝位，断言全部安全加固项已真实落盘生效。
 * @param {string} electronBinary
 */
async function assertFusesApplied(electronBinary) {
  const wire = await getCurrentFuseWire(electronBinary);
  const expected = {
    [FuseV1Options.RunAsNode]: FuseState.DISABLE,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
    [FuseV1Options.EnableNodeCliInspectArguments]: disableInspect ? FuseState.DISABLE : FuseState.ENABLE,
    [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
  };
  for (const [key, state] of Object.entries(expected)) {
    if (wire[key] !== state) {
      throw new Error(`Electron fuse verification failed for option ${key}: expected ${state}, got ${wire[key]}`);
    }
  }
}

const require = createRequire(import.meta.url);
const checksums = require('electron/checksums.json');
const temp = await realpath(tmpdir());
const stage = await mkdtemp(join(temp, 'console-lite-package-'));
if (dirname(await realpath(stage)) !== temp) throw new Error('Invalid packaging folder');

try {
  await Promise.all([edition, 'images', 'common'].map((dir) => mkdir(join(stage, dir))));
  const editionFiles = cloud
    ? ['main.mjs', 'helpers.mjs', 'preload.cjs', 'launcher.html', 'launcher.css', 'launcher.js']
    : ['main.mjs', 'helpers.mjs', 'preload.cjs', 'documents.mjs'];
  await Promise.all([
    writeFile(join(stage, 'package.json'), JSON.stringify({
      name: cloud ? 'console-lite-cloud' : 'console-lite',
      productName: manifest.productName, version: manifest.version, type: 'module',
      description: cloud ? 'Console Lite 云端联机' : 'Console Lite 本地会议主席台',
      main: `${edition}/main.mjs`, author: 'Liu Xiaoyi', license: 'MIT',
    })),
    ...editionFiles.map((name) => copyFile(join(source, name), join(stage, edition, name))),
    copyFile(join(here, '../common', 'save-filename.mjs'), join(stage, 'common', 'save-filename.mjs')),
    copyFile(join(root, 'images', 'icon_256x256.png'), join(stage, 'images', 'icon_256x256.png')),
    copyFile(join(root, 'LICENSE'), join(stage, 'LICENSE')),
  ]);
  if (cloud) {
    await mkdir(join(stage, 'web', 'src', 'assets'), { recursive: true });
    await Promise.all([
      writeFile(join(stage, edition, 'build-config.json'), JSON.stringify({ defaultOrigin })),
      copyFile(resolve(here, '../common/viewport.css'), join(stage, 'common', 'viewport.css')),
      copyFile(resolve(here, '../web/src/assets/roboto-thin.woff2'), join(stage, 'web', 'src', 'assets', 'roboto-thin.woff2')),
      copyFile(join(root, 'fonts', 'LICENSE_APACHE.txt'), join(stage, 'web', 'src', 'assets', 'LICENSE_APACHE.txt')),
    ]);
  } else {
    await mkdir(join(stage, 'local'));
    await mkdir(join(stage, 'dist'));
    await mkdir(join(stage, 'common', 'legacy-import'), { recursive: true });
    await Promise.all([
      copyFile(join(here, '../local/model.js'), join(stage, 'local', 'model.js')),
      copyFile(join(here, '../local/votes.js'), join(stage, 'local', 'votes.js')),
      ...['file-signature.js', 'format.js', 'i18n.js', 'markdown-bytes.js', 'meeting-archive.mjs', 'voting.js'].map((file) =>
        copyFile(join(here, '../common', file), join(stage, 'common', file))),
      ...['archive-core.js', 'index.js', 'leveldb.js', 'snappy.js', 'tar-core.js', 'tar.js'].map((file) =>
        copyFile(join(here, '../common/legacy-import', file), join(stage, 'common', 'legacy-import', file))),
      cp(join(dist, 'desktop-renderer'), join(stage, 'dist', 'desktop-renderer'), { recursive: true }),
    ]);
  }

  const appleSignIdentity = process.env.APPLE_SIGN_IDENTITY?.trim() || '-';
  const realAppleSign = appleSignIdentity !== '-';
  const appleNotaryArgs = realAppleSign ? appleNotaryAuthArgs() : null;
  const appBundleId = cloud ? 'org.consolelite.cloud' : 'org.consolelite.desktop';
  const macEntitlements = join(here, 'entitlements.mac.plist');

  const [directory] = await packager({
    dir: stage, out, platform, arch, electronVersion: toolchain.devDependencies.electron,
    name: manifest.productName, appBundleId,
    appCategoryType: 'public.app-category.productivity',
    asar: true, overwrite: true, prune: false,
    download: { checksums, cacheRoot: process.env.electron_config_cache },
    icon: join(root, 'images', platform === 'darwin' ? 'icon.icns' : 'icon.ico'),
    afterExtract: [async ({ buildPath, platform: targetPlatform }) => {
      const electronBinary = targetPlatform === 'darwin'
        ? join(buildPath, 'Electron.app')
        : join(buildPath, 'electron.exe');
      await flipFuses(electronBinary, {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: !disableInspect,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
      });
    }],
    ...(platform === 'darwin' ? {
      osxSign: realAppleSign
        ? {
            identity: appleSignIdentity,
            optionsForFile: () => ({ hardenedRuntime: true, entitlements: macEntitlements }),
            continueOnError: false,
          }
        : { identity: '-', identityValidation: false, continueOnError: false },
      ...(!cloud ? { extendInfo: { CFBundleDocumentTypes: [{
        CFBundleTypeName: 'Console Lite Meeting', CFBundleTypeExtensions: ['clmeeting'], CFBundleTypeRole: 'Editor',
      }] } } : {}),
    } : {}),
  });

  const prefix = cloud ? 'Console-Lite-Cloud' : 'Console-Lite';
  const archive = join(out, `${prefix}-${manifest.version}-${platform}-${arch}.zip`);

  if (platform === 'darwin') {
    const bundle = join(directory, `${manifest.productName}.app`);
    await assertFusesApplied(bundle);
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
    if (appleNotaryArgs) {
      const notaryZip = join(stage, 'notary-app.zip');
      execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, notaryZip]);
      notarizeAndStapleMac(notaryZip, bundle, appleNotaryArgs);
    }
    // 无论是否跳过归档都先清理旧 zip，避免上一轮遗留产物被误当作本次构建结果。
    await rm(archive, { force: true });
    if (skipArchive) {
      console.log(`Skipped zip archive (${skipArchiveReason}); app bundle at ${bundle}`);
    } else {
      execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, archive]);
      console.log(`Built ${archive}`);
    }

    if (buildInstaller) {
      const dmg = join(out, `${prefix}-${manifest.version}-${platform}-${arch}.dmg`);
      const dmgStage = await mkdtemp(join(temp, 'console-lite-dmg-'));
      try {
        execFileSync('ditto', [bundle, join(dmgStage, `${manifest.productName}.app`)]);
        await symlink('/Applications', join(dmgStage, 'Applications'));
        await createMacDmg(manifest.productName, dmgStage, dmg);
      } finally {
        await rm(dmgStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
      if (realAppleSign) {
        runRedacted('macOS DMG signing', 'codesign', ['--force', '--timestamp', '--sign', appleSignIdentity, dmg], { stdio: 'inherit' });
      }
      if (appleNotaryArgs) {
        notarizeAndStapleMac(dmg, dmg, appleNotaryArgs);
      }
      console.log(`Built ${dmg}`);
    }
  } else {
    const appExe = `${manifest.productName}.exe`;
    const packagedExe = join(directory, appExe);
    await assertFusesApplied(packagedExe);
    signWindowsFile(packagedExe);
    // 无论是否跳过归档都先清理旧 zip，避免上一轮遗留产物被误当作本次构建结果。
    await rm(archive, { force: true });
    if (skipArchive) {
      console.log(`Skipped zip archive (${skipArchiveReason}); executable at ${packagedExe}`);
    } else {
      execFileSync('tar.exe', ['-a', '-cf', archive, '-C', out, basename(directory)], { windowsHide: true });
      console.log(`Built ${archive}`);
    }

    if (buildInstaller) {
      const makensis = findMakensis();
      const installer = join(out, `${prefix}-${manifest.version}-${platform}-${arch}-setup.exe`);
      const nsiScript = join(here, 'installer', 'windows.nsi');
      const uninstallManifest = join(stage, 'uninstall-manifest.nsh');
      await writeNsisUninstallManifest(directory, uninstallManifest);
      await rm(installer, { force: true });
      execFileSync(makensis, [
        '/INPUTCHARSET', 'UTF8',
        '/WX',
        '/V2',
        `/DPRODUCT_NAME=${manifest.productName}`,
        `/DAPP_EXE=${appExe}`,
        `/DAPP_ID=${appBundleId}`,
        `/DDISPLAY_VERSION=${manifest.version}`,
        `/DVI_VERSION=${windowsVersion}`,
        `/DAPP_SOURCE_DIR=${directory}`,
        `/DUNINSTALL_MANIFEST=${uninstallManifest}`,
        `/DOUT_FILE=${installer}`,
        `/DICON_PATH=${join(root, 'images', 'icon.ico')}`,
        `/DLICENSE_PATH=${join(root, 'LICENSE')}`,
        `/DREGISTER_CLMEETING=${cloud ? '0' : '1'}`,
        nsiScript,
      ], { stdio: 'inherit', windowsHide: true });
      signWindowsFile(installer);
      console.log(`Built ${installer}`);
    }
  }
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
