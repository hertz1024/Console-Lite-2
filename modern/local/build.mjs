import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const fromLocal = (name) => new URL(name, import.meta.url);
const require = createRequire(import.meta.url);
const pdfRoot = new URL('./', pathToFileURL(require.resolve('pdfjs-dist/package.json')));
const readPdf = (file, encoding) => readFile(new URL(file, pdfRoot), encoding);
const buildAll = process.argv.includes('--all');
const buildLocal = buildAll || !process.argv.includes('--desktop');
const buildDesktop = buildAll || process.argv.includes('--desktop');
const localFolder = fromLocal('../dist/local/');
const desktopFolder = fromLocal('../dist/desktop-renderer/');
const legacyStyles = [
  '../../fonts/fonts.css', './base/input.css', './base/list.css', './base/frame.css',
];
const viewportCssPromise = readFile(fromLocal('../common/viewport.css'), 'utf8');

async function inlineScript(entry, name, define = {}) {
  const builds = await build({
    configFile: false,
    root: fileURLToPath(fromLocal('.')),
    logLevel: 'warn',
    define,
    build: {
      target: 'es2022',
      write: false,
      lib: { entry: fileURLToPath(entry), formats: ['iife'], name },
    },
  });
  const bundle = Array.isArray(builds) ? builds[0] : builds;
  return bundle.output.find(({ type }) => type === 'chunk').code;
}

// Pack the parser, worker and rendering resources together. The operator loads them only upon opening a PDF.
const directories = {
  cMapUrl: ['cmaps', /\.bcmap$/],
  standardFontDataUrl: ['standard_fonts', /\.(ttf|pfb)$/],
  wasmUrl: ['wasm', /^(jbig2|openjpeg|qcms_bg)\.wasm$/],
};
const pdfDirEntriesPromise = Promise.all(Object.entries(directories).map(async ([kind, [directory, pattern]]) => {
  const names = (await readdir(new URL(`${directory}/`, pdfRoot))).sort();
  const [assetPairs, licenses] = await Promise.all([
    Promise.all(names.filter((name) => pattern.test(name)).map(async (name) => [
      name, (await readPdf(`${directory}/${name}`)).toString('base64'),
    ])),
    Promise.all(names.filter((name) => name.startsWith('LICENSE') && !name.endsWith('QUICKJS')).map(
      async (name) => `${directory}/${name}\n${await readPdf(`${directory}/${name}`, 'utf8')}`,
    )),
  ]);
  return { kind, assets: Object.fromEntries(assetPairs), licenses };
}));
const pdfModulePromise = readPdf('build/pdf.min.mjs', 'utf8');
// Chromium permits a classic blob worker from file:// but rejects a module worker there.
const pdfWorkerPromise = inlineScript(new URL('build/pdf.worker.min.mjs', pdfRoot), 'ConsoleLitePdfWorker', {
  'import.meta.url': 'self.location.href',
});
const appScriptPromise = inlineScript(fromLocal('app.js'), 'ConsoleLite');
const markdownPkgUrl = pathToFileURL(require.resolve('markdown-it/package.json'));
const markdownRequire = createRequire(markdownPkgUrl);
const pkgRoot = (specifier, resolver = require) => {
  try {
    return new URL('./', pathToFileURL(resolver.resolve(`${specifier}/package.json`)));
  } catch {
    return resolver === markdownRequire
      ? new URL(`./node_modules/${specifier}/`, markdownPkgUrl)
      : fromLocal(`../node_modules/${specifier}/`);
  }
};
const textAssetsPromise = Promise.all([
  ...['index.html', 'style.css', '../../LICENSE', '../../fonts/LICENSE_APACHE.txt', '../../fonts/LICENSE_OFL.txt']
    .map((name) => readFile(fromLocal(name), 'utf8')),
  readPdf('LICENSE', 'utf8'),
  readFile(new URL('LICENSE', pkgRoot('pinyin-pro')), 'utf8'),
  readFile(new URL('LICENSE', pkgRoot('markdown-it')), 'utf8'),
  readFile(new URL('LICENSE', pkgRoot('entities', markdownRequire)), 'utf8'),
  readFile(new URL('LICENSE', pkgRoot('linkify-it', markdownRequire)), 'utf8'),
  readFile(new URL('LICENSE', pkgRoot('mdurl', markdownRequire)), 'utf8'),
  readFile(new URL('LICENSE-MIT.txt', pkgRoot('punycode.js', markdownRequire)), 'utf8'),
  readFile(new URL('LICENSE.txt', pkgRoot('uc.micro', markdownRequire)), 'utf8'),
  ...legacyStyles.map((name) => readFile(fromLocal(name), 'utf8')),
]);
const fonts = [
  { file: 'Roboto-Thin.ttf', family: 'Roboto', weight: 100, mime: 'ttf', format: 'truetype' },
  { file: 'Roboto-Light.ttf', family: 'Roboto', weight: 300, mime: 'ttf', format: 'truetype' },
  { file: 'Roboto-Regular.ttf', family: 'Roboto', weight: 400, mime: 'ttf', format: 'truetype' },
  { file: 'Roboto-Bold.ttf', family: 'Roboto', weight: 700, mime: 'ttf', format: 'truetype' },
  { file: 'material.woff2', family: 'Material Icons', weight: 400, mime: 'woff2', format: 'woff2' },
];
const baseFontStylesPromise = Promise.all(fonts.map(async ({ file, family, weight, mime, format }) => {
  const data = await readFile(fromLocal(`../../fonts/${file}`));
  return `@font-face { font-family: "${family}"; font-weight: ${weight}; src: url(data:font/${mime};base64,${data.toString('base64')}) format("${format}"); }`;
}));
const desktopFontStylesPromise = buildDesktop
  ? mkdir(new URL('fonts/', desktopFolder), { recursive: true }).then(() => Promise.all(
    [[200, 'Thin'], [300, 'Light'], [400, 'Regular'], [700, 'Bold']].map(async ([weight, name]) => {
      const file = `NotoSansCJKsc-${name}.otf`;
      await copyFile(fromLocal(`../../fonts/${file}`), new URL(`fonts/${file}`, desktopFolder));
      return `@font-face { font-family: 'NotoSansCJK SC'; font-weight: ${weight}; src: url(./fonts/${file}) format('opentype'); }`;
    }),
  ))
  : Promise.resolve([]);
