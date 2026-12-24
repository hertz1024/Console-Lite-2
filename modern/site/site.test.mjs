import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }
import release from './release.json' with { type: 'json' }
import { manifestFromRelease, validateManifest } from './release-manifest.mjs'
import { expectedReleaseFiles } from '../common/release-meta.mjs'

test('site scripts forward flags to the inner npm command without contacting Cloudflare', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'console-lite-site-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const child = join(cwd, 'cloudflare')
  await mkdir(child)
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: {
    'build:site': 'node -v',
    'deploy:site': pkg.scripts['deploy:site'],
    'dev:site': pkg.scripts['dev:site'],
  }}))
  await writeFile(join(child, 'package.json'), JSON.stringify({ scripts: {
    'site:deploy': 'node echo.cjs deploy',
    'site:dev': 'node echo.cjs dev',
  }}))
  await writeFile(join(child, 'echo.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  for (const [task, ...args] of [['deploy', '--dry-run'], ['dev', '--port', '9011']]) {
    const output = execFileSync(process.execPath, [process.env.npm_execpath, 'run', task + ':site', '--', ...args],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), [task, ...args])
  }
})

test('installer labels follow the platform even when the manifest is reordered', () => {
  const reversed = { ...release, cloud: release.cloud.toReversed() }
  assert.deepEqual(validateManifest(reversed), release)
})

test('reject invalid versions, missing, duplicate, mismatched and empty installers', () => {
  const [windows, arm, intel] = release.local
  for (const invalid of [
    { repo: '' }, { tag: 'v2.1.0-rc.1' }, { tag: 'v02.1.0' },
    { local: [windows, arm] }, { local: [windows, arm, intel, intel] },
    { local: [windows, arm, arm] }, { cloud: release.local },
    { local: [{ ...windows, size: 0 }, arm, intel] },
  ]) assert.throws(() => validateManifest({ ...release, ...invalid }))
})

test('sync accepts a complete stable release and rejects pending uploads', () => {
  const assets = expectedReleaseFiles('2.2.0').map(name => ({ name, state: 'uploaded', size: 100 }))
  const source = { tagName: 'v2.2.0', assets }
  const manifest = manifestFromRelease(source)
  assert.equal(manifest.cloud[0].name, 'Console-Lite-2-Cloud-2.2.0-win32-x64-setup.exe')
  assert.deepEqual(validateManifest(manifest), manifest)
  assert.throws(() => manifestFromRelease({ ...source, isDraft: true }))
  assert.throws(() => manifestFromRelease({ ...source, isPrerelease: true }))
  assets[0].state = 'pending'
  assert.throws(() => manifestFromRelease(source))
})
