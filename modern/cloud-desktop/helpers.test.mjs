import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDesktopCloudCsp, isAllowedNavigation, isLauncherFrameUrl, isValidConnectionHash, MAX_RECORD_BYTES,
  normalizeDefaultOrigin, parseSavedConnection, resolveBundledAssetPath, validateRecordContents,
} from './helpers.mjs';

test('validateRecordContents accepts Uint8Array slices and preserves exact byteOffset/byteLength', () => {
  const backing = new Uint8Array([0xaa, 0x01, 0x02, 0x03, 0xbb]).buffer;
  const slice = new Uint8Array(backing, 1, 3);
  const result = validateRecordContents(slice);
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual([...result], [0x01, 0x02, 0x03]);
});

test('validateRecordContents accepts exact 64 MiB boundary', () => {
  const exact = new Uint8Array(MAX_RECORD_BYTES);
  exact[0] = 0x7b;
  exact[MAX_RECORD_BYTES - 1] = 0x7d;
  const result = validateRecordContents(exact);
  assert.equal(result.byteLength, MAX_RECORD_BYTES);
  assert.equal(result[0], 0x7b);
  assert.equal(result[MAX_RECORD_BYTES - 1], 0x7d);
});

test('validateRecordContents rejects DataView, other TypedArrays, empty and oversized buffers', () => {
  const backing = new Uint8Array([0x01, 0x02, 0x03, 0x04]).buffer;
  assert.throws(() => validateRecordContents(new DataView(backing, 1, 2)), /Invalid record file/);
  assert.throws(() => validateRecordContents(new Uint16Array([0x0102, 0x0304])), /Invalid record file/);
  assert.throws(() => validateRecordContents(new Int32Array([1, 2])), /Invalid record file/);
  assert.throws(() => validateRecordContents(backing), /Invalid record file/);
  assert.throws(() => validateRecordContents(new Uint8Array(0)), /Invalid record file/);
  assert.throws(() => validateRecordContents(new Uint8Array(MAX_RECORD_BYTES + 1)), /Invalid record file/);
  assert.throws(() => validateRecordContents('text'), /Invalid record file/);
  assert.throws(() => validateRecordContents(null), /Invalid record file/);
});

test('isAllowedNavigation limits windows to the bundled root and connection hashes', () => {
  const origin = 'https://console.example.org';
  assert.equal(isAllowedNavigation('https://console.example.org/', origin), true);
  assert.equal(isAllowedNavigation(`${origin}/#invite=${'A'.repeat(43)}`, origin), true);
  assert.equal(isAllowedNavigation(`${origin}/api/meetings/123`, origin), false);
  assert.equal(isAllowedNavigation(`${origin}/?invite=invalid`, origin), false);
  assert.equal(isAllowedNavigation(`${origin}/#unknown`, origin), false);
  assert.equal(isAllowedNavigation('https://evil.example.org/', origin), false);
  assert.equal(isAllowedNavigation('http://console.example.org/', origin), false);
  assert.equal(isAllowedNavigation('https://console.example.org:8443/', origin), false);
  assert.equal(isAllowedNavigation('not-a-valid-url', origin), false);
  assert.equal(isAllowedNavigation('javascript:alert(1)', origin), false);
  assert.equal(isAllowedNavigation('', origin), false);
  assert.equal(isAllowedNavigation(null, origin), false);
  assert.equal(isAllowedNavigation('https://console.example.org/', ''), false);
  assert.equal(isAllowedNavigation('https://console.example.org/', undefined), false);
});

test('isLauncherFrameUrl matches launcher file URL across Windows drive-letter casing and rejects query/hash/other paths/protocols', () => {
  const winLauncher = 'e:\\Console\\Console-Lite\\modern\\cloud-desktop\\launcher.html';
  assert.equal(isLauncherFrameUrl('file:///E:/Console/Console-Lite/modern/cloud-desktop/launcher.html', winLauncher, 'win32'), true);
  assert.equal(isLauncherFrameUrl('file:///e:/console/console-lite/modern/cloud-desktop/launcher.html', winLauncher, 'win32'), true);
  assert.equal(isLauncherFrameUrl('file:///E:/Console/Console-Lite/modern/cloud-desktop/launcher.html?foo=1', winLauncher, 'win32'), false);
  assert.equal(isLauncherFrameUrl('file:///E:/Console/Console-Lite/modern/cloud-desktop/launcher.html#hash', winLauncher, 'win32'), false);
  assert.equal(isLauncherFrameUrl('file:///E:/Console/Console-Lite/modern/cloud-desktop/other.html', winLauncher, 'win32'), false);
  assert.equal(isLauncherFrameUrl('https://console.example.org/launcher.html', winLauncher, 'win32'), false);
  assert.equal(isLauncherFrameUrl('not-a-url', winLauncher, 'win32'), false);

  const posixLauncher = '/Applications/Console Lite 2 Cloud.app/Contents/Resources/app.asar/cloud-desktop/launcher.html';
  assert.equal(
    isLauncherFrameUrl('file:///Applications/Console%20Lite%202%20Cloud.app/Contents/Resources/app.asar/cloud-desktop/launcher.html', posixLauncher, 'darwin'),
    true,
  );
  assert.equal(
    isLauncherFrameUrl('file:///Applications/console%20lite%202%20cloud.app/Contents/Resources/app.asar/cloud-desktop/launcher.html', posixLauncher, 'darwin'),
    false,
  );
});

