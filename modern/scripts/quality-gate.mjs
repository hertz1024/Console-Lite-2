import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(modernRoot, '..');

const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.toLowerCase() === 'npm_config_allow_scripts') delete cleanEnv[key];
}

let winGetIndexPromise = null;

function getWinGetIndex() {
  if (winGetIndexPromise) return winGetIndexPromise;
  winGetIndexPromise = (async () => {
    const index = new Map();
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return index;
    const pkgsRoot = join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    if (!existsSync(pkgsRoot)) return index;
    const stack = [pkgsRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else {
          const key = entry.name.toLowerCase();
          if (!index.has(key)) index.set(key, full);
        }
      }
    }
    return index;
  })();
  return winGetIndexPromise;
}

async function findWinGetBinary(exeName) {
  const index = await getWinGetIndex();
  return index.get(exeName.toLowerCase()) ?? null;
}

function resolveCli(name) {
  return new Promise((resolveDone) => {
    const child = spawn(name, ['--version'], { stdio: 'ignore', windowsHide: true });
    let settled = false;
    const fallback = async () => {
      if (settled) return;
      settled = true;
      resolveDone(await findWinGetBinary(process.platform === 'win32' ? `${name}.exe` : name));
    };
    child.on('error', fallback);
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolveDone(name);
      } else {
        void fallback();
      }
    });
  });
}

function nodeScriptStep(label, scriptRelPath, args = [], extra = {}) {
  return {
    kind: 'step',
    label,
    cmd: process.execPath,
    args: [join(modernRoot, scriptRelPath), ...args],
    cwd: modernRoot,
    ...extra,
  };
}

function runCommandBuffered(step) {
  return new Promise((resolveDone) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const finish = (code, error = null) => {
      if (settled) return;
      settled = true;
      resolveDone({
        kind: 'ran',
        slot: step,
        code: code ?? (error ? 1 : 0),
        error,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    };
    let child;
    try {
      child = spawn(step.cmd, step.args, {
        cwd: step.cwd,
        env: cleanEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(1, error);
      return;
    }
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (error) => finish(1, error));
    child.on('close', (code) => finish(code, null));
  });
}

const rawArgs = process.argv.slice(2);
const strict = rawArgs.includes('--strict');
const mode = rawArgs.find((arg) => !arg.startsWith('--')) ?? 'all';
const passed = [];
const skipped = [];
const slots = [];

if (mode === 'all' || mode === 'core') {
  const missingSubdeps = ['desktop', 'cloudflare'].filter((dir) => !existsSync(join(modernRoot, dir, 'node_modules')));
  let knipWarning = null;
  if (missingSubdeps.length > 0) {
    const msg = `knip prerequisite missing node_modules in: ${missingSubdeps.join(', ')} (CI installs with --ignore-scripts).`;
    if (strict) throw new Error(msg);
    knipWarning = `[WARN] ${msg}`;
  }

  slots.push(
    nodeScriptStep('Version consistency', 'scripts/verify-version.mjs'),
    nodeScriptStep('oxlint static analysis', 'node_modules/oxlint/bin/oxlint', ['.']),
    nodeScriptStep('knip unused files/dependencies check', 'node_modules/knip/bin/knip.js', [], { preWarn: knipWarning }),
    nodeScriptStep('Electron security audit', 'scripts/audit-electron.mjs'),
    nodeScriptStep('npm audit (prod blocking, toolchain warning)', 'scripts/audit.mjs'),
  );
}

if (mode === 'all' || mode === 'workflows') {
  slots.push({
    kind: 'cli',
    name: 'actionlint',
    requiredMode: 'workflows',
    label: 'actionlint workflow validation',
    args: ['-color'],
    cwd: repoRoot,
    skipMessage: '[SKIP] actionlint is not installed. Install rhysd.actionlint (WinGet) or actionlint (macOS/Linux).',
  });
}

if (mode === 'all' || mode === 'secrets') {
  slots.push({
    kind: 'cli',
    name: 'gitleaks',
    requiredMode: 'secrets',
    label: 'gitleaks secret scan (repo working tree)',
    args: ['detect', '--no-git', '--source', '.', '--config', '.gitleaks.toml', '--redact'],
    cwd: repoRoot,
    skipMessage: '[SKIP] gitleaks is not installed. Install Gitleaks.Gitleaks (WinGet) or gitleaks (macOS/Linux).',
  });
}

if (mode === 'all' || mode === 'semgrep') {
  slots.push({
    kind: 'cli',
    name: 'semgrep',
    requiredMode: 'semgrep',
    label: 'semgrep project security rules',
    args: ['scan', '--config', '.semgrep/console-lite.yml', '--error', '--disable-version-check', '--metrics=off', 'modern'],
    cwd: repoRoot,
    skipMessage: '[SKIP] semgrep is not installed locally (runs in CI via semgrep/semgrep container).',
  });
}

const results = await Promise.all(slots.map(async (slot) => {
  if (slot.kind === 'step') return runCommandBuffered(slot);
  const bin = await resolveCli(slot.name);
  if (!bin) return { kind: 'skipped', slot };
  return runCommandBuffered({ ...slot, cmd: bin });
}));

let failed = false;
for (const result of results) {
  const { slot } = result;
  if (result.kind === 'skipped') {
    console.warn(slot.skipMessage);
    skipped.push(slot.name);
    if (mode === slot.requiredMode || strict) failed = true;
    continue;
  }

  if (slot.preWarn) console.warn(slot.preWarn);
  console.log(`\n==> ${slot.label}`);
  if (result.stdout.length > 0) process.stdout.write(result.stdout);
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  else if (result.error) console.error(result.error.message);

  if (result.code === 0 && !result.error) {
    passed.push(slot.label);
  } else {
    failed = true;
  }
}

if (failed) process.exit(1);

console.log(`\nQuality gate summary: passed=${passed.length}, skipped=${skipped.length}${skipped.length > 0 ? ` (${skipped.join(', ')})` : ''}.`);
