import assert from 'node:assert/strict';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createSecureServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, chromium } from 'playwright';
import { createApp } from '../server/app.ts';
import { migrate, openDatabase } from '../server/database.ts';
import { checkAdaptiveLayout, checkNativeResize, checkProjectionLayout } from '../common/layout-smoke.mjs';
import { testPdf } from '../local/test-pdf.mjs';

const databaseUrl = process.env.TEST_DATABASE_URL;
assert.ok(databaseUrl, 'Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');
const schema = 'console_web_' + randomUUID().replaceAll('-', '');
const admin = openDatabase(databaseUrl);
const scoped = new URL(databaseUrl);
scoped.searchParams.set('options', '-c search_path=' + schema);
const pool = openDatabase(scoped.href);
const staticDir = fileURLToPath(new URL('../dist/cloud/', import.meta.url));
const evidence = process.env.CONSOLE_LITE_QA_DIR;
const cloudExecutable = process.env.CONSOLE_LITE_CLOUD_EXECUTABLE;
assert.ok(existsSync(join(staticDir, 'index.html')), 'Run npm run build:cloud before this test.');
const { CONSOLE_LITE_QA_TLS_CERT: certPath, CONSOLE_LITE_QA_TLS_KEY: keyPath } = process.env;
assert.equal(Boolean(certPath), Boolean(keyPath), 'Supply both test TLS files.');
const tls = certPath ? { cert: await readFile(certPath), key: await readFile(keyPath) } : null;
const testArgs = [];
if (tls) {
  const publicKey = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(publicKey).digest('base64');
  testArgs.push('--ignore-certificate-errors-spki-list=' + fingerprint);
}
const problems = [];
const droppedResponses = new WeakMap();
const nativeWindows = new WeakMap();
let testingRestart = false;
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const executablePath = process.env.CONSOLE_LITE_BROWSER || (existsSync(edge) ? edge : undefined);
let server;
let browser;
let browserLaunch;
let controllerApplication;
let profiles;
const applications = [];

const button = (page, name) => page.getByRole('button', { name, exact: true });
const navigate = (page, name) => button(page.getByRole('navigation', { name: '主席台' }), name).click();
const count = (page, choice) => page.locator(`.vote-count[data-choice="${choice}"] strong`);
const expectCount = (page, choice, value) => count(page, choice).getByText(String(value), { exact: true }).waitFor();

async function startServer(port = 0) {
  const app = createApp(pool, { staticDir, secureCookies: Boolean(tls) });
  server = tls ? createSecureServer(tls, app) : createServer(app);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port;
}

function stopServer() {
  if (!server) return;
  const listener = server;
  server = undefined;
  return new Promise((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
    listener.closeAllConnections();
  });
}

function observe(page) {
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (!['warning', 'error'].includes(message.type())) return;
    const location = message.location().url;
    const content = message.text();
    const dropped = droppedResponses.get(page);
    if (dropped && location.endsWith(dropped) && content.includes('net::ERR_FAILED')) return;
    if (testingRestart && /\/api\/meetings\/[^/]+(\/events)?$/.test(location) && content.includes('net::ERR_')) return;
    problems.push(content);
  });
  return page;
}

async function device() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  return observe(await context.newPage());
}

async function nativeDevice(address) {
  if (!profiles) {
    const temp = await realpath(tmpdir());
    profiles = await mkdtemp(join(temp, 'console-lite-cloud-smoke-'));
    assert.equal(dirname(await realpath(profiles)), temp);
  }
  const userData = join(profiles, String(applications.length));
  await mkdir(userData);
  const app = await _electron.launch({
    executablePath: cloudExecutable, args: ['--user-data-dir=' + userData, ...testArgs], timeout: 40_000,
  });
  applications.push(app);
  assert.equal(await app.evaluate(({ app }) => app.getName()), 'Console Lite 2 Cloud');
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), await realpath(userData));
  const page = observe(await app.firstWindow());
  nativeWindows.set(page, app);
  await page.getByRole('heading', { name: '云端联机' }).waitFor();
  await page.getByLabel('服务器地址或邀请链接').fill(address);
  await button(page, '连接').click();
  await page.waitForURL((url) => url.origin === new URL(address).origin);
  return { app, page };
}

function sessionCookies(page) {
  const app = nativeWindows.get(page);
  if (!app) return page.context().cookies();
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.session.cookies.get({ name: 'console_grant' }));
}

async function dropNextResponse(page, path) {
  droppedResponses.set(page, path);
  await page.route('**' + path, async (route) => {
    const status = await new Promise((resolve, reject) => {
      const send = tls ? httpsRequest : httpRequest;
      const forwarded = send(route.request().url(), {
        method: 'POST', headers: { 'content-type': 'application/json' }, ...(tls ? { ca: tls.cert } : {}),
      }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
        response.on('error', reject);
      });
      forwarded.on('error', reject);
      forwarded.end(route.request().postData());
    });
    assert.equal(status, 200);
    await route.abort('failed');
  }, { times: 1 });
}

async function confirmInvite(page, retry) {
  const confirm = button(page, '确认加入');
  if (retry) {
    await dropNextResponse(page, '/api/invites/redeem');
    await confirm.click();
    await page.getByText('未收到加入确认。请留在此窗口，连接恢复后再次确认加入。').waitFor();
    await capture(page, 'cloud-invite-retry.png');
    assert.equal((await sessionCookies(page)).some(({ name }) => name === 'console_grant'), false);
  }
  await confirm.click();
}

async function closeInvite(owner) {
  const close = button(owner.locator('.invitation'), '关闭');
  if (await close.isVisible()) await close.click();
}

