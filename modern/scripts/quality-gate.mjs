import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(modernRoot, '..');

function resolveNpmCommand() {
  const execPath = process.env.npm_execpath;
  if (execPath && existsSync(execPath)) return { cmd: process.execPath, prefix: [execPath] };
  const bundled = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(bundled)) return { cmd: process.execPath, prefix: [bundled] };
  return { cmd: 'npm', prefix: [] };
}

const npmRunner = resolveNpmCommand();
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.toLowerCase() === 'npm_config_allow_scripts') delete cleanEnv[key];
}

function findWinGetBinary(exeName) {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
  const pkgsRoot = join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(pkgsRoot)) return null;
  const stack = [pkgsRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.toLowerCase() === exeName.toLowerCase()) return full;
    }
  }
  return null;
}

function resolveCli(name) {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore', windowsHide: true });
    return name;
  } catch {
    return findWinGetBinary(process.platform === 'win32' ? `${name}.exe` : name);
  }
}

const mode = process.argv[2] ?? 'all';

function runStep(label, cmd, args, cwd = modernRoot) {
  console.log(`\n==> ${label}`);
  execFileSync(cmd, args, { cwd, env: cleanEnv, stdio: 'inherit', windowsHide: true });
}

if (mode === 'all' || mode === 'core') {
  runStep('Version consistency', npmRunner.cmd, [...npmRunner.prefix, 'run', 'verify:version']);
  runStep('oxlint static analysis', npmRunner.cmd, [...npmRunner.prefix, 'run', 'lint']);
  runStep('knip unused files/dependencies check', npmRunner.cmd, [...npmRunner.prefix, 'run', 'lint:deadcode']);
  runStep('Electron security audit', npmRunner.cmd, [...npmRunner.prefix, 'run', 'audit:electron']);
  runStep('npm audit (prod blocking, toolchain warning)', npmRunner.cmd, [...npmRunner.prefix, 'run', 'audit:deps']);
}

if (mode === 'all' || mode === 'workflows') {
  const actionlint = resolveCli('actionlint');
  if (!actionlint) {
    console.warn('[SKIP] actionlint is not installed. Install rhysd.actionlint (WinGet) or actionlint (macOS/Linux).');
    if (mode === 'workflows') process.exit(1);
  } else {
    runStep('actionlint workflow validation', actionlint, ['-color'], repoRoot);
  }
}

if (mode === 'all' || mode === 'secrets') {
  const gitleaks = resolveCli('gitleaks');
  if (!gitleaks) {
    console.warn('[SKIP] gitleaks is not installed. Install Gitleaks.Gitleaks (WinGet) or gitleaks (macOS/Linux).');
    if (mode === 'secrets') process.exit(1);
  } else {
    runStep('gitleaks secret scan (repo working tree)', gitleaks, [
      'detect', '--no-git', '--source', '.', '--config', '.gitleaks.toml', '--redact',
    ], repoRoot);
  }
}

if (mode === 'semgrep') {
  const semgrep = resolveCli('semgrep');
  if (!semgrep) {
    console.error('semgrep is not installed. Install via pip/brew/docker, or run in CI container.');
    process.exit(1);
  }
  runStep('semgrep project security rules', semgrep, [
    'scan', '--config', '.semgrep/console-lite.yml', '--error', 'modern',
  ], repoRoot);
}

console.log('\nQuality gate completed.');
