import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { expectedReleaseFiles } from '../common/release-meta.mjs';
import { prepareReleaseAssets } from './prepare-release.mjs';
import { parseVerifyArgs } from './verify-version.mjs';

test('prepareReleaseAssets validates all 13 files, writes SHA256SUMS.txt, notes and manifest', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'console-lite-release-test-'));
  try {
    const version = '2.0.0-rc.1';
    for (const file of expectedReleaseFiles(version)) {
      await writeFile(join(workDir, file), `payload:${file}\n`, 'utf8');
    }
    const notesPath = join(workDir, '..', 'console-lite-test-notes.md');
    const manifestPath = join(workDir, '..', 'console-lite-test-manifest.txt');
    try {
      const summary = await prepareReleaseAssets({
        dir: workDir,
        version,
        outNotes: notesPath,
        outManifest: manifestPath,
      });
      assert.equal(summary.count, 13);
      assert.equal(summary.prerelease, true);
      assert.equal(summary.assetPaths.length, 14);

      const sums = await readFile(join(workDir, 'SHA256SUMS.txt'), 'utf8');
      const lines = sums.trim().split('\n');
      assert.equal(lines.length, 13);
      const expectedSorted = expectedReleaseFiles(version).sort();
      lines.forEach((line, index) => {
        assert.match(line, /^[0-9a-f]{64}  Console-Lite/);
        assert.ok(line.endsWith(`  ${expectedSorted[index]}`));
      });

      const manifestLines = (await readFile(manifestPath, 'utf8')).trim().split('\n');
      assert.equal(manifestLines.length, 14);
      assert.ok(manifestLines[manifestLines.length - 1].endsWith('SHA256SUMS.txt'));

      const notes = await readFile(notesPath, 'utf8');
      assert.match(notes, /# Console Lite v2\.0\.0-rc\.1/);
    } finally {
      await rm(notesPath, { force: true });
      await rm(manifestPath, { force: true });
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('prepareReleaseAssets rejects missing, empty and unexpected files', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'console-lite-release-missing-'));
  try {
    const version = '2.0.0-rc.1';
    const files = expectedReleaseFiles(version);
    for (const file of files.slice(0, -1)) {
      await writeFile(join(workDir, file), 'ok', 'utf8');
    }
    await assert.rejects(
      () => prepareReleaseAssets({ dir: workDir, version }),
      /Missing or empty release artifacts: Console-Lite-Local\.html/,
    );

    await writeFile(join(workDir, files[files.length - 1]), '', 'utf8');
    await assert.rejects(
      () => prepareReleaseAssets({ dir: workDir, version }),
      /Missing or empty release artifacts: Console-Lite-Local\.html/,
    );

    await writeFile(join(workDir, files[files.length - 1]), 'ok', 'utf8');
    await writeFile(join(workDir, 'release-notes.md'), 'stray', 'utf8');
    await assert.rejects(
      () => prepareReleaseAssets({ dir: workDir, version }),
      /Unexpected files in release directory: release-notes\.md/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('parseVerifyArgs validates flags and rejects empty or unknown options', () => {
  assert.deepEqual(parseVerifyArgs(['--tag=v2.0.0-rc.1', '--require-tag'], {}), { tag: 'v2.0.0-rc.1', requireTag: true });
  assert.deepEqual(parseVerifyArgs(['--tag', 'v2.0.0'], {}), { tag: 'v2.0.0', requireTag: false });
  assert.deepEqual(parseVerifyArgs(['--require-tag'], { RELEASE_TAG: 'v2.0.0-rc.1' }), { tag: 'v2.0.0-rc.1', requireTag: true });
  assert.throws(() => parseVerifyArgs(['--tag='], {}), /cannot be empty/);
  assert.throws(() => parseVerifyArgs(['--tag'], {}), /Missing value/);
  assert.throws(() => parseVerifyArgs(['--unknown'], {}), /Unknown argument/);
});

test('desktop/package.mjs rejects unknown flags and accepts --no-archive and CONSOLE_LITE_SKIP_ARCHIVE=1', () => {
  const packageScript = fileURLToPath(new URL('../desktop/package.mjs', import.meta.url));
  const baseEnv = { ...process.env };
  delete baseEnv.CONSOLE_LITE_SKIP_ARCHIVE;
  delete baseEnv.CONSOLE_LITE_BUILD_INSTALLER;

  const unknown = spawnSync(process.execPath, [packageScript, '--bogus', 'linux', 'x64'], {
    encoding: 'utf8',
    env: baseEnv,
    windowsHide: true,
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown packaging option: --bogus/);

  for (const [args, env] of [
    [['--no-archive', 'linux', 'x64'], baseEnv],
    [['--installer', '--no-archive', 'linux', 'x64'], baseEnv],
    [['linux', 'x64'], { ...baseEnv, CONSOLE_LITE_SKIP_ARCHIVE: '1' }],
  ]) {
    const result = spawnSync(process.execPath, [packageScript, ...args], {
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Build on Windows or macOS/);
  }
});

test('desktop/package.mjs copies all transitive runtime modules imported by desktop/main.mjs', async () => {
  const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const packageSource = await readFile(join(modernRoot, 'desktop/package.mjs'), 'utf8');
  const queue = [join(modernRoot, 'desktop/main.mjs')];
  const visited = new Set();
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;

  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const content = await readFile(file, 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const target = resolve(dirname(file), match[1]);
      if (!visited.has(target)) queue.push(target);
    }
  }

  for (const file of visited) {
    const rel = file.slice(modernRoot.length + 1).replaceAll('\\', '/');
    if (rel.startsWith('desktop/')) continue;
    const base = rel.split('/').pop();
    assert.ok(
      packageSource.includes(`'${base}'`),
      `desktop/package.mjs is missing runtime dependency ${rel} required by desktop/main.mjs`,
    );
  }
});

test('scripts/build-server.mjs copies all transitive runtime common modules imported by server entries', async () => {
  const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const buildSource = await readFile(join(modernRoot, 'scripts/build-server.mjs'), 'utf8');
  const queue = [
    join(modernRoot, 'server/index.ts'),
    join(modernRoot, 'server/migrate.ts'),
    join(modernRoot, 'server/cleanup.ts'),
    join(modernRoot, 'server/app.ts'),
  ];
  const visited = new Set();
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;
  const resolveImport = async (fromFile, specifier) => {
    const raw = resolve(dirname(fromFile), specifier);
    const candidates = raw.endsWith('.js') ? [raw, raw.slice(0, -3) + '.ts'] : [raw, `${raw}.ts`, `${raw}.js`];
    for (const candidate of candidates) {
      try {
        await readFile(candidate);
        return candidate;
      } catch {
        // 继续尝试下一个候选路径。
      }
    }
    throw new Error(`Cannot resolve import "${specifier}" from ${fromFile}`);
  };

  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const content = await readFile(file, 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const target = await resolveImport(file, match[1]);
      if (!visited.has(target)) queue.push(target);
    }
  }

  for (const file of visited) {
    const rel = file.slice(modernRoot.length + 1).replaceAll('\\', '/');
    if (rel.startsWith('server/')) continue;
    if (rel.startsWith('common/legacy-import/')) {
      assert.ok(
        buildSource.includes("'common/legacy-import/'"),
        'scripts/build-server.mjs must copy common/legacy-import/',
      );
      assert.doesNotMatch(
        rel,
        /\.test\.[cm]?js$|\.d\.ts$|cli\.mjs$|browser\.js$/i,
        `server entry must not import excluded legacy-import file ${rel}`,
      );
      continue;
    }
    if (rel.startsWith('common/')) {
      const base = rel.split('/').pop();
      assert.ok(
        buildSource.includes(`'${base}'`),
        `scripts/build-server.mjs is missing runtime dependency ${rel}`,
      );
    }
  }
});