async function invite(owner, role, retry = false) {
  await button(owner, `创建${role}邀请`).click();
  const field = owner.getByLabel(`${role}邀请链接`);
  await field.waitFor();
  if (retry) {
    const firstLink = await field.inputValue();
    const pending = owner.getByRole('list', { name: '未使用邀请' });
    await pending.waitFor();
    await capture(owner, 'cloud-pending-invite.png', field);
    await button(pending, '换发链接').click();
    await owner.getByText('新邀请已生成，旧链接已失效。').waitFor();
    assert.notEqual(await field.inputValue(), firstLink);
  }
  let page;
  if (controllerApplication && role === '投影') {
    const [opened] = await Promise.all([controllerApplication.waitForEvent('window'), button(owner, '打开会场投影').click()]);
    page = observe(opened);
    assert.equal(await controllerApplication.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      return windows.length === 2 && windows[0].webContents.session !== windows[1].webContents.session;
    }), true);
  } else if (controllerApplication) {
    page = (await nativeDevice(await field.inputValue())).page;
  } else {
    page = await device();
    await page.goto(await field.inputValue());
  }
  await confirmInvite(page, retry);
  await closeInvite(owner);
  return page;
}

async function seatTerminal(owner, seat, native = false) {
  await owner.getByLabel('席位终端').selectOption(seat);
  await button(owner, '创建席位邀请').click();
  const field = owner.getByLabel('席位邀请链接');
  await owner.getByText(`授权席位：${seat}`, { exact: true }).waitFor();
  const address = await field.inputValue();
  const page = native ? (await nativeDevice(address)).page : await device();
  if (!native) await page.goto(address);
  await button(page, '确认加入').click();
  await page.getByRole('heading', { name: seat, exact: true }).waitFor();
  await closeInvite(owner);
  return page;
}

async function assertIconFontLoaded(page) {
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    const faces = [...document.fonts].filter((face) => face.family.replace(/^['"]|['"]$/g, '') === 'Material Icons');
    const loaded = faces.some((face) => face.status === 'loaded');
    const failed = faces.filter((face) => face.status === 'error').map((face) => face.family);
    const icons = [...document.querySelectorAll('.material-icons')].filter((el) => el.getClientRects().length > 0);
    const badIcons = icons
      .filter((el) => {
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden') return false;
        const width = el.getBoundingClientRect().width;
        const fontSize = parseFloat(style.fontSize) || 24;
        return width <= 0 || width > fontSize * 1.35;
      })
      .map((el) => el.textContent?.trim() ?? '');
    return { faceCount: faces.length, loaded, failed, iconCount: icons.length, badIcons };
  });
  assert.ok(result.faceCount > 0, 'Material Icons @font-face is registered.');
  assert.deepEqual(result.failed, [], 'Material Icons font failed to load.');
  assert.ok(result.iconCount > 0, 'Expected visible Material Icons elements on page.');
  assert.equal(result.loaded, true, 'Material Icons font finished loading.');
  assert.deepEqual(result.badIcons, [], 'Material Icons ligatures collapsed to glyph width.');
}

async function capture(page, name, mask) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, name), mask: mask ? [mask] : [], maskColor: '#999' });
}

async function download(page, label) {
  const link = page.getByRole('link', { name: label, exact: true });
  const app = nativeWindows.get(page);
  if (app) {
    const directory = evidence || profiles;
    await app.evaluate(({ dialog }, output) => {
      globalThis.recordPath = null;
      dialog.showSaveDialog = async (_window, options) => {
        if (!options.defaultPath || !/\.(?:csv|html|json|pdf|png|jpe?g|gif|webp|md|markdown)$/i.test(options.defaultPath)) {
          throw new Error('Invalid filename: ' + options.defaultPath);
        }
        const filePath = output + '/' + options.defaultPath;
        globalThis.recordPath = filePath;
        return { canceled: false, filePath };
      };
    }, directory);
    await link.click();
    await link.and(page.locator('[aria-busy="false"]')).waitFor();
    assert.equal(await page.getByText('下载失败，请重试。', { exact: true }).count(), 0);
    const path = await app.evaluate(() => globalThis.recordPath);
    assert.ok(path, 'The native client opened a save dialog.');
    return readFile(path, 'utf8');
  }
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  if (evidence) await file.saveAs(join(evidence, file.suggestedFilename()));
  return readFile(await file.path(), 'utf8');
}

