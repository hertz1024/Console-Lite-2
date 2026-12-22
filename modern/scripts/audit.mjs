import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modernRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function resolveNpmCommand() {
  const execPath = process.env.npm_execpath;
  if (execPath && existsSync(execPath)) return { cmd: process.execPath, prefix: [execPath] };
  const bundled = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(bundled)) return { cmd: process.execPath, prefix: [bundled] };
  return { cmd: 'npm', prefix: [] };
}

const npmRunner = resolveNpmCommand();

const targets = [
  { name: 'modern (prod)', cwd: modernRoot, args: ['audit', '--package-lock-only', '--omit=dev', '--audit-level=high', '--json'], blocking: true },
  { name: 'modern (all)', cwd: modernRoot, args: ['audit', '--package-lock-only', '--audit-level=high', '--json'], blocking: false },
  { name: 'desktop (all/toolchain)', cwd: resolve(modernRoot, 'desktop'), args: ['audit', '--package-lock-only', '--audit-level=high', '--json'], blocking: false },
  { name: 'cloudflare (all/toolchain)', cwd: resolve(modernRoot, 'cloudflare'), args: ['audit', '--package-lock-only', '--audit-level=high', '--json'], blocking: false },
];

let failed = false;

const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.toLowerCase() === 'npm_config_allow_scripts') delete cleanEnv[key];
}

/**
 * 调用 npm audit 并汇总各等级漏洞数量；生产运行时高危/严重漏洞阻断 CI，开发期工具链传递依赖仅告警。
 */
function runAudit(target) {
  return new Promise((resolveDone) => {
    execFile(
      npmRunner.cmd,
      [...npmRunner.prefix, ...target.args],
      {
        cwd: target.cwd,
        env: cleanEnv,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        resolveDone({ error, raw: String(stdout ?? '') });
      },
    );
  });
}

const results = await Promise.all(targets.map((target) => runAudit(target)));

for (let i = 0; i < targets.length; i += 1) {
  const target = targets[i];
  const { error, raw } = results[i];
  if (error && !raw.trim()) {
    console.error(`[FAIL] ${target.name}: npm audit failed without JSON output.`);
    if (target.blocking) failed = true;
    continue;
  }

  let report;
  try {
    report = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    console.error(`[FAIL] ${target.name}: unable to parse npm audit JSON.`);
    if (target.blocking) failed = true;
    continue;
  }

  if (report?.error) {
    console.error(`[FAIL] ${target.name}: npm audit returned error: ${report.error.summary ?? report.error.code}`);
    if (target.blocking) failed = true;
    continue;
  }

  const meta = report?.metadata?.vulnerabilities ?? {};
  const high = Number(meta.high ?? 0);
  const critical = Number(meta.critical ?? 0);
  const moderate = Number(meta.moderate ?? 0);
  const summary = `critical=${critical}, high=${high}, moderate=${moderate}`;
  const packages = Object.keys(report?.vulnerabilities ?? {}).slice(0, 8);

  if (high > 0 || critical > 0) {
    const level = target.blocking ? 'FAIL' : 'WARN';
    console.log(`[${level}] ${target.name}: ${summary} (${packages.join(', ')})`);
    if (target.blocking) failed = true;
  } else {
    console.log(`[PASS] ${target.name}: ${summary}`);
  }
}

if (failed) {
  console.error('Production dependency audit failed. Upgrade affected runtime dependencies before release.');
  process.exit(1);
}
console.log('Dependency audit completed (production runtime: 0 high/critical).');
