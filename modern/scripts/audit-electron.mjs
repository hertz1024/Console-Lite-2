import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 粗略剥离 JS/TS 单行与多行注释（保留字符串字面量与 URL），防止注释残留关键字造成安全审计假阴性。
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (match, literal) => (
    literal ? match : ''
  ));
}

const preloadForbidden = [
  ['raw ipcRenderer export', /exposeInMainWorld\([^)]*ipcRenderer\b/],
  ['child_process import', /require\(['"](?:node:)?child_process['"]\)/],
  ['fs or fs/promises import', /require\(['"](?:node:)?fs(?:\/promises)?['"]\)/],
  ['network module import', /require\(['"](?:node:)?(?:net|http|https|dgram|tls)['"]\)/],
  ['vm or worker_threads import', /require\(['"](?:node:)?(?:vm|worker_threads)['"]\)/],
];

const mainForbidden = [
  ['nodeIntegration: true', /nodeIntegration:\s*true/],
  ['contextIsolation: false', /contextIsolation:\s*false/],
  ['sandbox: false', /sandbox:\s*false/],
  ['webSecurity: false', /webSecurity:\s*false/],
  ['allowRunningInsecureContent: true', /allowRunningInsecureContent:\s*true/],
  ['enableRemoteModule: true', /enableRemoteModule:\s*true/],
  ['executeJavaScript', /executeJavaScript\s*\(/],
];

const checks = [
  {
    file: 'desktop/main.mjs',
    strip: true,
    requireAll: [
      ['sandbox: true', /sandbox:\s*true/],
      ['contextIsolation: true', /contextIsolation:\s*true/],
      ['nodeIntegration: false', /nodeIntegration:\s*false/],
      ['setWindowOpenHandler', /setWindowOpenHandler\s*\(/],
      ['will-navigate', /will-navigate/],
      ['will-redirect', /will-redirect/],
    ],
    forbid: mainForbidden,
  },
  {
    file: 'cloud-desktop/main.mjs',
    strip: true,
    requireAll: [
      ['sandbox: true', /sandbox:\s*true/],
      ['contextIsolation: true', /contextIsolation:\s*true/],
      ['nodeIntegration: false', /nodeIntegration:\s*false/],
      ['setWindowOpenHandler', /setWindowOpenHandler\s*\(/],
      ['will-navigate', /will-navigate/],
      ['will-redirect', /will-redirect/],
      ['persist:cloud-controller partition', /persist:cloud-controller/],
      ['persist:cloud-projector partition', /persist:cloud-projector/],
      ['isAllowedNavigation', /isAllowedNavigation/],
    ],
    forbid: mainForbidden,
  },
  {
    file: 'desktop/preload.cjs',
    strip: true,
    requireAll: [['contextBridge.exposeInMainWorld', /contextBridge\.exposeInMainWorld\s*\(/]],
    forbid: preloadForbidden,
  },
  {
    file: 'cloud-desktop/preload.cjs',
    strip: true,
    requireAll: [['contextBridge.exposeInMainWorld', /contextBridge\.exposeInMainWorld\s*\(/]],
    forbid: preloadForbidden,
  },
  {
    file: 'desktop/package.mjs',
    strip: true,
    requireAll: [
      ['RunAsNode disabled fuse', /FuseV1Options\.RunAsNode\]:\s*false/],
      ['EnableNodeOptionsEnvironmentVariable disabled fuse', /FuseV1Options\.EnableNodeOptionsEnvironmentVariable\]:\s*false/],
      ['OnlyLoadAppFromAsar enabled fuse', /FuseV1Options\.OnlyLoadAppFromAsar\]:\s*true/],
      ['assertFusesApplied verification', /assertFusesApplied\s*\(/],
      ['NSIS /WX warnings-as-errors', /['"]\/WX['"]/],
    ],
    forbid: [],
  },
  {
    file: 'cloud-desktop/launcher.html',
    strip: false,
    requireAll: [['Content-Security-Policy meta', /http-equiv="Content-Security-Policy"/]],
    forbid: [['unsafe-inline or unsafe-eval', /unsafe-(?:inline|eval)/i]],
  },
  {
    file: 'local/index.html',
    strip: false,
    requireAll: [],
    forbid: [['inline script event handler', /\bon(?:error|click|load)\s*=/i]],
  },
];

let count = 0;
for (const entry of checks) {
  const raw = await readFile(resolve(modernRoot, entry.file), 'utf8');
  const content = entry.strip ? stripComments(raw) : raw;
  for (const [label, regex] of entry.requireAll) {
    assert.match(content, regex, `[Electron Audit] ${entry.file} missing required hardening: ${label}`);
    count += 1;
  }
  for (const [label, regex] of entry.forbid) {
    assert.doesNotMatch(content, regex, `[Electron Audit] ${entry.file} contains forbidden insecure pattern: ${label}`);
    count += 1;
  }
}

console.log(`PASS Electron baseline security audit: ${count} assertions passed across ${checks.length} files.`);
