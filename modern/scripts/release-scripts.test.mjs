import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expectedReleaseFiles } from '../common/release-meta.mjs';
import { prepareReleaseAssets } from './prepare-release.mjs';

test('prepareReleaseAssets validates all 13 files, writes SHA256SUMS.txt and release notes', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'console-lite-release-test-'));
  try {
    const version = '2.0.0-rc.1';
    for (const file of expectedReleaseFiles(version)) {
      await writeFile(join(workDir, file), `payload:${file}\n`, 'utf8');
    }
    const notesPath = join(workDir, 'release-notes.md');
    const summary = await prepareReleaseAssets({ dir: workDir, version, outNotes: notesPath });
    assert.equal(summary.count, 13);
    assert.equal(summary.prerelease, true);

    const sums = await readFile(join(workDir, 'SHA256SUMS.txt'), 'utf8');
    const lines = sums.trim().split('\n');
    assert.equal(lines.length, 13);
    for (const line of lines) {
      assert.match(line, /^[0-9a-f]{64}  Console-Lite/);
    }
    const notes = await readFile(notesPath, 'utf8');
    assert.match(notes, /# Console Lite v2\.0\.0-rc\.1/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('prepareReleaseAssets fails when any required artifact is missing or empty', async () => {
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
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