const [
  viewportCss,
  pdfDirEntries,
  pdfModule,
  pdfWorker,
  rawScript,
  textAssets,
  baseFontStyles,
  desktopFontStyles,
] = await Promise.all([
  viewportCssPromise,
  pdfDirEntriesPromise,
  pdfModulePromise,
  pdfWorkerPromise,
  appScriptPromise,
  textAssetsPromise,
  baseFontStylesPromise,
  desktopFontStylesPromise,
]);
const pdfAssets = Object.fromEntries(pdfDirEntries.map(({ kind, assets }) => [kind, assets]));
const pdfLicenses = pdfDirEntries.flatMap(({ licenses }) => licenses);
const pdfRuntime = gzipSync(JSON.stringify({ module: pdfModule, worker: pdfWorker, assets: pdfAssets })).toString('base64');
const [
  template, styles, projectLicense, fontLicense, notoLicense, pdfLicense,
  pinyinLicense, markdownLicense, entitiesLicense, linkifyLicense, mdurlLicense, punycodeLicense, ucMicroLicense,
  ...legacy
] = textAssets;
const script = rawScript.replace(/<\/script/gi, '<\\/script');
const legacyCss = legacy.map((style) => style.replace(/^@import .*;\s*/gm, '').replace(/@font-face\s*\{[^}]*\}/g, ''));

function renderHtml(isDesktop) {
  const fontStyles = isDesktop ? [...baseFontStyles, ...desktopFontStyles] : baseFontStyles;
  const notices = [
    projectLicense,
    `Roboto and Material Icons by Google\n${fontLicense}`,
    ...(isDesktop ? [`Noto Sans CJK\n${notoLicense}`] : []),
    `Mozilla PDF.js\n${pdfLicense}`,
    `pinyin-pro (MIT)\n${pinyinLicense}`,
    `markdown-it (MIT)\n${markdownLicense}`,
    `entities (BSD-2-Clause)\n${entitiesLicense}`,
    `linkify-it (MIT)\n${linkifyLicense}`,
    `mdurl (MIT)\n${mdurlLicense}`,
    `punycode.js (MIT)\n${punycodeLicense}`,
    `uc.micro (MIT)\n${ucMicroLicense}`,
    ...pdfLicenses,
  ].join('\n\n').replaceAll('-->', '--&gt;');
  const css = [...fontStyles, ...legacyCss, viewportCss, styles].join('\n');
  return template
    .replace(/<!doctype html>/i, (doctype) => `${doctype}\n<!--\n${notices}\n-->`)
    .replace('font-src data: blob:', isDesktop ? 'font-src data: blob: file:' : 'font-src data: blob:')
    .replace('<!-- INLINE_STYLES -->', () => `<style>${css}</style>`)
    .replace('<!-- INLINE_PDF -->', () => `<script id="pdf-runtime" type="application/octet-stream">${pdfRuntime}</script>`)
    .replace('<!-- INLINE_APP -->', () => `<script>${script}</script>`);
}

const targets = [];
if (buildLocal) targets.push([localFolder, 'Console-Lite-2-Local.html', false]);
if (buildDesktop) targets.push([desktopFolder, 'index.html', true]);
await Promise.all(targets.map(async ([folder, name, isDesktop]) => {
  await mkdir(folder, { recursive: true });
  const outPath = new URL(name, folder);
  await writeFile(outPath, renderHtml(isDesktop));
  console.log(`Built ${fileURLToPath(outPath)}`);
}));
