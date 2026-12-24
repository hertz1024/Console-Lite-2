import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertUnifiedVersions, expectedReleaseFiles, formatReleaseNotes,
  isPrereleaseVersion, isValidSemver, semverToWindowsVersion,
} from './release-meta.mjs';

test('isValidSemver & isPrereleaseVersion enforce strict SemVer 2.0.0 rules', () => {
  assert.equal(isValidSemver('2.0.0'), true);
  assert.equal(isValidSemver('2.0.0-rc.1'), true);
  assert.equal(isValidSemver('2.0.0-0'), true);
  assert.equal(isValidSemver('2.1.3-beta.12'), true);
  assert.equal(isValidSemver('2.0.0-01a'), true);
  assert.equal(isValidSemver('2.0.0-rc.01'), false);
  assert.equal(isValidSemver('2.0.0-01'), false);
  assert.equal(isValidSemver('v2.0.0'), false);
  assert.equal(isValidSemver('02.0.0'), false);
  assert.equal(isValidSemver('2.0'), false);
  assert.equal(isValidSemver('2.0.0+build.1'), false);
  assert.equal(isValidSemver(''), false);

  assert.equal(isPrereleaseVersion('2.0.0'), false);
  assert.equal(isPrereleaseVersion('2.0.0-rc.1'), true);
  assert.throws(() => isPrereleaseVersion('bad'), /Invalid semantic version/);
});

test('semverToWindowsVersion maps SemVer cleanly without prerelease inversion', () => {
  assert.equal(semverToWindowsVersion('2.0.0'), '2.0.0.0');
  assert.equal(semverToWindowsVersion('2.0.0-rc.1'), '2.0.0.0');
  assert.equal(semverToWindowsVersion('2.3.4-beta.12'), '2.3.4.0');
  assert.equal(semverToWindowsVersion('2.0.0-alpha'), '2.0.0.0');
  assert.throws(() => semverToWindowsVersion('70000.0.0'), /range/);
});

test('assertUnifiedVersions checks manifests, lockfiles, strict tag match and requireTag', () => {
  const ok = assertUnifiedVersions(
    {
      modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1',
      modernLock: '2.0.0-rc.1', modernLockRoot: '2.0.0-rc.1',
      desktopLock: '2.0.0-rc.1', desktopLockRoot: '2.0.0-rc.1',
    },
    'v2.0.0-rc.1',
    { requireTag: true },
  );
  assert.deepEqual(ok, { version: '2.0.0-rc.1', prerelease: true, windowsVersion: '2.0.0.0' });

  const noTag = assertUnifiedVersions({ modern: '2.0.0', desktop: '2.0.0', cloudDesktop: '2.0.0' });
  assert.deepEqual(noTag, { version: '2.0.0', prerelease: false, windowsVersion: '2.0.0.0' });

  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, '', { requireTag: true }),
    /Release tag is required/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, ' v2.0.0-rc.1 ', { requireTag: true }),
    /does not strictly match/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1' }, 'v2.0.0-rc.1\n'),
    /does not strictly match/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.2', cloudDesktop: '2.0.0-rc.1' }),
    /Version mismatch/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1', desktopLock: '0.3.2' }),
    /Version mismatch/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1', cloudflare: '2.0.0-rc.2' }),
    /Version mismatch/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1', cloudflare: null }),
    /invalid version/,
  );
  assert.throws(
    () => assertUnifiedVersions({ modern: '2.0.0-rc.1', desktop: '2.0.0-rc.1', cloudDesktop: '2.0.0-rc.1', cloudflareLock: null }),
    /invalid version/,
  );
});

test('expectedReleaseFiles returns all 13 cross-platform artifacts and formatReleaseNotes renders guidance', () => {
  const files = expectedReleaseFiles('2.0.0-rc.1');
  assert.equal(files.length, 13);
  assert.ok(files.includes('Console-Lite-2-2.0.0-rc.1-win32-x64-setup.exe'));
  assert.ok(files.includes('Console-Lite-2-Cloud-2.0.0-rc.1-darwin-arm64.dmg'));
  assert.ok(files.includes('Console-Lite-2-Local.html'));

  const rcNotes = formatReleaseNotes('2.0.0-rc.1');
  assert.match(rcNotes, /预发布候选版/);
  assert.match(rcNotes, /SmartScreen/);
  assert.match(rcNotes, /xattr -dr com\.apple\.quarantine/);
  assert.match(rcNotes, /shasum -a 256 --ignore-missing -c SHA256SUMS\.txt/);
  assert.match(rcNotes, /sha256sum --ignore-missing -c SHA256SUMS\.txt/);

  const gaNotes = formatReleaseNotes('2.0.0');
  assert.match(gaNotes, /正式发布版/);
});
