import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const fromLocal = (name) => new URL(name, import.meta.url);
const require = createRequire(import.meta.url);
const pdfRoot = new URL('./', pathToFileURL(require.resolve('pdfjs-dist/package.json')));
const readPdf = (file, encoding) => readFile(new URL(file, pdfRoot), encoding);
const desktop = process.argv.includes('--desktop');
const folder = fromLocal(desktop ? '../dist/desktop-renderer/' : '../dist/local/');
const legacyStyles = [
  '../../fonts/fonts.css', './base/input.css', './base/list.css', './base/frame.css',
];
const viewportCss = await readFile(fromLocal('../common/viewport.css'), 'utf8');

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
const pdfAssets = {};
const pdfLicenses = [];
for (const [kind, [directory, pattern]] of Object.entries(directories)) {
  const names = (await readdir(new URL(`${directory}/`, pdfRoot))).sort();
  pdfAssets[kind] = Object.fromEntries(await Promise.all(names.filter((name) => pattern.test(name)).map(async (name) => [
    name, (await readPdf(`${directory}/${name}`)).toString('base64'),
  ])));
  for (const name of names.filter((name) => name.startsWith('LICENSE') && !name.endsWith('QUICKJS'))) {
    pdfLicenses.push(`${directory}/${name}\n${await readPdf(`${directory}/${name}`, 'utf8')}`);
  }
}
const pack = {
  module: await readPdf('build/pdf.min.mjs', 'utf8'),
  // Chromium permits a classic blob worker from file:// but rejects a module worker there.
  worker: await inlineScript(new URL('build/pdf.worker.min.mjs', pdfRoot), 'ConsoleLitePdfWorker', {
    'import.meta.url': 'self.location.href',
  }),
  assets: pdfAssets,
};
const pdfRuntime = gzipSync(JSON.stringify(pack)).toString('base64');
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
const [
  template, styles, projectLicense, fontLicense, notoLicense, pdfLicense,
  pinyinLicense, markdownLicense, entitiesLicense, linkifyLicense, mdurlLicense, punycodeLicense, ucMicroLicense,
  ...legacy
] = await Promise.all([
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
const fontStyles = await Promise.all(fonts.map(async ({ file, family, weight, mime, format }) => {
  const data = await readFile(fromLocal(`../../fonts/${file}`));
  return `@font-face { font-family: "${family}"; font-weight: ${weight}; src: url(data:font/${mime};base64,${data.toString('base64')}) format("${format}"); }`;
}));
if (desktop) {
  await mkdir(new URL('fonts/', folder), { recursive: true });
  for (const [weight, name] of [[200, 'Thin'], [300, 'Light'], [400, 'Regular'], [700, 'Bold']]) {
    const file = `NotoSansCJKsc-${name}.otf`;
    await copyFile(fromLocal(`../../fonts/${file}`), new URL(`fonts/${file}`, folder));
    fontStyles.push(`@font-face { font-family: 'NotoSansCJK SC'; font-weight: ${weight}; src: url(./fonts/${file}) format('opentype'); }`);
  }
}
const script = (await inlineScript(fromLocal('app.js'), 'ConsoleLite')).replace(/<\/script/gi, '<\\/script');
const notices = [
  projectLicense,
  `Roboto and Material Icons by Google\n${fontLicense}`,
  ...(desktop ? [`Noto Sans CJK\n${notoLicense}`] : []),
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
const css = [...fontStyles, ...legacy.map((style) => style.replace(/^@import .*;\s*/gm, '').replace(/@font-face\s*\{[^}]*\}/g, '')), viewportCss, styles].join('\n');
const output = template
  .replace(/<!doctype html>/i, (doctype) => `${doctype}\n<!--\n${notices}\n-->`)
  .replace('font-src data: blob:', desktop ? 'font-src data: blob: file:' : 'font-src data: blob:')
  .replace('<!-- INLINE_STYLES -->', () => `<style>${css}</style>`)
  .replace('<!-- INLINE_PDF -->', () => `<script id="pdf-runtime" type="application/octet-stream">${pdfRuntime}</script>`)
  .replace('<!-- INLINE_APP -->', () => `<script>${script}</script>`);
const name = desktop ? 'index.html' : 'Console-Lite-Local.html';
await mkdir(folder, { recursive: true });
await writeFile(new URL(name, folder), output);
console.log(`Built ${fileURLToPath(new URL(name, folder))}`);
