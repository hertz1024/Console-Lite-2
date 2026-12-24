import { spawn } from 'node:child_process';

const children = new Set();

function stopBuild(exitCode) {
  if (process.exitCode) return;
  process.exitCode = exitCode;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

function run(args) {
  const child = spawn(process.execPath, args, {
    cwd: new URL('../', import.meta.url),
    stdio: 'inherit',
    windowsHide: true,
  });
  children.add(child);
  child.once('error', (error) => {
    console.error(`Failed to run ${args[0]}`, error);
    stopBuild(1);
  });
  child.once('close', (code) => {
    children.delete(child);
    if (code !== 0) stopBuild(code ?? 1);
  });
}

process.on('SIGINT', () => stopBuild(130));
process.on('SIGTERM', () => stopBuild(143));

run(['node_modules/vite/bin/vite.js', 'build']);
run(['local/build.mjs']);
run(['scripts/build-server.mjs']);
