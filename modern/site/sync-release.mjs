import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { manifestFromRelease, repo } from './release-manifest.mjs'

// Refresh only when publishing a new desktop release. Normal builds work offline.
const release = JSON.parse(execFileSync('gh', [
  'release', 'view', '--repo', repo, '--json', 'tagName,assets,isDraft,isPrerelease',
], { encoding: 'utf8' }))
const manifest = manifestFromRelease(release)
await writeFile(new URL('./release.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n')
console.log('Updated six verified GitHub release entries for', manifest.tag)
