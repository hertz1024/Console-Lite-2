import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');
const dist = resolve(here, '../dist');
const cloud = process.argv[2] === 'cloud';
const edition = cloud ? 'cloud-desktop' : 'desktop';
const out = join(dist, edition);
const [platform = process.platform, arch = process.arch] = process.argv.slice(cloud ? 3 : 2);
if (platform !== process.platform || !['win32', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
  throw new Error('Build on Windows or macOS using its native Electron runtime. Supported architectures: x64 and arm64.');
}
const source = resolve(here, '..', edition);
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const toolchain = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'));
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

  const [directory] = await packager({
    dir: stage, out, platform, arch, electronVersion: toolchain.devDependencies.electron,
    name: manifest.productName, appBundleId: cloud ? 'org.consolelite.cloud' : 'org.consolelite.desktop',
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
      osxSign: { identity: '-', identityValidation: false, continueOnError: false },
      ...(!cloud ? { extendInfo: { CFBundleDocumentTypes: [{
        CFBundleTypeName: 'Console Lite Meeting', CFBundleTypeExtensions: ['clmeeting'], CFBundleTypeRole: 'Editor',
      }] } } : {}),
    } : {}),
  });
  const archive = join(out, `${cloud ? 'Console-Lite-Cloud' : 'Console-Lite'}-${manifest.version}-${platform}-${arch}.zip`);
  if (platform === 'darwin') {
    const bundle = join(directory, `${manifest.productName}.app`);
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, archive]);
  } else {
    execFileSync('tar.exe', ['-a', '-cf', archive, '-C', out, basename(directory)], { windowsHide: true });
  }
  console.log(`Built ${archive}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
