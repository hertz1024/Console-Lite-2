import { createRequire } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig, type Plugin } from 'vite';

const root = fileURLToPath(new URL('./web', import.meta.url));
const outDir = fileURLToPath(new URL('./dist/cloud', import.meta.url));
const require = createRequire(import.meta.url);
const pdfRootPath = resolve(fileURLToPath(new URL('./', pathToFileURL(require.resolve('pdfjs-dist/package.json')))));

const pdfAssetDirs = [
  ['cmaps', /\.bcmap$/],
  ['standard_fonts', /\.(ttf|pfb)$/],
  ['wasm', /^(jbig2|openjpeg|qcms_bg)\.wasm$/],
] as const;

const pdfMimeTypes: Record<string, string> = {
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.pfb': 'application/x-font-type1',
  '.wasm': 'application/wasm',
};

function pdfAssetsPlugin(): Plugin {
  return {
    name: 'console-lite-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        const requestPath = (req.url ?? '').split('?')[0];
        const parts = requestPath.replace(/^\/+/, '').split('/');
        if (parts.length !== 2) {
          next();
          return;
        }
        const [dir, name] = parts;
        const entry = pdfAssetDirs.find(([folder]) => folder === dir);
        if (!entry || !entry[1].test(name)) {
          next();
          return;
        }
        try {
          const content = await readFile(join(pdfRootPath, dir, name));
          res.statusCode = 200;
          res.setHeader('Content-Type', pdfMimeTypes[extname(name)] ?? 'application/octet-stream');
          res.setHeader('Cache-Control', 'no-store');
          if (req.method === 'HEAD') res.end();
          else res.end(content);
        } catch {
          next();
        }
      });
    },
  };
}

function noticesAndPdfBuildPlugin(): Plugin {
  return {
    name: 'console-lite-notices',
    apply: 'build',
    async generateBundle() {
      const markdownRequire = createRequire(require.resolve('markdown-it/package.json'));
      const pkgRoot = (specifier: string, resolver = require) => {
        try {
          return resolve(fileURLToPath(new URL('./', pathToFileURL(resolver.resolve(`${specifier}/package.json`)))));
        } catch {
          const baseDir = resolver === markdownRequire
            ? resolve(fileURLToPath(new URL('./', pathToFileURL(require.resolve('markdown-it/package.json')))), 'node_modules', specifier)
            : resolve(fileURLToPath(new URL(`./node_modules/${specifier}`, import.meta.url)));
          return baseDir;
        }
      };
      const [
        license, ofl, projectLicense, pdfLicense, vueLicense, pinyinLicense, markdownLicense,
        entitiesLicense, linkifyLicense, mdurlLicense, punycodeLicense, ucMicroLicense,
      ] = await Promise.all([
        readFile(new URL('../fonts/LICENSE_APACHE.txt', import.meta.url), 'utf8'),
        readFile(new URL('../fonts/LICENSE_OFL.txt', import.meta.url), 'utf8'),
        readFile(new URL('../LICENSE', import.meta.url), 'utf8'),
        readFile(join(pdfRootPath, 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('vue'), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('pinyin-pro'), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('markdown-it'), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('entities', markdownRequire), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('linkify-it', markdownRequire), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('mdurl', markdownRequire), 'LICENSE'), 'utf8'),
        readFile(join(pkgRoot('punycode.js', markdownRequire), 'LICENSE-MIT.txt'), 'utf8'),
        readFile(join(pkgRoot('uc.micro', markdownRequire), 'LICENSE.txt'), 'utf8'),
      ]);

      const extraPdfLicenses: string[] = [];
      for (const [dir, pattern] of pdfAssetDirs) {
        const dirPath = join(pdfRootPath, dir);
        const names = (await readdir(dirPath)).sort();
        await Promise.all(
          names.filter((name) => pattern.test(name)).map(async (name) => {
            this.emitFile({
              type: 'asset',
              fileName: `pdfjs/${dir}/${name}`,
              source: await readFile(join(dirPath, name)),
            });
          }),
        );
        for (const name of names.filter((entry) => entry.startsWith('LICENSE') && !entry.endsWith('QUICKJS'))) {
          extraPdfLicenses.push(`${dir}/${name}\n${await readFile(join(dirPath, name), 'utf8')}`);
        }
      }

      this.emitFile({
        type: 'asset',
        fileName: 'NOTICES.txt',
        source: [
          projectLicense,
          `Roboto and Material Icons by Google, under the Apache License 2.0.\n\n${license}`,
          `Noto Sans CJK under the SIL Open Font License 1.1.\n\n${ofl}`,
          `PDF.js (pdfjs-dist) by Mozilla, under the Apache License 2.0.\n\n${pdfLicense}`,
          `Vue.js under the MIT License.\n\n${vueLicense}`,
          `pinyin-pro under the MIT License.\n\n${pinyinLicense}`,
          `markdown-it under the MIT License.\n\n${markdownLicense}`,
          `entities under the BSD-2-Clause License.\n\n${entitiesLicense}`,
          `linkify-it under the MIT License.\n\n${linkifyLicense}`,
          `mdurl under the MIT License.\n\n${mdurlLicense}`,
          `punycode.js under the MIT License.\n\n${punycodeLicense}`,
          `uc.micro under the MIT License.\n\n${ucMicroLicense}`,
          ...extraPdfLicenses,
        ].join('\n\n'),
      });
    },
  };
}

function fontPreloadPlugin(): Plugin {
  const preloadTargets = [
    /^assets\/noto-sans-sc-interface-[^/]+\.woff2$/,
    /^assets\/material-[^/]+\.woff2$/,
  ];
  return {
    name: 'console-lite-font-preload',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return [];
        const hrefs: string[] = [];
        for (const fileName of Object.keys(bundle).sort()) {
          if (preloadTargets.some((pattern) => pattern.test(fileName))) {
            hrefs.push(`/${fileName}`);
          }
        }
        return hrefs.map((href) => ({
          tag: 'link',
          attrs: {
            rel: 'preload',
            as: 'font',
            type: 'font/woff2',
            href,
            crossorigin: '',
          },
          injectTo: 'head',
        }));
      },
    },
  };
}

export default defineConfig({
  root,
  plugins: [vue(), pdfAssetsPlugin(), noticesAndPdfBuildPlugin(), fontPreloadPlugin()],
  build: {
    outDir,
    emptyOutDir: true,
    // 禁止将小于 4 KiB 的字体（如子集化后的 material.woff2）内联为 data: URI，满足严格 CSP font-src 'self'。
    assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vue',
              test: /[\\/]node_modules[\\/](?:vue|@vue)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': { target: process.env.CONSOLE_API_URL ?? 'http://127.0.0.1:3000' },
    },
  },
});
