import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertUnifiedVersions, expectedReleaseFiles, formatReleaseNotes,
  isPrereleaseVersion, isValidSemver, semverToWindowsVersion,
} from './release-meta.mjs';

test('isValidSemver & isPrereleaseVersion validate release and pre-release versions', () => {
  assert.equal(isValidSemver('2.0.0'), true);
  assert.equal(isValidSemver('2.0.0-rc.1'), true);
  assert.equal(isValidSemver('2.1.3-beta.12'), true);
  assert.equal(isValidSemver('v2.0.0'), false);
  assert.equal(isValidSemver('02.0.0'), false);
  assert.equal(isValidSemver('2.0'), false);
  assert.equal(isValidSemver('2.0.0+build.1'), false);
  assert.equal(isValidSemver(''), false);

  assert.equal(isPrereleaseVersion('2.0.0'), false);
  assert.equal(isPrereleaseVersion('2.0.0-rc.1'), true);
  assert.throws(() => isPrereleaseVersion('bad'), /Invalid semantic version/);
});

test('semverToWindowsVersion converts SemVer into 4-part Windows VIProductVersion', () => {
  assert.equal(semverToWindowsVersion('2.0.0'), '2.0.0.0');
  assert.equal(semverToWindowsVersion('2.0.0-rc.1'), '2.0.0.1');
  assert.equal(semverToWindowsVersion('2.3.4-beta.12'), '2.3.4.12');
  assert.equal(semverToWindowsVersion('2.0.0-alpha'), '2.0.0.0');
  assert.throws(() => semverToWindowsVersion('70000.0.0'), /range/);
  assert.throws(() => semverToWindowsVersion('2.0.0-rc.70000'), /range/);
});

test('assertUnifiedVersions verifies all three manifests and optional git tag', () => {
  const ok = assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, 'v2.0.0-rc.1');
  assert.deepEqual(ok, { version: '2.0.0-rc.1', prerelease: true, windowsVersion: '2.0.0.1' });

  const noTag = assertUnifiedVersions({ modern: '2.0.0', desktop: '2.0.0', cloudDesktop: '2.0.0' });
  assert.deepEqual(noTag, { version: '2.0.0', prerelease: false, windowsVersion: '2.0.0.0' });

  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.2', cloudDesktop: '2.0.0-rc.1' }),
    /Version mismatch/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, 'v2.0.0'),
    /does not match/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, '2.0.0-rc.1'),
    /does not match/,
  );
});

test('expectedReleaseFiles returns all 13 cross-platform artifacts and formatReleaseNotes renders guidance', () => {
  const files = expectedReleaseFiles('2.0.0-rc.1');
  assert.equal(files.length, 13);
  assert.ok(files.includes('Console-Lite-2.0.0-rc.1-win32-x64-setup.exe'));
  assert.ok(files.includes('Console-Lite-Cloud-2.0.0-rc.1-darwin-arm64.dmg'));
  assert.ok(files.includes('Console-Lite-Local.html'));

  const rcNotes = formatReleaseNotes('2.0.0-rc.1');
  assert.match(rcNotes, /预发布候选版/);
  assert.match(rcNotes, /SmartScreen/);
  assert.match(rcNotes, /xattr -dr com\.apple\.quarantine/);
  assert.match(rcNotes, /SHA256SUMS\.txt/);

  const gaNotes = formatReleaseNotes('2.0.0');
  assert.match(gaNotes, /正式发布版/);
});