test('normalizeDefaultOrigin accepts root HTTPS and loopback HTTP origins and rejects invalid endpoints', () => {
  assert.equal(normalizeDefaultOrigin(undefined), '');
  assert.equal(normalizeDefaultOrigin(''), '');
  assert.equal(normalizeDefaultOrigin('   '), '');
  assert.equal(normalizeDefaultOrigin('https://console.example.org'), 'https://console.example.org/');
  assert.equal(normalizeDefaultOrigin('  https://console.example.org/  '), 'https://console.example.org/');
  assert.equal(normalizeDefaultOrigin('https://console.example.org:8443'), 'https://console.example.org:8443/');
  assert.equal(normalizeDefaultOrigin('http://127.0.0.1:3000'), 'http://127.0.0.1:3000/');
  assert.equal(normalizeDefaultOrigin('http://localhost:8787/'), 'http://localhost:8787/');

  assert.throws(() => normalizeDefaultOrigin('http://console.example.org'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin('https://console.example.org/subpath'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin('https://console.example.org/?foo=1'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin('https://console.example.org/#invite=abc'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin('https://user:pass@console.example.org/'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin('not-a-url'), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
  assert.throws(() => normalizeDefaultOrigin(12345), /CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN/);
});

test('parseSavedConnection keeps only non-empty known string keys and drops blank or polluted properties', () => {
  assert.deepEqual(
    parseSavedConnection({
      endpoint: ' https://console.example.org/ ',
      controller: 'https://console.example.org/#meeting=123',
      projector: '   ',
      unknown: 'ignored',
    }),
    {
      endpoint: 'https://console.example.org/',
      controller: 'https://console.example.org/#meeting=123',
    },
  );
  assert.deepEqual(parseSavedConnection({ endpoint: '   ', controller: 123 }), {});
  assert.deepEqual(parseSavedConnection(null), {});
  assert.deepEqual(parseSavedConnection(['https://a.example']), {});
});

test('isValidConnectionHash accepts legacy tokens, scoped UUID.token invites and meeting hashes', () => {
  const secret = 'a'.repeat(43);
  const uuid = '12345678-1234-4123-8123-123456789abc';
  assert.equal(isValidConnectionHash(''), true);
  assert.equal(isValidConnectionHash(`#invite=${secret}`), true);
  assert.equal(isValidConnectionHash(`#invite=${uuid}.${secret}`), true);
  assert.equal(isValidConnectionHash(`#meeting=${uuid}`), true);
  assert.equal(isValidConnectionHash(`#invite=not-a-uuid.${secret}`), false);
  assert.equal(isValidConnectionHash('#invite=short'), false);
  assert.equal(isValidConnectionHash('#other=1'), false);
});

test('buildDesktopCloudCsp binds connect-src strictly to the active origin websocket scheme', () => {
  const httpsCsp = buildDesktopCloudCsp('https://consolelite.org');
  assert.match(httpsCsp, /font-src 'self'/);
  assert.match(httpsCsp, /connect-src 'self' wss:\/\/consolelite\.org/);
  const httpCsp = buildDesktopCloudCsp('http://127.0.0.1:3000');
  assert.match(httpCsp, /connect-src 'self' ws:\/\/127\.0\.0\.1:3000/);
});

test('resolveBundledAssetPath maps entry routes, allows whitelisted assets, and blocks traversal', () => {
  const root = '/app/dist/cloud';
  assert.deepEqual(resolveBundledAssetPath(root, '/', 'linux'), {
    filePath: '/app/dist/cloud/index.html',
    contentType: 'text/html; charset=utf-8',
    isHtml: true,
    immutable: false,
  });
  for (const path of ['/join', '/index', '/index.html', '/assets/other.html', '/unrelated.js']) {
    assert.equal(resolveBundledAssetPath(root, path, 'linux'), null);
  }
  assert.deepEqual(resolveBundledAssetPath(root, '/assets/app-123.js', 'linux'), {
    filePath: '/app/dist/cloud/assets/app-123.js',
    contentType: 'text/javascript; charset=utf-8',
    isHtml: false,
    immutable: true,
  });
  assert.equal(resolveBundledAssetPath(root, '/pdfjs/wasm/openjpeg.wasm', 'linux')?.contentType, 'application/wasm');
  assert.equal(resolveBundledAssetPath(root, '/../secret.html', 'linux'), null);
  assert.equal(resolveBundledAssetPath(root, '/%2e%2e/secret.html', 'linux'), null);
  assert.equal(resolveBundledAssetPath(root, '/assets/a\\b.js', 'linux'), null);
  assert.equal(resolveBundledAssetPath(root, '/assets/unknown.exe', 'linux'), null);
  assert.equal(resolveBundledAssetPath(root, '/%ZZ', 'linux'), null);
  assert.equal(resolveBundledAssetPath(root, '/assets//double.js', 'linux'), null);
});