try {
  if (evidence) await mkdir(evidence, { recursive: true });
  browserLaunch = chromium.launch({ executablePath, args: testArgs }).then((launched) => {
    browser = launched;
    return launched;
  });
  const [origin] = await Promise.all([
    (async () => {
      await admin.query('create schema ' + schema);
      await migrate(pool);
      return startServer();
    })(),
    browserLaunch,
  ]);
  let owner;
  if (cloudExecutable) {
    const native = await nativeDevice(origin);
    controllerApplication = native.app;
    owner = native.page;
    assert.equal(await owner.evaluate(() => typeof window.cloudConnection), 'undefined');
  } else {
    owner = await device();
    await owner.goto(origin);
  }
  const committee = '模拟联合国大会';
  const motion = '议程动议';
  assert.equal(await owner.title(), 'Console Lite 2');
  await owner.getByRole('heading', { name: '委员会', exact: true }).waitFor();
  await owner.getByLabel('委员会名').fill(committee);
  await button(owner.locator('.entry-form'), '创建委员会').click();
  await owner.getByRole('heading', { name: committee }).waitFor();
  await assertIconFontLoaded(owner);
  if (controllerApplication) await checkNativeResize(controllerApplication, owner, '.workspace h1');
  const meetingId = new URLSearchParams(new URL(owner.url()).hash.slice(1)).get('meeting');
  const recoveryKey = await owner.getByLabel('恢复密钥', { exact: true }).inputValue();
  assert.ok(meetingId && recoveryKey);
  await button(owner, '已保存').click();
  await navigate(owner, '设备与权限');
  await button(owner, '创建投影邀请').click();
  const pendingInvites = owner.getByRole('list', { name: '未使用邀请' });
  await button(pendingInvites, '撤销邀请').click();
  await button(pendingInvites, '确认撤销邀请').click();
  await owner.getByText('已撤销未使用的邀请。').waitFor();
  await owner.getByText('没有未使用的邀请。').waitFor();
  const editor = await invite(owner, '编辑', true);
  await editor.getByText('已同步', { exact: true }).waitFor();
  if (tls) {
    const cookie = (await sessionCookies(editor)).find(({ name }) => name === 'console_grant');
    assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite.toLowerCase() === 'strict', 'The editor session uses a secure, same-site HttpOnly cookie.');
  }
  let projector = await invite(owner, '投影');
  await projector.locator('.screen-brand').getByText('Console Lite 2', { exact: true }).waitFor();
  await projector.locator('.screen-topic').getByText(committee, { exact: true }).waitFor();
  await owner.getByRole('list', { name: '已加入设备' }).getByText(/^投影 ·/).waitFor();
  await capture(owner, 'cloud-access.png');
  if (!controllerApplication) {
    const viewport = owner.viewportSize();
    await owner.setViewportSize({ width: 390, height: 844 });
    assert.equal(await owner.locator('.access-lists').evaluate((list) => list.scrollWidth <= list.clientWidth + 1), true);
    await capture(owner, 'cloud-access-narrow.png');
    await owner.setViewportSize(viewport);
  }

  await navigate(owner, '席位');
  const startingRoster = '法国\n巴西\n墨西哥\n观察席';
  const ownerRoster = owner.getByLabel('编辑席位名单');
  await ownerRoster.fill(startingRoster);
  await button(owner, '保存席位').click();
  await owner.getByText('席位名单已保存。').waitFor();
  await ownerRoster.waitFor({ state: 'hidden' });

  await navigate(editor, '席位');
  await editor.getByRole('checkbox', { name: '法国 出席' }).waitFor();
  const editorRoster = editor.getByLabel('编辑席位名单');
  if (!(await editorRoster.isVisible())) await button(editor, '编辑名单').click();
  const olderDraft = startingRoster + '\n加拿大';
  await editorRoster.fill(olderDraft);
  await button(owner, '编辑名单').click();
  const latestRoster = startingRoster + '\n日本';
  await ownerRoster.fill(latestRoster);
  await button(owner, '保存席位').click();
  await editor.getByText('其他设备已更新席位名单。载入最新名单会替换当前草稿。').waitFor();
  assert.equal(await editorRoster.inputValue(), olderDraft);
  assert.equal(await button(editor, '保存席位').isDisabled(), true);
  await editor.getByRole('checkbox', { name: '日本 出席' }).waitFor();
  await capture(editor, 'cloud-roster-conflict.png');
  if (!controllerApplication) {
    const viewport = editor.viewportSize();
    await editor.setViewportSize({ width: 390, height: 844 });
    assert.equal(await editor.locator('.roster-form').evaluate(form => form.scrollWidth <= form.clientWidth + 1), true);
    await capture(editor, 'cloud-roster-conflict-narrow.png');
    await editor.setViewportSize(viewport);
  }

  await button(editor, '载入最新名单').click();
  assert.equal(await editorRoster.inputValue(), latestRoster);
  assert.equal(await button(editor, '保存席位').isDisabled(), true);
  await editorRoster.fill(latestRoster.replace('\n观察席', ''));
  await editor.getByText('将移除 观察席。这些席位的终端授权也会撤销。').waitFor();
  await capture(editor, 'cloud-roster-removal.png');
  await editorRoster.fill(latestRoster + '\n加拿大');
  await button(editor, '按拼音排序').click();
  assert.equal((await editorRoster.inputValue()).split('\n')[0], '巴西');
  await editorRoster.fill(latestRoster + '\n加拿大');
  await button(editor, '保存席位').click();
  await editorRoster.waitFor({ state: 'hidden' });
  await owner.getByRole('checkbox', { name: '加拿大 出席' }).waitFor();
  await owner.getByRole('checkbox', { name: '日本 出席' }).waitFor();

  for (const name of ['法国', '巴西', '墨西哥']) {
    const checkbox = owner.getByRole('checkbox', { name: `${name} 出席` });
    if (name === '墨西哥') await checkbox.press('Space');
    else await owner.locator('.attendance-main').getByText(name, { exact: true }).click();
    await owner.locator('.legacy-row--active').getByText(name, { exact: true }).waitFor();
    assert.equal(await checkbox.isChecked(), true);
  }
  await owner.getByRole('button', { name: '观察席 缺席', exact: true }).click();
  await owner.getByText('出席 3 · 缺席 1 · 未点名 2').waitFor();
  if (!controllerApplication) {
    const viewport = owner.viewportSize();
    await owner.setViewportSize({ width: 390, height: 844 });
    assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await owner.setViewportSize(viewport);
  }

  await navigate(owner, '发言名单');
  await button(owner, '新建发言名单').click();
  await owner.getByLabel('名单名称').fill('主发言名单');
  await owner.getByRole('group', { name: '每位发言' }).getByLabel('分钟').fill('2');
  await owner.getByRole('group', { name: '每位发言' }).getByLabel('秒').fill('0');
  await owner.getByRole('group', { name: /全组时长/ }).getByLabel('分钟').fill('10');
  await owner.getByRole('group', { name: /全组时长/ }).getByLabel('秒').fill('0');
  await button(owner, '创建名单').click();
  await owner.getByRole('heading', { name: '主发言名单' }).waitFor();
  // 验证拼音 Trie 自动补全（输入简拼 fg -> 法国，Tab 补全）
  const speakerInput = owner.getByLabel('发言席位');
  await speakerInput.fill('fg');
  await owner.getByRole('listbox', { name: '拼音补全候选' }).getByText('法国', { exact: true }).waitFor();
  await speakerInput.press('Tab');
  assert.equal(await speakerInput.inputValue(), '法国');
  await button(owner, '添加发言席位').click();
  await speakerInput.fill('巴西');
  await button(owner, '添加发言席位').click();
  // 验证行内改名与顺序调整（先上移再还原，并改名再改回）
  await owner.getByRole('button', { name: '上移 巴西', exact: true }).click();
  await owner.locator('.speaker-queue-list .speaker-entry-name').first().getByText('巴西', { exact: true }).waitFor();
  await owner.getByRole('button', { name: '下移 巴西', exact: true }).click();
  await owner.locator('.speaker-queue-list .speaker-entry-name').first().getByText('法国', { exact: true }).waitFor();
  await owner.locator('.speaker-queue-list .speaker-entry-name').nth(1).click();
  const inlineEdit = owner.getByLabel('修改发言席位');
  await inlineEdit.fill('巴西联邦');
  await button(owner.locator('.speaker-inline-edit'), '确认').click();
  await owner.locator('.speaker-queue-list .speaker-entry-name').nth(1).getByText('巴西联邦', { exact: true }).waitFor();
  await owner.locator('.speaker-queue-list .speaker-entry-name').nth(1).click();
  await owner.getByLabel('修改发言席位').fill('巴西');
  await button(owner.locator('.speaker-inline-edit'), '确认').click();
  await owner.locator('.speaker-queue-list .speaker-entry-name').nth(1).getByText('巴西', { exact: true }).waitFor();
  await button(owner, '发布发言名单').click();
  await projector.locator('.screen-list-name').getByText('主发言名单', { exact: true }).waitFor();
  await projector.locator('.screen-current').getByText('法国', { exact: true }).waitFor();
  await projector.locator('.screen-next').getByText('巴西', { exact: true }).waitFor();
  await projector.getByLabel('发言倒计时').getByRole('timer').first().waitFor();
  await assertIconFontLoaded(projector);

  await button(owner, '发言名单列表').click();
  await button(owner, '新建发言名单').click();
  await owner.getByLabel('名单名称').fill('有主持核心磋商');
  await owner.getByRole('group', { name: '每位发言' }).getByLabel('分钟').fill('1');
  await owner.getByRole('group', { name: '每位发言' }).getByLabel('秒').fill('0');
  await button(owner, '创建名单').click();
  await owner.getByRole('heading', { name: '有主持核心磋商' }).waitFor();
  await owner.getByLabel('发言席位').fill('墨西哥');
  await button(owner, '添加发言席位').click();
  await button(owner, '下一位').click();
  assert.equal(await projector.getByText('有主持核心磋商', { exact: true }).count(), 0);
  assert.equal(await projector.getByText('墨西哥', { exact: true }).count(), 0);

  await button(owner, '发言名单列表').click();
  await owner.getByRole('list', { name: '发言名单列表' }).getByRole('button', { name: /主发言名单/ }).click();
  await button(owner, '下一位并计时').click();
  await projector.locator('.screen-current').getByText('巴西', { exact: true }).waitFor();
  await owner.getByRole('button', { name: '暂停', exact: true }).waitFor();

  await button(owner, '修改时长').click();
  const settingsForm = owner.locator('.speaker-settings-form');
  await settingsForm.getByLabel('名单名称').fill('主发言名单-草稿');
  await button(settingsForm, '应用并重置计时').click();
  await owner.getByRole('heading', { name: '主发言名单-草稿' }).waitFor();
  assert.equal(await button(owner, '删除名单').isDisabled(), true);
  assert.equal(await projector.locator('.screen-list-name').textContent(), '主发言名单');
  await button(owner, '重新发布发言名单').click();
  await projector.locator('.screen-list-name').getByText('主发言名单-草稿', { exact: true }).waitFor();
  await button(owner, '修改时长').click();
  await settingsForm.getByLabel('名单名称').fill('主发言名单');
  await button(settingsForm, '应用并重置计时').click();
  await button(owner, '重新发布发言名单').click();
  await projector.locator('.screen-list-name').getByText('主发言名单', { exact: true }).waitFor();
  assert.equal(await button(owner, '删除名单').isDisabled(), true);
  if (!controllerApplication) {
    const viewport = owner.viewportSize();
    await Promise.all([
      (async () => {
        await owner.setViewportSize({ width: 390, height: 844 });
        assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await owner.setViewportSize(viewport);
      })(),
      checkProjectionLayout(projector, '.projected-queue', '.screen-footer'),
    ]);
  }
  await navigate(owner, '主页');
  await owner.locator('.home-view').getByRole('button', { name: /主发言名单/ }).waitFor();

  // 验证多独立计时器、搜索过滤与发布
  await navigate(owner, '计时器');
  await button(owner, '添加计时器').click();
  const createTimerForm = owner.getByRole('form', { name: '创建计时器' });
  await createTimerForm.getByLabel('显示名').fill('自由磋商');
  await createTimerForm.getByLabel('分钟').fill('3');
  await createTimerForm.getByLabel('秒').fill('0');
  await button(createTimerForm, '创建').click();
  const timerList = owner.getByRole('list', { name: '计时器列表' });
  await timerList.getByText('自由磋商', { exact: true }).waitFor();
  await owner.getByLabel('搜索计时器').fill('自由');
  assert.equal(await timerList.locator('> li').count(), 1);
  await owner.getByLabel('清除搜索').click();
  assert.equal(await timerList.locator('> li').count(), 2);
  const caucusRow = timerList.locator('> li').filter({ hasText: '自由磋商' });
  await button(caucusRow, '发布计时器').click();
  await projector.locator('.timer-face--projection').getByText('自由磋商', { exact: true }).waitFor();
  await button(caucusRow, '开始').click();
  await navigate(owner, '主页');
  await owner.locator('.home-view').getByRole('button', { name: /自由磋商/ }).waitFor();
  await navigate(owner, '计时器');
  await button(timerList.locator('> li').filter({ hasText: '自由磋商' }), '暂停').click();

  await navigate(owner, '文件');
  const filePicker = owner.getByLabel('选择资料文件');
  const pdfBuffer = testPdf();
  const pngBuffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWNk+M9QzwAETAxQAAAXGAGCYUIVywAAAABJRU5ErkJggg==', 'base64');
  await filePicker.setInputFiles({ name: '会议议程.pdf', mimeType: 'application/pdf', buffer: pdfBuffer });
  await owner.getByRole('heading', { name: '会议议程.pdf' }).waitFor();
  await owner.getByText('第 1 / 2 页').waitFor();
  await button(owner, '发布到投影').click();
  await projector.locator('canvas[data-rendered-page="1"]').waitFor();
  const page1Data = await projector.locator('canvas.projected-file-media').evaluate((canvas) => canvas.toDataURL());
  await button(owner, '文件列表').click();
  await filePicker.setInputFiles({ name: '会场图.png', mimeType: 'image/png', buffer: pngBuffer });
  await owner.getByRole('heading', { name: '会场图.png' }).waitFor();
  await owner.getByText('正在预览，现场仍显示「会议议程.pdf」').waitFor();
  assert.equal(await projector.locator('canvas[data-rendered-page="1"]').count(), 1);
  await button(owner, '文件列表').click();
  await owner.getByRole('list', { name: '会议资料列表' }).getByRole('button', { name: /会议议程\.pdf/ }).click();
  await button(owner, '下一页').click();
  await projector.locator('canvas[data-rendered-page="2"]').waitFor();
  const page2Data = await projector.locator('canvas.projected-file-media').evaluate((canvas) => canvas.toDataURL());
  assert.notEqual(page2Data, page1Data, 'PDF page 2 renders different content from page 1');
  await navigate(owner, '主页');
  await owner.locator('.home-view').waitFor();
  await navigate(owner, '文件');
  await owner.locator('.file-page-indicator').waitFor();
  assert.equal(await owner.locator('.file-page-indicator').textContent(), '第 2 / 2 页', '重新进入文件页应与现场页码一致');
  if (!controllerApplication) {
    const viewport = owner.viewportSize();
    await Promise.all([
      (async () => {
        await owner.setViewportSize({ width: 390, height: 844 });
        assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await owner.setViewportSize(viewport);
      })(),
      checkProjectionLayout(projector, '.projected-file-media', '.screen-footer'),
    ]);
  }
  await button(owner, '文件列表').click();
  await owner.getByRole('list', { name: '会议资料列表' }).getByRole('button', { name: /会场图\.png/ }).click();
  await button(owner, '发布到投影').click();
  await projector.locator('img.projected-file-media').waitFor();
  await projector.waitForFunction(() => {
    const img = document.querySelector('img.projected-file-media');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  const projectedImage = projector.locator('img.projected-file-media');
  const originalSrc = await projectedImage.getAttribute('src');
  await owner.getByLabel('选择替换文件').setInputFiles({
    name: '已截断.png', mimeType: 'image/png', buffer: pngBuffer.subarray(0, 16),
  });
  await button(owner, '替换文件').waitFor();
  assert.match(await owner.locator('.file-detail').getByRole('alert').innerText(), /文件.*损坏/, '图片解码失败时应拒绝替换');
  assert.equal(await projectedImage.getAttribute('src'), originalSrc);
  assert.equal(await projectedImage.evaluate((img) => img.naturalWidth), 2);
  await button(owner, '文件列表').click();
  // 验证 Markdown 安全放映、原地覆盖替换与原文件下载
  const mdV1 = Buffer.from('# 决议草案 1.0\n\n<script>window.__xss=1</script>\n\n' + '条款说明段落。\n\n'.repeat(40), 'utf8');
  await filePicker.setInputFiles({ name: '决议草案.md', mimeType: 'text/markdown', buffer: mdV1 });
  await owner.getByRole('heading', { name: '决议草案.md' }).waitFor();
  await owner.locator('.markdown-body h1').getByText('决议草案 1.0', { exact: true }).waitFor();
  await button(owner, '发布到投影').click();
  await projector.locator('.markdown-body h1').getByText('决议草案 1.0', { exact: true }).waitFor();
  assert.equal(await projector.evaluate(() => Boolean(window.__xss)), false);
  await button(owner, '下一屏').click();
  await projector.waitForFunction(() => (document.querySelector('.file-markdown-view')?.scrollTop ?? 0) > 0);
  await navigate(owner, '主页');
  await owner.locator('.home-view').waitFor();
  await navigate(owner, '文件');
  await owner.waitForFunction(() => (document.querySelector('.file-markdown-view')?.scrollTop ?? 0) > 0);
  const mdV2 = Buffer.from('# 决议草案 2.0\n\n已修订的新版本正文。', 'utf8');
  await owner.getByLabel('选择替换文件').setInputFiles({ name: '决议草案-改.md', mimeType: 'text/markdown', buffer: mdV2 });
  await projector.locator('.markdown-body h1').getByText('决议草案 2.0', { exact: true }).waitFor();
  assert.match(await download(owner, '下载原文件'), /决议草案 2\.0/);
  await button(owner, '文件列表').click();
  // 主名 116 码点（末位恰为 4 字节 emoji）+ 冗余字符 + .png，验证按码点截断既不劈断代理对又保留扩展名，且原生桌面壳可下载。
  const expectedEmojiFile = '议程' + 'a'.repeat(113) + '😀.png';
  await filePicker.setInputFiles({ name: '议程' + 'a'.repeat(113) + '😀bcdef.png', mimeType: 'image/png', buffer: pngBuffer });
  await owner.getByRole('heading', { name: expectedEmojiFile }).waitFor();
  assert.ok((await download(owner, '下载原文件')).length > 0);
  owner.once('dialog', (dialog) => dialog.accept());
  await button(owner, '删除资料').click();
  await owner.getByRole('list', { name: '会议资料列表' }).waitFor();

  await navigate(owner, '投票');
  await button(owner, '新建投票').click();
  await owner.getByLabel('表决议题').fill(motion);
  await owner.getByLabel('表决方式').selectOption('roll-call');
  await owner.getByLabel('预定轮数').fill('2');
  await owner.getByLabel('通过门槛').selectOption('two-thirds');
  await button(owner, '创建投票').click();
  await owner.getByRole('heading', { name: motion }).waitFor();
  await button(owner, '开始第 1 轮').click();
  await button(owner, '结束本轮').waitFor();
  assert.equal(await projector.getByText(motion, { exact: true }).count(), 0);
  assert.equal(await projector.getByText('观察席', { exact: true }).count(), 0);
  await navigate(editor, '投票');
  await editor.getByRole('button', { name: /议程动议/ }).click();
  await editor.getByLabel('巴西 的投票').waitFor();
  await button(owner, '发布本轮').click();
  await projector.getByText(motion, { exact: true }).waitFor();
  await expectCount(projector, 'pending', 3);

  await button(owner, '逐席计票').click();
  const current = owner.locator('.roll-call-name');
  await current.getByText('法国', { exact: true }).waitFor();
  await owner.keyboard.press('1');
  await current.getByText('巴西', { exact: true }).waitFor();
  await owner.keyboard.press('0');
  await current.getByText('墨西哥', { exact: true }).waitFor();
  await capture(owner, 'cloud-roll-call.png');
  await owner.keyboard.press('3');
  await button(owner, '补录未投席位').waitFor();
  await expectCount(editor, 'abstain', 1);
  await editor.getByLabel('巴西 的投票').selectOption('no');
  await expectCount(owner, 'pending', 0);
  await expectCount(projector, 'no', 1);
  await expectCount(projector, 'target', 2);
  await button(owner, '结束本轮').click();
  await projector.getByText('第 1 轮 · 已结束', { exact: true }).waitFor();
  await owner.getByRole('list', { name: '逐席结果' }).getByText('巴西', { exact: true }).waitFor();
  await button(owner, '按票态分组排序').click();
  await button(owner, '当前：按票态分组（未投→赞→反→弃）').click();

  await button(owner, '开始第 2 轮').click();
  await editor.getByText('第 2 轮 · 进行中', { exact: true }).waitFor();
  await editor.getByLabel('法国 的投票').selectOption('no');
  await expectCount(owner, 'no', 2);
  await expectCount(projector, 'no', 1);
  await projector.getByText('第 1 轮 · 已结束', { exact: true }).waitFor();
  await button(owner, '发布本轮').click();
  await projector.getByText('第 2 轮 · 进行中', { exact: true }).waitFor();
  await projector.reload();
  await expectCount(projector, 'no', 2);
  await capture(projector, 'cloud-projector.png');
  await owner.getByLabel('轮次', { exact: true }).selectOption({ label: '第 1 轮' });
  await expectCount(owner, 'no', 1);
  await owner.getByRole('list', { name: '逐席结果' }).getByText('巴西', { exact: true }).waitFor();
  await button(owner, '按票态分组排序').click();
  await button(owner, '当前：按票态分组（未投→赞→反→弃）').click();
  assert.match(await download(owner, '下载本轮 CSV'), /"巴西","反对"/);
  await editor.setViewportSize({ width: 390, height: 844 });
  await capture(editor, 'cloud-mobile.png');
  assert.equal(await editor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await button(owner, '会议记录').click();
  assert.equal(await button(owner, '封存会议').isDisabled(), true);
  await navigate(owner, '投票');
  await owner.getByLabel('轮次', { exact: true }).selectOption({ label: '第 2 轮' });
  await button(owner, '结束本轮').click();
  await projector.getByText('第 2 轮 · 已结束', { exact: true }).waitFor();
  owner.once('dialog', (dialog) => dialog.dismiss());
  await button(owner, '开始第 3 轮').click();
  await owner.getByText('第 2 轮 · 已结束', { exact: true }).waitFor();
  owner.once('dialog', (dialog) => dialog.accept());
  await button(owner, '开始第 3 轮').click();
  await owner.getByText('第 3 轮 · 进行中', { exact: true }).waitFor();
  await button(owner, '结束本轮').click();
  await owner.getByText('第 3 轮 · 已结束', { exact: true }).waitFor();
  await navigate(owner, '投影');
  await button(owner, '清空投影').click();
  await projector.locator('.screen-brand').getByText('Console Lite 2', { exact: true }).waitFor();

  await navigate(owner, '设备与权限');
  const france = await seatTerminal(owner, '法国', Boolean(controllerApplication));
  await button(owner, '批量生成出席席位邀请').click();
  const batchPanel = owner.getByLabel('批量席位邀请清单');
  await batchPanel.waitFor();
  await batchPanel.getByText(/跳过 1 个已入场席位/).waitFor();
  if (!controllerApplication) {
    const viewport = owner.viewportSize();
    await owner.setViewportSize({ width: 390, height: 844 });
    assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await owner.setViewportSize(viewport);
  }
  const brazilUrl = await batchPanel.getByLabel('巴西 邀请链接').inputValue();
  const mexicoUrl = await batchPanel.getByLabel('墨西哥 邀请链接').inputValue();
  assert.notEqual(brazilUrl, mexicoUrl);
  const joinSeat = async (url, seatName) => {
    const page = await device();
    await page.goto(url);
    await button(page, '确认加入').click();
    await page.getByRole('heading', { name: seatName, exact: true }).waitFor();
    return page;
  };
  const [brazil, mexico] = await Promise.all([
    joinSeat(brazilUrl, '巴西'),
    joinSeat(mexicoUrl, '墨西哥'),
  ]);
  await button(batchPanel, '关闭').click();
  await navigate(owner, '投票');
  await button(owner, '投票列表').click();
  await button(owner, '新建投票').click();
  await owner.getByLabel('表决议题').fill('决议草案电子表决');
  await owner.getByLabel('通过门槛').selectOption('two-thirds');
  await button(owner, '创建投票').click();
  await owner.getByRole('heading', { name: '决议草案电子表决' }).waitFor();
  await button(owner, '开始第 1 轮').click();
  for (const terminal of [france, brazil, mexico]) await button(terminal, '赞成').waitFor();
  assert.equal(await projector.getByText('决议草案电子表决', { exact: true }).count(), 0);
  await button(owner, '发布本轮').click();
  await expectCount(projector, 'pending', 3);
  await navigate(owner, '席位');
  await owner.getByRole('button', { name: '修改 法国 名称', exact: true }).click();
  await owner.getByLabel('新席位名称').fill('法兰西共和国');
  await button(owner, '确认').click();
  await france.getByRole('heading', { name: '法兰西共和国', exact: true }).waitFor();
  await projector.getByRole('list', { name: '已发布的逐席表决' }).getByText('法兰西共和国', { exact: true }).waitFor();
  await navigate(owner, '投票');
  droppedResponses.set(france, `/api/meetings/${meetingId}/commands`);
  await france.route(`**/api/meetings/${meetingId}/commands`, (route) => route.abort('failed'), { times: 1 });
  await button(france, '赞成').click();
  await france.getByText('未收到指令确认。连接恢复后可用同一指令重试。').waitFor();
  await button(france, '重试提交').waitFor();
  assert.equal(await button(france, '赞成').isDisabled(), true);
  await button(france, '取消重试').click();
  await button(france, '重试提交').waitFor({ state: 'hidden' });
  assert.equal(await button(france, '赞成').isDisabled(), false);
  await button(france, '赞成').click();
  await expectCount(projector, 'target', 1);
  await Promise.all([button(brazil, '反对').click(), button(mexico, '弃权').click()]);
  await expectCount(projector, 'pending', 0);
  await expectCount(projector, 'target', 2);
  await button(france, '反对').click();
  await expectCount(owner, 'no', 2);
  await expectCount(projector, 'no', 2);
  assert.equal(await button(france, '反对').getAttribute('aria-pressed'), 'true');
  assert.equal(await france.locator('.vote-tally').count(), 0);
  await capture(france, 'cloud-seat-terminal.png');
  await capture(owner, 'cloud-electronic-desk.png');
  await button(owner, '结束本轮').click();
  await projector.getByText('第 1 轮 · 已结束', { exact: true }).waitFor();
  await france.getByText('等待主席开启电子表决。').waitFor();
  const port = server.address().port;
  testingRestart = true;
  await stopServer();
  await owner.getByText('连接中断', { exact: true }).waitFor();
  await projector.getByText('连接中断 · 显示上次确认画面').waitFor();
  await expectCount(projector, 'no', 2);
  assert.equal(await projector.locator('.screen-status').evaluate((status) =>
    status.getBoundingClientRect().bottom <= status.nextElementSibling.getBoundingClientRect().top + 1), true);
  await capture(projector, 'cloud-projector-reconnecting.png');
  assert.equal(await startServer(port), origin);
  await owner.getByText('已同步', { exact: true }).waitFor();
  await editor.getByText('已同步', { exact: true }).waitFor();
  await projector.getByText('连接中断 · 显示上次确认画面').waitFor({ state: 'hidden' });
  await expectCount(projector, 'no', 2);
  testingRestart = false;
  if (controllerApplication) {
    await navigate(owner, '设备与权限');
    const previous = projector;
    projector = await invite(owner, '投影');
    await projector.getByText('第 1 轮 · 已结束', { exact: true }).waitFor();
    assert.equal(previous.isClosed(), true);
    const fullscreen = (enabled) => controllerApplication.evaluate(({ Menu, BrowserWindow, session }, enabled) => {
      const item = Menu.getApplicationMenu().getMenuItemById('cloud-projector-fullscreen');
      const stage = BrowserWindow.getAllWindows().find(win => win.webContents.session === session.fromPartition('persist:cloud-projector'));
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Projector fullscreen did not change.')), 8_000);
        stage.once(enabled ? 'enter-full-screen' : 'leave-full-screen', () => {
          clearTimeout(timeout);
          resolve(stage.isFullScreen());
        });
        item.click(item, BrowserWindow.getFocusedWindow());
      });
    }, enabled);
    assert.equal(await fullscreen(true), true);
    assert.equal(await fullscreen(false), false);
    await controllerApplication.evaluate(({ BrowserWindow, session }) => {
      const stage = BrowserWindow.getAllWindows().find(win => win.webContents.session === session.fromPartition('persist:cloud-projector'));
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Projector window did not close.')), 8_000);
        stage.once('closed', () => { clearTimeout(timeout); resolve(true); });
        stage.close();
      });
    });
    const [reopened] = await Promise.all([
      controllerApplication.waitForEvent('window'),
      controllerApplication.evaluate(({ Menu, BrowserWindow }) => {
        const item = Menu.getApplicationMenu().getMenuItemById('cloud-reopen-projector');
        item.click(item, BrowserWindow.getFocusedWindow());
      }),
    ]);
    projector = observe(reopened);
    await projector.getByText('第 1 轮 · 已结束', { exact: true }).waitFor();
    await expectCount(projector, 'no', 2);
  }
  await capture(projector, 'cloud-electronic-projector.png');
  await button(owner, '会议记录').click();
  owner.once('dialog', (dialog) => dialog.accept());
  await button(owner, '封存会议').click();
  await owner.getByText('已封存 · 当前会议为只读状态').waitFor();
  await editor.getByText('已封存 · 当前会议为只读状态').waitFor();
  await france.getByText('会议已封存。', { exact: true }).waitFor();
  await expectCount(projector, 'no', 2);
  assert.equal(await button(editor, '会议记录').count(), 0);
  await navigate(editor, '席位');
  assert.equal(await button(editor, '编辑名单').isDisabled(), true);
  await capture(owner, 'cloud-record-archived.png');
  const report = await download(owner, '下载 HTML');
  assert.match(report, /<h1>模拟联合国大会<\/h1>/);
  assert.match(report, /缺席 1/);
  assert.match(report, /<td>观察席<\/td><td>缺席<\/td>/);
  assert.match(report, /主发言名单/);
  assert.match(report, /有主持核心磋商/);
  assert.match(report, /会议资料/);
  assert.match(report, /会议议程\.pdf/);
  assert.match(report, /会场图\.png/);
  // 2 speaker lists + 3 rounds of 议程动议 + 1 round of 决议草案电子表决
  assert.equal((report.match(/<article>/g) ?? []).length, 6);
  assert.match(report, /已封存/);
  const ballots = await download(owner, '下载 CSV');
  assert.match(ballots, /"决议草案电子表决","1","电子记名表决"/);
  assert.match(ballots, /"法兰西共和国","反对"/);
  assert.match(ballots, /"墨西哥","弃权"/);
  const backupJson = await download(owner, '下载 JSON');
  const backup = JSON.parse(backupJson);
  assert.equal(backup.format, 'console-lite-cloud-backup');
  assert.equal(backup.meeting.title, committee);
  assert.ok(backup.meeting.files.some((file) => file.name === '会议议程.pdf'));
  owner.once('dialog', (dialog) => dialog.accept());
  await button(owner, '重新开放').click();
  await owner.getByText('会议已重新开放。').waitFor();
  await button(editor, '编辑名单').and(editor.locator('button:enabled')).waitFor();
  if (!controllerApplication) {
    await Promise.all([
      checkAdaptiveLayout(owner, '.workspace h1', '.view-nav button'),
      checkProjectionLayout(projector, '.projected-vote-progress', '.screen-footer'),
    ]);
  }

  const recovering = controllerApplication ? (await nativeDevice(origin)).page : await device();
  if (!controllerApplication) await recovering.goto(origin);
  await button(recovering.getByRole('group', { name: '委员会入口' }), '恢复管理').click();
  await recovering.getByLabel('委员会 ID').fill(meetingId);
  const recoveryField = recovering.getByLabel('恢复密钥', { exact: true });
  await recoveryField.fill(recoveryKey);
  await dropNextResponse(recovering, `/api/meetings/${meetingId}/recover`);
  await button(recovering.locator('.entry-form'), '恢复管理').click();
  await recovering.getByText('未收到恢复确认。请保留此窗口，连接恢复后在五分钟内重试。').waitFor();
  await capture(recovering, 'cloud-owner-recovery-retry.png', recoveryField);
  assert.equal((await sessionCookies(recovering)).some(({ name }) => name === 'console_grant'), false);
  await owner.getByText('此设备已失去会议访问权限。', { exact: true }).waitFor();
  assert.equal(await owner.getByLabel('委员会 ID').inputValue(), meetingId);
  await editor.getByText('此设备已失去会议访问权限。', { exact: true }).waitFor();
  await editor.getByLabel('委员会名').waitFor();
  await button(editor.getByRole('group', { name: '委员会入口' }), '恢复管理').click();
  assert.equal(await editor.getByLabel('委员会 ID').inputValue(), '');
  await button(recovering, '重试恢复').click();
  await recovering.getByRole('heading', { name: '保存恢复密钥' }).waitFor();
  assert.ok(await recoveryField.inputValue() !== recoveryKey);
  await recovering.getByText('已同步', { exact: true }).waitFor();
  await capture(recovering, 'cloud-owner-recovered.png', recoveryField);

  await button(recovering, '已保存').click();
  await button(recovering, '会议记录').click();
  await button(recovering, '永久删除会议').click();
  const confirmDeleteButton = button(recovering, '确认永久删除');
  assert.equal(await confirmDeleteButton.isDisabled(), true);
  const deleteConfirmField = recovering.getByLabel(new RegExp(`请输入委员会名称「${committee}」`));
  await deleteConfirmField.fill('错误的名称');
  assert.equal(await confirmDeleteButton.isDisabled(), true);
  await deleteConfirmField.fill(committee);
  assert.equal(await confirmDeleteButton.isDisabled(), false);
  await confirmDeleteButton.click();
  await recovering.getByText('会议已永久删除。', { exact: true }).waitFor();

  assert.equal(await owner.locator('vite-error-overlay').count(), 0);
  assert.deepEqual(problems, []);
  console.log(`Cloud ${controllerApplication ? 'desktop' : 'browser'} smoke passed over ${tls ? 'HTTPS' : 'HTTP'} (invites, roster conflicts, speaker lists, files, ballots, projection recovery, records, backup, owner recovery retry and delete).`);
} finally {
  await Promise.all(applications.splice(0).reverse().map((app) => app.close()));
  if (!browser && browserLaunch) {
    await browserLaunch.catch(() => {});
  }
  await browser?.close();
  await stopServer();
  await pool.end();
  await admin.query('delete from ' + schema + '.meetings').catch(() => {});
  await admin.query('drop schema if exists ' + schema + ' cascade');
  await admin.end();
  if (profiles) await rm(profiles, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
