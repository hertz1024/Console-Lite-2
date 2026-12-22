import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';
import { normalizeDefaultOrigin } from '../cloud-desktop/helpers.mjs';
import { semverToWindowsVersion } from '../common/release-meta.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const dist = resolve(here, '../dist');

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs.filter((arg) => arg.startsWith('--')));
const positional = rawArgs.filter((arg) => !arg.startsWith('--'));
const cloud = positional[0] === 'cloud';
const edition = cloud ? 'cloud-desktop' : 'desktop';
const out = join(dist, edition);
const [platform = process.platform, arch = process.arch] = positional.slice(cloud ? 1 : 0);
const buildInstaller = flags.has('--installer') || process.env.CONSOLE_LITE_BUILD_INSTALLER === '1';

if (platform !== process.platform || !['win32', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
  throw new Error('Build on Windows or macOS using its native Electron runtime. Supported architectures: x64 and arm64.');
}

const source = resolve(here, '..', edition);
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const toolchain = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'));
const windowsVersion = semverToWindowsVersion(manifest.version);
const defaultOrigin = cloud ? normalizeDefaultOrigin(process.env.CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN) : '';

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
 * 预留 Windows 代码签名钩子：仅在显式配置证书环境变量时通过 signtool 对目标二进制执行 SHA-256 签名。
 * @param {string} targetFile
 */
function signWindowsFile(targetFile) {
  const pfx = process.env.WINDOWS_SIGN_PFX?.trim();
  const password = process.env.WINDOWS_SIGN_PASSWORD;
  if (!pfx) return;
  const signtool = process.env.WINDOWS_SIGN_TOOL?.trim() || 'signtool.exe';
  const timestamp = process.env.WINDOWS_SIGN_TIMESTAMP_URL?.trim() || 'http://timestamp.digicert.com';
  const args = ['sign', '/fd', 'SHA256', '/tr', timestamp, '/td', 'SHA256', '/f', pfx];
  if (password) args.push('/p', password);
  args.push(targetFile);
  execFileSync(signtool, args, { stdio: 'inherit', windowsHide: true });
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
 * 提交 macOS 产物公证并在公证通过后将票据装订到目标 .app 或 .dmg。
 * @param {string} submitArtifact
 * @param {string} stapleTarget
 * @param {string[]} authArgs
 */
function notarizeAndStapleMac(submitArtifact, stapleTarget, authArgs) {
  execFileSync('xcrun', ['notarytool', 'submit', submitArtifact, ...authArgs, '--wait'], { stdio: 'inherit' });
  execFileSync('xcrun', ['stapler', 'staple', stapleTarget], { stdio: 'inherit' });
}

const require = createRequire(import.meta.url);
const checksums = require('electron/checksums.json');
const temp = await realpath(tmpdir());
const stage = await mkdtemp(join(temp, 'console-lite-package-'));
if (dirname(await realpath(stage)) !== temp) throw new Error('Invalid packaging folder');

try {
  await mkdir(join(stage, edition));
  await mkdir(join(stage, 'images'));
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
    copyFile(join(root, 'images', 'icon_256x256.png'), join(stage, 'images', 'icon_256x256.png')),
    copyFile(join(root, 'LICENSE'), join(stage, 'LICENSE')),
  ]);
  if (cloud) {
    await mkdir(join(stage, 'common'));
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
      copyFile(join(here, '../common/markdown-bytes.js'), join(stage, 'common', 'markdown-bytes.js')),
      ...['index.js', 'leveldb.js', 'snappy.js', 'tar.js'].map((file) =>
        copyFile(join(here, '../common/legacy-import', file), join(stage, 'common', 'legacy-import', file))),
      cp(join(dist, 'desktop-renderer'), join(stage, 'dist', 'desktop-renderer'), { recursive: true }),
    ]);
  }

  const appleSignIdentity = process.env.APPLE_SIGN_IDENTITY?.trim() || '-';
  const realAppleSign = appleSignIdentity !== '-';
  const appleNotaryArgs = realAppleSign ? appleNotaryAuthArgs() : null;
  const appBundleId = cloud ? 'org.consolelite.cloud' : 'org.consolelite.desktop';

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
      const disableInspect = process.env.CONSOLE_LITE_DISABLE_INSPECT === '1';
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
        ? { identity: appleSignIdentity, optionsForFile: () => ({ hardenedRuntime: true }), continueOnError: false }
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
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
    if (appleNotaryArgs) {
      const notaryZip = join(stage, 'notary-app.zip');
      execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, notaryZip]);
      notarizeAndStapleMac(notaryZip, bundle, appleNotaryArgs);
    }
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, archive]);
    console.log(`Built ${archive}`);

    if (buildInstaller) {
      const dmg = join(out, `${prefix}-${manifest.version}-${platform}-${arch}.dmg`);
      const dmgStage = await mkdtemp(join(temp, 'console-lite-dmg-'));
      try {
        execFileSync('ditto', [bundle, join(dmgStage, `${manifest.productName}.app`)]);
        await symlink('/Applications', join(dmgStage, 'Applications'));
        await rm(dmg, { force: true });
        execFileSync('hdiutil', [
          'create', '-volname', manifest.productName, '-srcfolder', dmgStage, '-ov', '-format', 'UDZO', dmg,
        ], { stdio: 'inherit' });
      } finally {
        await rm(dmgStage, { recursive: true, force: true });
      }
      if (appleNotaryArgs) {
        notarizeAndStapleMac(dmg, dmg, appleNotaryArgs);
      }
      console.log(`Built ${dmg}`);
    }
  } else {
    const appExe = `${manifest.productName}.exe`;
    signWindowsFile(join(directory, appExe));
    await rm(archive, { force: true });
    execFileSync('tar.exe', ['-a', '-cf', archive, '-C', out, basename(directory)], { windowsHide: true });
    console.log(`Built ${archive}`);

    if (buildInstaller) {
      const makensis = findMakensis();
      const installer = join(out, `${prefix}-${manifest.version}-${platform}-${arch}-setup.exe`);
      const nsiScript = join(here, 'installer', 'windows.nsi');
      await rm(installer, { force: true });
      execFileSync(makensis, [
        '/INPUTCHARSET', 'UTF8',
        '/V2',
        `/DPRODUCT_NAME=${manifest.productName}`,
        `/DAPP_EXE=${appExe}`,
        `/DAPP_ID=${appBundleId}`,
        `/DDISPLAY_VERSION=${manifest.version}`,
        `/DVI_VERSION=${windowsVersion}`,
        `/DAPP_SOURCE_DIR=${directory}`,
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
  await rm(stage, { recursive: true, force: true });
}
