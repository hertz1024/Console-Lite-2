import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { platforms, validateManifest } from './release-manifest.mjs'

const root = new URL('./', import.meta.url)
const release = validateManifest(JSON.parse(await readFile(new URL('./release.json', root), 'utf8')))
const repository = 'https://github.com/' + release.repo

function downloadLinks(files) {
  return files.map(({ name, size }, i) => {
    const href = repository + '/releases/download/' + release.tag + '/' + name
    return `<a href="${href}">
      <span>${platforms[i].label}</span>
      <small>${name.endsWith('.exe') ? 'EXE' : 'DMG'} · ${(size / 1e6).toFixed(1)} MB</small>
      <span class="material-icons" aria-hidden="true">file_download</span>
    </a>`
  }).join('\n')
}

export default defineConfig({
  root: fileURLToPath(root),
  build: {
    outDir: fileURLToPath(new URL('../dist/site/', root)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
  plugins: [{
    name: 'console-lite-site',
    transformIndexHtml(html) {
      return html.replaceAll('__REPOSITORY__', repository)
        .replaceAll('__RELEASE__', release.tag)
        .replace('__CLOUD_REQUIREMENTS__', release.tag === 'v2.1.0'
          ? '此版本需要由服务器提供会议界面，无法连接仅提供 API 的新版会议服务。'
          : '适合多台电脑协作。连接时需要服务器地址或会议邀请链接。')
        .replace('__LOCAL_INSTALLERS__', downloadLinks(release.local))
        .replace('__CLOUD_INSTALLERS__', downloadLinks(release.cloud))
    },
    async generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'assembly.clmeeting',
        source: await readFile(new URL('../../docs/examples/assembly.clmeeting', root)),
      })
      const [project, apache, ofl] = await Promise.all(['../../LICENSE', '../../fonts/LICENSE_APACHE.txt', '../../fonts/LICENSE_OFL.txt']
        .map(path => readFile(new URL(path, root), 'utf8')))
      this.emitFile({
        type: 'asset',
        fileName: 'NOTICES.txt',
        source: [project, 'Roboto and Material Icons by Google (subsets)', apache, 'Noto Sans CJK (subset)', ofl].join('\n\n'),
      })
    },
  }],
})
