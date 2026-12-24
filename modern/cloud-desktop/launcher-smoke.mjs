import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';

const cloudExecutable = process.env.CONSOLE_LITE_CLOUD_EXECUTABLE;
assert.ok(cloudExecutable, 'Set CONSOLE_LITE_CLOUD_EXECUTABLE to a packaged Console Lite 2 Cloud binary.');

/**
 * 轮询读取主进程异步写入的 connection.json，避免磁盘 I/O 稍慢时撞上 ENOENT 或半写入截断。
 */
async function waitForSavedEndpoint(filePath, expectedEndpoint, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = new Error(`Timed out waiting for ${filePath}`);
  while (Date.now() < deadline) {
    try {
      const saved = JSON.parse(await readFile(filePath, 'utf8'));
      if (saved?.endpoint === expectedEndpoint) return saved;
      lastError = new Error(`Unexpected endpoint value: ${JSON.stringify(saved)}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw lastError;
}

/**
 * 启动极简本地健康检查与落地页桩服务，用于在无 PostgreSQL 环境下验证云端桌面端启动与连接链路。
 */
const server = createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: 'ok', realtime: 'ws' }));
    return;
  }
  if (req.url === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self' data:",
  });
  res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Console Lite 2</title></head><body><main><h1>云端服务已就绪</h1></main></body></html>');
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const userData = await mkdtemp(join(await realpath(tmpdir()), 'console-lite-cloud-launcher-'));
const errors = [];
let app;

try {
  app = await _electron.launch({
    executablePath: cloudExecutable,
    args: [`--user-data-dir=${userData}`],
    timeout: 40_000,
  });
  assert.equal(await app.evaluate(({ app: electronApp }) => electronApp.getName()), 'Console Lite 2 Cloud');
  assert.equal(
    await realpath(await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))),
    await realpath(userData),
  );

  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => errors.push(`pageerror:${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console:${message.text()}`);
  });

  await page.getByRole('heading', { name: '云端联机', exact: true }).waitFor();
  // 等待启动器完成初始配置拉取（防冷启动异步回填清空刚输入的地址）
  await page.waitForFunction(() => Boolean(window.cloudConnection));
  await page.evaluate(() => window.cloudConnection.current());

  const input = page.getByLabel('服务器地址或邀请链接');
  await input.fill(`${origin}/`);
  assert.equal(await input.inputValue(), `${origin}/`);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.waitForURL((url) => url.origin === origin);
  await page.getByRole('heading', { name: '云端服务已就绪', exact: true }).waitFor();
  // 导航至远端页面后，launcher 专属 IPC 桥必须不可见
  assert.equal(await page.evaluate(() => typeof window.cloudConnection), 'undefined');

  await waitForSavedEndpoint(join(userData, 'connection.json'), `${origin}/`);
  assert.deepEqual(errors, [], `Launcher smoke encountered errors: ${errors.join('; ')}`);
  console.log('Cloud desktop launcher smoke passed (binary launch, isolated userData, health probe, navigation, preload isolation & persistence).');
} finally {
  if (app) {
    const proc = app.process();
    let timer;
    await Promise.race([
      app.close().catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          try { proc?.kill('SIGKILL'); } catch {}
          resolve();
        }, 10_000);
      }),
    ]);
    clearTimeout(timer);
  }
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
