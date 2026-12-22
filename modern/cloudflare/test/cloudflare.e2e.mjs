import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCloudApiContractTests } from '../../common/contract/cloud-api.contract.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const cfRoot = resolve(here, '..');
const modernRoot = resolve(cfRoot, '..');
const cfBin = resolve(cfRoot, 'node_modules/cf/bin/cf');

const enc = new TextEncoder();

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolvePort(address.port));
    });
    server.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // 等待 cf dev 启动监听
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Timed out waiting for cf dev server at ${baseUrl}`);
}

/**
 * 终止子进程及其派生的 Wrangler/workerd 进程树，避免 Windows 下遗留孤儿进程占用端口。
 */
async function stopProcessTree(child) {
  if (child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    await new Promise((done) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', () => done());
      killer.once('error', () => done());
    });
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((done) => child.once('exit', done)),
    new Promise((done) => setTimeout(done, 4000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

/**
 * 启动独立本地 `cf dev` 运行时（基于 cloudflare.config.ts，由 Wrangler bundler 在本地模拟 Workers/DO/R2）。
 */
async function startCfDev({ vars = {} } = {}) {
  const port = await freePort();
  const inspectorPort = await freePort();
  const args = [
    cfBin,
    'dev',
    '--mode', 'local',
    '--',
    '--ip', '127.0.0.1',
    '--port', String(port),
    '--inspector-port', String(inspectorPort),
    '--show-interactive-dev-session=false',
  ];
  for (const [key, value] of Object.entries(vars)) {
    args.push('--var', `${key}:${value}`);
  }
  const child = spawn(process.execPath, args, {
    cwd: cfRoot,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(baseUrl);
    return {
      baseUrl,
      port,
      health,
      getLogs: () => logs,
      async stop() {
        await stopProcessTree(child);
      },
    };
  } catch (error) {
    await stopProcessTree(child);
    throw new Error(`${error.message}\ncf dev logs:\n${logs}`, { cause: error });
  }
}

/**
 * 极简 RFC 6455 WebSocket 测试客户端（支持自定义 Cookie 与 Origin 头，用于验证 CSWSH 与 Hibernation 自动 ping/pong）。
 */
function connectRawWs({ port, path, cookie, origin }) {
  return new Promise((resolveWs, rejectWs) => {
    const key = randomBytes(16).toString('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    };
    if (cookie) headers.Cookie = cookie;
    if (origin !== undefined) headers.Origin = origin;

    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk.toString('utf8'); });
      res.on('end', () => resolveWs({ upgraded: false, status: res.statusCode, body }));
    });
    req.on('upgrade', (res, socket, head) => {
      const expected = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        rejectWs(new Error('Invalid Sec-WebSocket-Accept'));
        return;
      }
      let buffer = Buffer.from(head);
      const queue = [];
      const waiters = [];
      let closeInfo = null;
      const closeWaiters = [];

      const pushMessage = (text) => {
        if (waiters.length) waiters.shift()(text);
        else queue.push(text);
      };

      const markClosed = (code) => {
        if (closeInfo !== null) return;
        closeInfo = { code };
        while (closeWaiters.length) closeWaiters.shift()(closeInfo);
      };

      const parseFrames = () => {
        while (buffer.length >= 2) {
          const opcode = buffer[0] & 0x0f;
          const masked = (buffer[1] & 0x80) !== 0;
          let len = buffer[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buffer.length < 4) return;
            len = buffer.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buffer.length < 10) return;
            len = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buffer.length < offset + maskLen + len) return;
          let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
          if (masked) {
            const mask = buffer.subarray(offset, offset + 4);
            const unmasked = Buffer.alloc(len);
            for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i % 4];
            payload = unmasked;
          }
          buffer = buffer.subarray(offset + maskLen + len);
          if (opcode === 0x1) {
            pushMessage(payload.toString('utf8'));
          } else if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            markClosed(code);
            socket.end();
          } else if (opcode === 0x9) {
            sendFrame(0xA, payload);
          }
        }
      };

      const sendFrame = (opcode, dataBuf) => {
        const mask = randomBytes(4);
        const len = dataBuf.length;
        const header = len < 126
          ? Buffer.from([0x80 | opcode, 0x80 | len])
          : Buffer.from([0x80 | opcode, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);
        const maskedPayload = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) maskedPayload[i] = dataBuf[i] ^ mask[i % 4];
        socket.write(Buffer.concat([header, mask, maskedPayload]));
      };

      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        parseFrames();
      });
      socket.on('error', () => markClosed(1006));
      socket.on('close', () => markClosed(1006));
      parseFrames();

      resolveWs({
        upgraded: true,
        sendText(text) {
          sendFrame(0x1, Buffer.from(text, 'utf8'));
        },
        nextMessage(timeoutMs = 6000) {
          if (queue.length) return Promise.resolve(queue.shift());
          return new Promise((resolveMsg, rejectMsg) => {
            const timer = setTimeout(() => rejectMsg(new Error('Timed out waiting for WebSocket message')), timeoutMs);
            waiters.push((msg) => { clearTimeout(timer); resolveMsg(msg); });
          });
        },
        waitClose(timeoutMs = 6000) {
          if (closeInfo !== null) return Promise.resolve(closeInfo);
          return new Promise((resolveClose, rejectClose) => {
            const timer = setTimeout(() => rejectClose(new Error('Timed out waiting for WebSocket close')), timeoutMs);
            closeWaiters.push((info) => { clearTimeout(timer); resolveClose(info); });
          });
        },
        close() {
          try {
            sendFrame(0x8, Buffer.alloc(0));
            socket.end();
          } catch {}
        },
      });
    });
    req.on('error', rejectWs);
    req.end();
  });
}

function extractGrantCookie(res) {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(/console_grant=([A-Za-z0-9_-]{43})/);
  assert.ok(match, `Expected Set-Cookie console_grant, got: ${header}`);
  return `console_grant=${match[1]}`;
}

/**
 * 构造一份最小有效旧版 Console Lite LevelDB TAR 归档（含席位、计时、发言名单、表决与 Markdown 附件）。
 */
function buildSampleLegacyTar() {
  const encodeVarint32 = (value) => {
    const out = [];
    let v = value >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    return out;
  };
  const uint32LE = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const uint64LE = (v) => {
    const b = BigInt(v);
    return [...uint32LE(Number(b & 0xffffffffn)), ...uint32LE(Number((b >> 32n) & 0xffffffffn))];
  };
  const buildLogFile = (records) => {
    const out = [];
    for (const rec of records) {
      out.push(0, 0, 0, 0, rec.length & 0xff, (rec.length >>> 8) & 0xff, 1, ...rec);
    }
    return new Uint8Array(out);
  };
  const buildWriteBatch = (seq, entries) => {
    const body = [...uint64LE(seq), ...uint32LE(entries.length)];
    for (const [key, value] of entries) {
      const k = enc.encode(key);
      const v = enc.encode(JSON.stringify(value));
      body.push(1, ...encodeVarint32(k.length), ...k, ...encodeVarint32(v.length), ...v);
    }
    return new Uint8Array(body);
  };
  const buildTar = (entries) => {
    const chunks = [];
    for (const { name, data } of entries) {
      const header = new Uint8Array(512);
      header.set(enc.encode(name).subarray(0, 100), 0);
      header.set(enc.encode('0000644\0'), 100);
      header.set(enc.encode('0000000\0'), 108);
      header.set(enc.encode('0000000\0'), 116);
      header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
      header.set(enc.encode('00000000000\0'), 136);
      header.set(enc.encode('        '), 148);
      header[156] = '0'.charCodeAt(0);
      header.set(enc.encode('ustar\0'), 257);
      header.set(enc.encode('00'), 263);
      let sum = 0;
      for (let i = 0; i < 512; ++i) sum += header[i];
      header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
      chunks.push(header, data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) chunks.push(new Uint8Array(pad));
    }
    chunks.push(new Uint8Array(1024));
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.length; }
    return out;
  };

  const mainLog = buildLogFile([buildWriteBatch(1, [['list', [{ id: 'conf1', name: '旧版安全理事会' }]]])]);
  const confLog = buildLogFile([buildWriteBatch(1, [
    ['seats', [{ name: '中国', present: true }, { name: '法国', present: true }, { name: '英国', present: false }]],
    ['timers', [{ id: 't1', name: '主发言计时', type: 'standalone' }]],
    ['timer:t1', 120],
    ['timer:t1:left', 90],
    ['lists', [{ id: 'l1', name: '主发言名单' }]],
    ['list:l1:seats', [{ name: '中国' }, { name: '法国' }]],
    ['list:l1:ptr', 0],
    ['votes', [{ id: 'v1', name: '程序性动议', target: 0, rounds: 3 }]],
    ['vote:v1:status', { iteration: 1, running: false }],
    ['vote:v1:matrix', [{ name: '中国', vote: 1 }, { name: '法国', vote: -2 }]],
    ['files', [{ id: 'f1', name: '决议草案.md', type: 'text/markdown' }]],
  ])]);

  return buildTar([
    { name: 'storage/main.db/000003.log', data: mainLog },
    { name: 'storage/conf1.db/000003.log', data: confLog },
    { name: 'storage/conf1.files/f1', data: enc.encode('# 决议草案 1.0\n\n呼吁各方保持克制。') },
  ]);
}

async function runApiAndWsSuite(server) {
  const { baseUrl, port, health } = server;
  assert.equal(health.status, 'ok');
  assert.equal(health.realtime, 'ws');
  assert.equal(health.legacyImport, 'client');

  // 静态入口与 _headers 安全头校验（html_handling: none 下 /、/index、/index.html 均须经 Worker 返回 200 + CSP）
  let homeHtml = '';
  for (const entryPath of ['/', '/index', '/index.html']) {
    const htmlRes = await fetch(`${baseUrl}${entryPath}`, { redirect: 'manual' });
    assert.equal(htmlRes.status, 200, `${entryPath} must return 200 without redirect`);
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'none'"), `${entryPath} missing CSP`);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    if (entryPath === '/') homeHtml = await htmlRes.text();
  }
  const assetMatch = homeHtml.match(/(?:src|href)="(\/assets\/[^"]+)"/);
  assert.ok(assetMatch, 'Built cloud index.html should reference a /assets/ bundle');
  const assetRes = await fetch(`${baseUrl}${assetMatch[1]}`);
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(assetRes.headers.get('x-frame-options'), 'DENY');
  assert.deepEqual(health.retention, { inactiveDays: 30, archivedDays: 14 });

  // 1. 创建会议
  const createRes = await fetch(`${baseUrl}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ title: 'Cloudflare 边缘安理会' }),
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get('x-console-realtime'), 'ws');
  const ownerCookie = extractGrantCookie(createRes);
  const created = await createRes.json();
  const { meetingId, recoveryKey } = created;
  assert.ok(meetingId && recoveryKey.length === 43);

  // 2. 防 CSWSH 与路径编码/查询参数边界：缺失 Origin、跨站 Origin、畸形编码、重复查询参数、非法 Content-Type
  const wsPath = `/api/meetings/${meetingId}/ws`;
  const noOriginWs = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: undefined });
  assert.equal(noOriginWs.upgraded, false);
  assert.equal(noOriginWs.status, 403);

  const evilOriginWs = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: 'https://evil.example' });
  assert.equal(evilOriginWs.upgraded, false);
  assert.equal(evilOriginWs.status, 403);

  // 跨站访问未带 Cookie 的 /ws 仍先返回 403，不泄露 Cookie 存在性 Oracle
  const noCookieEvilWs = await connectRawWs({ port, path: wsPath, cookie: undefined, origin: 'https://evil.example' });
  assert.equal(noCookieEvilWs.upgraded, false);
  assert.equal(noCookieEvilWs.status, 403);

  // 畸形 URL 编码应返回 400 而非 500
  assert.equal((await fetch(`${baseUrl}/api/meetings/%ZZ`, { headers: { Cookie: ownerCookie } })).status, 400);
  // 重复查询参数返回 400
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files?name=a.md&name=b.md`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown', Origin: baseUrl, Cookie: ownerCookie },
    body: '# dup',
  })).status, 400);
  // 非 JSON Content-Type 提交 JSON 接口返回 415
  assert.equal((await fetch(`${baseUrl}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: baseUrl },
    body: JSON.stringify({ title: 'plain-text-csrf' }),
  })).status, 415);
  // 静态路径拒绝非 GET/HEAD
  assert.equal((await fetch(`${baseUrl}/`, { method: 'POST', headers: { Origin: baseUrl } })).status, 405);

  // 3. 合法主席 WebSocket + 边缘自动 ping -> pong + 拒绝多余消息 + 单设备连接上限 429
  const ownerWs = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: baseUrl });
  assert.equal(ownerWs.upgraded, true);
  const initialOwnerMsg = JSON.parse(await ownerWs.nextMessage());
  assert.equal(initialOwnerMsg.type, 'snapshot');
  assert.equal(initialOwnerMsg.snapshot.role, 'owner');
  ownerWs.sendText('ping');
  assert.equal(await ownerWs.nextMessage(), 'pong');

  const spamWs = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: baseUrl });
  assert.equal(spamWs.upgraded, true);
  await spamWs.nextMessage();
  spamWs.sendText('unexpected-frame');
  assert.equal((await spamWs.waitClose()).code, 1008);

  const extraSockets = [];
  for (let i = 0; i < 7; i += 1) {
    const extra = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: baseUrl });
    assert.equal(extra.upgraded, true);
    extraSockets.push(extra);
  }
  const overLimitWs = await connectRawWs({ port, path: wsPath, cookie: ownerCookie, origin: baseUrl });
  assert.equal(overLimitWs.upgraded, false);
  assert.equal(overLimitWs.status, 429);
  for (const extra of extraSockets) extra.close();
  await new Promise((done) => setTimeout(done, 150));

  const sendCmd = async (cookie, expectedRevision, command, expectedBallotVersion, commandId = randomUUID()) => {
    const res = await fetch(`${baseUrl}/api/meetings/${meetingId}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookie },
      body: JSON.stringify({
        commandId,
        expectedRevision,
        ...(expectedBallotVersion !== undefined ? { expectedBallotVersion } : {}),
        command,
      }),
    });
    const payload = await res.json();
    return { status: res.status, payload };
  };

  // 4. 点名（含 110+ 字符超长中文引号席位名回归验证 P1-6）、命令幂等重放与 COMMAND_ID_REUSED 409
  let rev = created.snapshot.revision;
  const longSeatName = `超长代表团"${'联'.repeat(100)}"席位`;
  const seatCmdId = randomUUID();
  let r = await sendCmd(ownerCookie, rev, { type: 'seats.replace', names: ['中国', '法国', longSeatName], rosterRevision: 0 }, undefined, seatCmdId);
  assert.equal(r.status, 200);
  // 幂等重放同 commandId 返回 200
  const replay = await sendCmd(ownerCookie, rev, { type: 'seats.replace', names: ['中国', '法国', longSeatName], rosterRevision: 0 }, undefined, seatCmdId);
  assert.equal(replay.status, 200);
  // 不同载荷复用同 commandId 返回 409 COMMAND_ID_REUSED
  const reused = await sendCmd(ownerCookie, rev, { type: 'timer.start' }, undefined, seatCmdId);
  assert.equal(reused.status, 409);
  assert.equal(reused.payload.error.code, 'COMMAND_ID_REUSED');

  rev = r.payload.snapshot.revision;
  const chinaId = r.payload.snapshot.seats.find((s) => s.name === '中国').id;
  const franceId = r.payload.snapshot.seats.find((s) => s.name === '法国').id;
  const longSeatId = r.payload.snapshot.seats.find((s) => s.name === longSeatName).id;

  r = await sendCmd(ownerCookie, rev, { type: 'seats.set', seatId: chinaId, status: 'present' });
  rev = r.payload.snapshot.revision;
  r = await sendCmd(ownerCookie, rev, { type: 'seats.set', seatId: franceId, status: 'present' });
  rev = r.payload.snapshot.revision;
  r = await sendCmd(ownerCookie, rev, { type: 'seats.set', seatId: longSeatId, status: 'present' });
  rev = r.payload.snapshot.revision;

  const projInviteRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: ownerCookie },
    body: JSON.stringify({ role: 'projector' }),
  });
  assert.equal(projInviteRes.status, 201);
  const projInvite = await projInviteRes.json();
  assert.ok(projInvite.token.startsWith(`${meetingId}.`), 'Scoped invite token must carry meetingId prefix');

  const voterInviteRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: ownerCookie },
    body: JSON.stringify({ role: 'voter', seatId: chinaId }),
  });
  assert.equal(voterInviteRes.status, 201);
  const voterInvite = await voterInviteRes.json();

  const longVoterInviteRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: ownerCookie },
    body: JSON.stringify({ role: 'voter', seatId: longSeatId }),
  });
  const longVoterInvite = await longVoterInviteRes.json();

  // 测试大写 UUID 前缀规范化与 5 分钟 attempt 重试窗
  const upperProjToken = `${meetingId.toUpperCase()}.${projInvite.token.slice(meetingId.length + 1)}`;
  const projAttempt = 'A'.repeat(43);
  const projRedeem = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: upperProjToken, attempt: projAttempt }),
  });
  assert.equal(projRedeem.status, 200);
  const projCookie = extractGrantCookie(projRedeem);
  const projRetry = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: projInvite.token, attempt: projAttempt }),
  });
  assert.equal(projRetry.status, 200);
  assert.equal(extractGrantCookie(projRetry), projCookie);

  const voterRedeem = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: voterInvite.token }),
  });
  assert.equal(voterRedeem.status, 200);
  const voterCookie = extractGrantCookie(voterRedeem);

  const longVoterRedeem = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: longVoterInvite.token }),
  });
  assert.equal(longVoterRedeem.status, 200);
  const longVoterCookie = extractGrantCookie(longVoterRedeem);

  const projWs = await connectRawWs({ port, path: wsPath, cookie: projCookie, origin: baseUrl });
  const voterWs = await connectRawWs({ port, path: wsPath, cookie: voterCookie, origin: baseUrl });
  const longVoterWs = await connectRawWs({ port, path: wsPath, cookie: longVoterCookie, origin: baseUrl });
  assert.equal(JSON.parse(await projWs.nextMessage()).snapshot.role, 'projector');
  assert.equal(JSON.parse(await voterWs.nextMessage()).snapshot.role, 'voter');
  assert.equal(JSON.parse(await longVoterWs.nextMessage()).snapshot.seat, longSeatName);

  // 席位改名同步到在线 voter 终端
  r = await sendCmd(ownerCookie, rev, { type: 'seats.rename', seatId: chinaId, name: '中华人民共和国' });
  assert.equal(r.status, 200);
  rev = r.payload.snapshot.revision;
  assert.equal(JSON.parse(await voterWs.nextMessage()).snapshot.seat, '中华人民共和国');

  // 5. 电子记名表决 + WebSocket 实时广播（含超长席位 43 字节摘要 attachment）+ 封票拒写
  r = await sendCmd(ownerCookie, rev, {
    type: 'votes.create', title: '决议草案表决', roundLimit: 3, target: 0, method: 'electronic', majority: 'simple',
  });
  rev = r.payload.snapshot.revision;
  const voteId = r.payload.snapshot.votes[0].id;
  r = await sendCmd(ownerCookie, rev, { type: 'votes.start', voteId });
  rev = r.payload.snapshot.revision;
  const voterBallotPush = JSON.parse(await voterWs.nextMessage());
  assert.equal(voterBallotPush.snapshot.activeBallot.voteId, voteId);
  assert.equal(JSON.parse(await longVoterWs.nextMessage()).snapshot.activeBallot.voteId, voteId);

  r = await sendCmd(ownerCookie, rev, { type: 'projection.publish-vote', voteId, round: 1 });
  rev = r.payload.snapshot.revision;
  const projVotePush = JSON.parse(await projWs.nextMessage());
  assert.equal(projVotePush.snapshot.publishedVote.voteId, voteId);

  const castRes = await sendCmd(voterCookie, rev, { type: 'votes.cast', voteId, round: 1, ballot: 'yes' }, 0);
  assert.equal(castRes.status, 200);
  const projAfterCast = JSON.parse(await projWs.nextMessage());
  assert.equal(projAfterCast.snapshot.publishedVote.tally.yes, 1);

  r = await sendCmd(ownerCookie, rev, { type: 'votes.close', voteId, round: 1 });
  assert.equal(r.status, 200);
  rev = r.payload.snapshot.revision;
  const castAfterClose = await sendCmd(voterCookie, rev, { type: 'votes.cast', voteId, round: 1, ballot: 'no' }, 1);
  assert.equal(castAfterClose.status, 409);

  // seats.replace 移除超长席位时立即踢掉其在线 voter WebSocket
  r = await sendCmd(ownerCookie, rev, {
    type: 'seats.replace',
    names: ['中华人民共和国', '法国'],
    rosterRevision: r.payload.snapshot.rosterRevision,
  });
  assert.equal(r.status, 200);
  rev = r.payload.snapshot.revision;
  let longVoterRevoked = false;
  for (let i = 0; i < 6; i += 1) {
    const msg = JSON.parse(await longVoterWs.nextMessage());
    if (msg.type === 'revoked') { longVoterRevoked = true; break; }
  }
  assert.equal(longVoterRevoked, true);
  assert.equal((await longVoterWs.waitClose()).code, 4001);

  // 6. R2 附件上传、权限隔离、ETag 304、并发原地替换（回归验证 P0-1）与删除
  const mdV1 = '# 原始草案\n\n第一版正文';
  const uploadRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/files?name=${encodeURIComponent('草案.md')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown', Origin: baseUrl, Cookie: ownerCookie },
    body: mdV1,
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = await uploadRes.json();
  const fileId = uploaded.file.id;
  rev = uploaded.snapshot.revision;

  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, { headers: { Cookie: projCookie } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, { headers: { Cookie: voterCookie } })).status, 403);

  r = await sendCmd(ownerCookie, rev, { type: 'projection.publish-file', fileId, page: 1 });
  rev = r.payload.snapshot.revision;
  const projFileRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, { headers: { Cookie: projCookie } });
  assert.equal(projFileRes.status, 200);
  assert.equal(await projFileRes.text(), mdV1);
  const etag1 = projFileRes.headers.get('etag');
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, {
    headers: { Cookie: projCookie, 'If-None-Match': etag1 },
  })).status, 304);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content?download=1`, { headers: { Cookie: projCookie } })).status, 403);

  // 并发原地替换同一文件（4 路不同大载荷同时发起）：必存在成功者与冲突者（或有序递增），且最终胜出者 R2 内容 100% 完好一致
  const pad = 'x'.repeat(256 * 1024);
  const candidates = [
    `# 修订草案 A\n\n${pad}\nBRANCH-A`,
    `# 修订草案 B\n\n${pad}\nBRANCH-B`,
    `# 修订草案 C\n\n${pad}\nBRANCH-C`,
    `# 修订草案 D\n\n${pad}\nBRANCH-D`,
  ];
  const replaceResults = await Promise.all(candidates.map(async (body) => {
    const res = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/markdown', Origin: baseUrl, Cookie: ownerCookie },
      body,
    });
    return { status: res.status, payload: await res.json(), body };
  }));
  const succeeded = replaceResults.filter((item) => item.status === 200);
  const conflicted = replaceResults.filter((item) => item.status === 409);
  assert.ok(succeeded.length >= 1, 'At least one concurrent replace must succeed');
  assert.equal(succeeded.length + conflicted.length, candidates.length, 'Concurrent replaces must only yield 200 or 409');
  succeeded.sort((a, b) => b.payload.file.version - a.payload.file.version);
  const winner = succeeded[0];
  assert.ok(winner.payload.file.version >= 2);
  rev = winner.payload.snapshot.revision;

  const projFileV2 = await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, { headers: { Cookie: projCookie } });
  assert.equal(projFileV2.status, 200);
  assert.equal(await projFileV2.text(), winner.body);
  assert.notEqual(projFileV2.headers.get('etag'), etag1);

  // 清空投影并删除文件，确认随后读取返回 404
  r = await sendCmd(ownerCookie, rev, { type: 'projection.clear' });
  rev = r.payload.snapshot.revision;
  r = await sendCmd(ownerCookie, rev, { type: 'files.delete', fileId });
  assert.equal(r.status, 200);
  rev = r.payload.snapshot.revision;
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/files/${fileId}/content`, { headers: { Cookie: ownerCookie } })).status, 404);

  // 导出 HTML / CSV / Backup JSON
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/record/meeting.html`, { headers: { Cookie: ownerCookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/record/ballots.csv`, { headers: { Cookie: ownerCookie } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}/record/backup.json`, { headers: { Cookie: ownerCookie } })).status, 200);

  // 7. 撤销投影设备 -> 实时收到 revoked 并以 4001 断开
  const devicesRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/devices`, { headers: { Cookie: ownerCookie } });
  const { devices } = await devicesRes.json();
  const projDevice = devices.find((d) => d.role === 'projector');
  assert.ok(projDevice);
  const revokeRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/devices/${projDevice.id}`, {
    method: 'DELETE',
    headers: { Origin: baseUrl, Cookie: ownerCookie },
  });
  assert.equal(revokeRes.status, 204);
  let sawRevoked = false;
  for (let i = 0; i < 8; i += 1) {
    const msg = JSON.parse(await projWs.nextMessage());
    if (msg.type === 'revoked') { sawRevoked = true; break; }
  }
  assert.equal(sawRevoked, true);
  assert.equal((await projWs.waitClose()).code, 4001);

  // 同席位二次兑换 voter 邀请 -> 立即撤销旧 voter 凭证并踢掉旧 voter WS
  const secondVoterInviteRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: ownerCookie },
    body: JSON.stringify({ role: 'voter', seatId: chinaId }),
  });
  assert.equal(secondVoterInviteRes.status, 201);
  const secondVoterInvite = await secondVoterInviteRes.json();
  const secondVoterRedeem = await fetch(`${baseUrl}/api/invites/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ token: secondVoterInvite.token }),
  });
  assert.equal(secondVoterRedeem.status, 200);
  let sawVoterReplaced = false;
  for (let i = 0; i < 8; i += 1) {
    const msg = JSON.parse(await voterWs.nextMessage());
    if (msg.type === 'revoked') { sawVoterReplaced = true; break; }
  }
  assert.equal(sawVoterReplaced, true, 'Re-redeeming a voter seat must revoke the previous voter WebSocket');
  assert.equal((await voterWs.waitClose()).code, 4001);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: voterCookie } })).status, 401);

  // 8. 恢复密钥轮换与 5 分钟 attempt 重试窗 -> 旧 owner 失权，新 owner 永久删除整场会议
  const recoverAttempt = 'B'.repeat(43);
  const recoverRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ recoveryKey, attempt: recoverAttempt }),
  });
  assert.equal(recoverRes.status, 200);
  const newOwnerCookie = extractGrantCookie(recoverRes);
  const recoveredBody = await recoverRes.json();

  const recoverRetry = await fetch(`${baseUrl}/api/meetings/${meetingId}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ recoveryKey, attempt: recoverAttempt }),
  });
  assert.equal(recoverRetry.status, 200);
  assert.equal((await recoverRetry.json()).recoveryKey, recoveredBody.recoveryKey);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: ownerCookie } })).status, 401);

  const deleteRes = await fetch(`${baseUrl}/api/meetings/${meetingId}`, {
    method: 'DELETE',
    headers: { Origin: baseUrl, Cookie: newOwnerCookie },
  });
  assert.equal(deleteRes.status, 204);
  assert.equal((await fetch(`${baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: newOwnerCookie } })).status, 401);

  ownerWs.close();
  voterWs.close();
  console.log('PASS [1/3] Cloudflare API, CSWSH, WS limits/hibernation, concurrent R2 replace, retries, revoke & delete.');
}

async function runBrowserSuite(server) {
  const { chromium } = await import(pathToFileURL(join(modernRoot, 'node_modules/playwright/index.mjs')));
  const preferred = process.env.CONSOLE_LITE_BROWSER?.trim();
  const winEdge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const launchOptions = preferred
    ? (/[\\/]/.test(preferred) || existsSync(preferred) ? { executablePath: preferred } : { channel: preferred })
    : (process.platform === 'win32' && existsSync(winEdge) ? { executablePath: winEdge } : {});
  const browser = await chromium.launch(launchOptions);
  const tempDir = await mkdtemp(join(tmpdir(), 'console-lite-cf-tar-'));
  const tarPath = join(tempDir, 'legacy-sample.tar');
  await writeFile(tarPath, buildSampleLegacyTar());
  const errors = [];
  const legacyServerHits = [];

  try {
    const chairCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const chair = await chairCtx.newPage();
    chair.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
    chair.on('console', (msg) => {
      if (msg.type() === 'error' && !/401|403|404/.test(msg.text())) errors.push(`console:${msg.text()}`);
    });
    chair.on('request', (req) => {
      if (req.url().includes('/api/meetings/import-legacy')) legacyServerHits.push(req.url());
    });

    await chair.goto(server.baseUrl);
    await chair.getByText(/云端自动清理：未封存连续 30 天无操作或封存满 14 天/).waitFor();

    // 浏览器本地解析旧版 .tar 并通过结构化建会 + R2 上传完整导入
    await chair.getByRole('button', { name: /导入旧版/ }).click();
    await chair.locator('input[type="file"][aria-label="选择旧版 TAR 归档"]').setInputFiles(tarPath);
    await chair.locator('#legacy-conference-select').waitFor();
    await chair.getByRole('button', { name: '导入并创建委员会' }).click();
    await chair.getByRole('heading', { name: '旧版安全理事会' }).waitFor();
    await chair.getByRole('button', { name: '已保存', exact: true }).click();
    await chair.getByText('已同步', { exact: true }).waitFor();
    assert.deepEqual(legacyServerHits, [], 'Cloudflare client-side legacy import must not call /api/meetings/import-legacy');

    // 验证附件已成功通过 R2 上传并可打开资料页
    await chair.getByRole('button', { name: '文件' }).click();
    await chair.getByText('决议草案.md').waitFor();

    // 开启投影端，验证真浏览器 WebSocket 实时发布与封存提示
    await chair.getByRole('button', { name: '设备与权限' }).click();
    await chair.getByRole('button', { name: '创建投影邀请', exact: true }).click();
    const inviteUrl = await chair.locator('#invite-url').inputValue();
    await chair.getByRole('button', { name: '关闭', exact: true }).click();

    const projCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const proj = await projCtx.newPage();
    proj.on('pageerror', (err) => errors.push(`proj-pageerror:${err.message}`));
    await proj.goto(inviteUrl);
    await proj.getByRole('button', { name: '确认加入', exact: true }).click();
    await proj.locator('main.projector').waitFor();

    await chair.getByRole('button', { name: '计时器' }).click();
    await chair.getByRole('button', { name: '发布计时器', exact: true }).click();
    await proj.getByText('主发言计时', { exact: true }).waitFor();

    // 进入会议记录页核验保留期提示
    await chair.getByRole('button', { name: '会议记录', exact: true }).click();
    await chair.getByText(/云端自动清理：未封存连续 30 天无操作或封存满 14 天/).waitFor();

    assert.deepEqual(errors, [], `Browser errors: ${errors.join('; ')}`);
    console.log('PASS [2/3] Browser E2E via cf dev/WebSocket: retention notice, client-side legacy .tar import to R2, live projector sync.');
  } finally {
    await browser.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runAlarmRetentionSuite() {
  // 1. 验证未封存较长周期（15s）下，封存后缩短至 2s，解除封存恢复 15s，再次封存后到期彻底清理 DO 与 R2
  const shortServer = await startCfDev({
    vars: {
      ALLOW_TEST_RETENTION: 'local-only',
      TEST_INACTIVE_RETENTION_MS: '15000',
      TEST_ARCHIVED_RETENTION_MS: '2000',
    },
  });
  // 本地 cf dev 代理下 Node undici 复用 4s keep-alive 连接在 sleep 后可能挂起，时间敏感请求禁用连接池
  const sendCommandFresh = (path, headers, payload) => new Promise((resolveReq, rejectReq) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1',
      port: shortServer.port,
      path,
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk.toString('utf8'); });
      res.on('end', () => resolveReq({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', rejectReq);
    req.end(body);
  });
  try {
    assert.equal(shortServer.health.retention.testOverride, true);
    const createRes = await fetch(`${shortServer.baseUrl}/api/meetings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: shortServer.baseUrl },
      body: JSON.stringify({ title: '自动清理验证委员会' }),
    });
    assert.equal(createRes.status, 201);
    const cookie = extractGrantCookie(createRes);
    const { meetingId, snapshot } = await createRes.json();

    const uploadRes = await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}/files?name=${encodeURIComponent('temp.md')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/markdown', Origin: shortServer.baseUrl, Cookie: cookie },
      body: '# 临时文档',
    });
    assert.equal(uploadRes.status, 201);
    const { file, snapshot: afterUpload } = await uploadRes.json();
    assert.equal((await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}/files/${file.id}/content`, { headers: { Cookie: cookie } })).status, 200);

    // 封存会议 -> Alarm 应由 15s 缩短至 2s；随后在到期前解除封存，应恢复 15s 长保留期
    const archiveRes = await sendCommandFresh(
      `/api/meetings/${meetingId}/commands`,
      { Origin: shortServer.baseUrl, Cookie: cookie },
      { commandId: randomUUID(), expectedRevision: afterUpload.revision, command: { type: 'meeting.archive' } },
    );
    assert.equal(archiveRes.status, 200);
    const archivedBody = archiveRes.body;
    assert.ok(snapshot);

    await new Promise((done) => setTimeout(done, 250));
    const reopenRes = await sendCommandFresh(
      `/api/meetings/${meetingId}/commands`,
      { Origin: shortServer.baseUrl, Cookie: cookie },
      { commandId: randomUUID(), expectedRevision: archivedBody.snapshot.revision, command: { type: 'meeting.reopen' } },
    );
    assert.equal(reopenRes.status, 200);
    const reopenedBody = reopenRes.body;

    // 等待超过首次 2s 封存窗口，确认解除封存确实取消了短期清理
    await new Promise((done) => setTimeout(done, 2250));
    assert.equal((await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}/files/${file.id}/content`, { headers: { Cookie: cookie } })).status, 200);

    // 再次封存 -> 2s 到期后自动清理 DO 与 R2
    const reArchiveRes = await sendCommandFresh(
      `/api/meetings/${meetingId}/commands`,
      { Origin: shortServer.baseUrl, Cookie: cookie },
      { commandId: randomUUID(), expectedRevision: reopenedBody.snapshot.revision, command: { type: 'meeting.archive' } },
    );
    assert.equal(reArchiveRes.status, 200);

    const deadline = Date.now() + 10_000;
    let cleared = false;
    while (Date.now() < deadline) {
      const check = await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}`, { headers: { Cookie: cookie } });
      if (check.status === 401) {
        cleared = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 150));
    }
    assert.equal(cleared, true, 'DO Alarm should automatically purge archived meeting on shortened retention schedule');
    assert.equal((await fetch(`${shortServer.baseUrl}/api/meetings/${meetingId}/files/${file.id}/content`, { headers: { Cookie: cookie } })).status, 401);
    console.log('PASS [3/3] Durable Object Alarm honored archive retention shortening and purged meeting + R2 objects.');
  } finally {
    await shortServer.stop();
  }
}

const server = await startCfDev();
try {
  // 三套用例使用各自独立的随机会议 UUID 且共享只读静态资源，并行执行缩短 E2E 墙钟时间
  const results = await Promise.allSettled([
    runCloudApiContractTests(server.baseUrl, { label: 'Cloudflare Workers/DO/R2', expectedRealtime: 'ws' }),
    runApiAndWsSuite(server),
    runBrowserSuite(server),
  ]);
  const failures = results.filter((item) => item.status === 'rejected').map((item) => item.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `${failures.length} Cloudflare E2E suites failed`);
  }
} finally {
  await server.stop();
}
await runAlarmRetentionSuite();
console.log('ALL CLOUDFLARE EDGE E2E TESTS PASSED.');
