import { isValidSemver } from '../common/release-meta.mjs'

export const repo = 'hertz1024/Console-Lite-2'
export const platforms = [
  { suffix: 'win32-x64-setup.exe', label: 'Windows · x64' },
  { suffix: 'darwin-arm64.dmg', label: 'macOS · Apple 芯片' },
  { suffix: 'darwin-x64.dmg', label: 'macOS · Intel 芯片' },
]

function installers(files, tag, cloud) {
  if (typeof tag !== 'string' || !tag.startsWith('v') || tag.includes('-') || !isValidSemver(tag.slice(1))) {
    throw new Error('Expected a stable desktop release tag')
  }
  // The published v2.1.0 predates the added "-2" in the product filename.
  const prefixes = ['Console-Lite', 'Console-Lite-2'].map(base =>
    base + (cloud ? '-Cloud-' : '-') + tag.slice(1) + '-')
  return platforms.map(({ suffix }) => {
    const matches = files.filter(file => prefixes.some(prefix => file?.name === prefix + suffix))
    if (matches.length !== 1) throw new Error('Expected one installer for ' + prefixes[1] + suffix)
    const { name, size } = matches[0]
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid installer size for ' + name)
    return { name, size }
  })
}

export function manifestFromRelease({ tagName: tag, assets, isDraft, isPrerelease }) {
  if (isDraft || isPrerelease) throw new Error('Expected a published stable desktop release')
  const files = assets.filter(file => file.state === 'uploaded')
  return { repo, tag, local: installers(files, tag, false), cloud: installers(files, tag, true) }
}

export function validateManifest({ repo: source, tag, local, cloud }) {
  if (source !== repo) throw new Error('Unexpected installer repository')
  for (const files of [local, cloud]) {
    if (!Array.isArray(files) || files.length !== platforms.length) {
      throw new Error('Expected three installers per client')
    }
  }
  // Normalize the order before pairing each download with its platform label.
  return { repo, tag, local: installers(local, tag, false), cloud: installers(cloud, tag, true) }
}
