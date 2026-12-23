import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import { testPdf } from '../local/test-pdf.mjs';
import { checkNativeResize } from '../common/layout-smoke.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const packaged = process.env.CONSOLE_LITE_DESKTOP_EXECUTABLE;
const executablePath = packaged || createRequire(import.meta.url)('electron');
const temp = await realpath(tmpdir());
const testRoot = await mkdtemp(join(temp, 'console-lite-desktop-test-'));
assert.equal(dirname(await realpath(testRoot)), temp);
const archive = join(testRoot, '示例委员会.clmeeting');
const badFile = join(testRoot, '未完成.clmeeting');
const profile = join(testRoot, 'profile');
const fresh = join(testRoot, 'fresh');
const evidence = process.env.CONSOLE_LITE_QA_DIR;
const messages = [];
const requests = [];
let currentStep = 'init';
let application;

function step(label) {
  currentStep = label;
  console.log(`[desktop-smoke] ${label}`);
}

async function launch(userData) {
  await mkdir(userData, { recursive: true });
  application = await _electron.launch({
    executablePath, args: [...(packaged ? [] : [here]), `--user-data-dir=${userData}`], timeout: 40_000,
  });
  await application.evaluate(({ dialog }) => {
    const dialogs = [];
    globalThis.__smokeNativeDialogs = dialogs;
    dialog.showErrorBox = (title, content) => {
      const entry = { kind: 'errorBox', message: String(title ?? ''), detail: String(content ?? '') };
      dialogs.push(entry);
      console.error(`[desktop-smoke] unexpected native errorBox: ${JSON.stringify(entry)}`);
    };
  });
  const context = application.context();
  context.on('request', (request) => {
    if (/^(https?|wss?):/.test(request.url())) requests.push(request.url());
  });
  const observe = (page) => {
    page.on('pageerror', (error) => messages.push(error.message));
    page.on('console', (message) => {
      if (['warning', 'error'].includes(message.type())) messages.push(message.text());
    });
  };
  context.on('page', observe);
  const page = await application.firstWindow();
  if (context.pages().includes(page)) observe(page);
  page.setDefaultTimeout(12_000);
  await page.locator('.view').waitFor();
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const actual = await application.evaluate(({ app }) => app.getPath('userData'));
  assert.equal(await realpath(actual), await realpath(userData));
  return page;
}

function menu(id) {
  return application.evaluate(({ Menu, BrowserWindow }, id) => {
    const item = Menu.getApplicationMenu().getMenuItemById(id);
    item.click(item, BrowserWindow.getFocusedWindow());
  }, `document-${id}`);
}

async function chooseFile(action, path) {
  // Exercise the normal menu and persistence handlers with a known OS dialog result.
  await application.evaluate(({ dialog }, { action, path }) => {
    if (action === 'open' || action === 'import-legacy-tar') dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    else dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, { action, path });
  await menu(action);
}

async function shutdown({ expectNoDialogs = true } = {}) {
  const app = application;
  application = null;
  if (!app) return;
  let dialogs = [];
  try {
    dialogs = await Promise.race([
      app.evaluate(({ dialog }) => {
        const list = globalThis.__smokeNativeDialogs ?? [];
        // 仅在退出阶段拦截 showMessageBox，避免干扰业务流程中 window.confirm() 的 Playwright dialog 事件。
        dialog.showMessageBox = async (_winOrOpts, maybeOpts) => {
          const opts = maybeOpts ?? _winOrOpts ?? {};
          const entry = { kind: 'messageBox', message: String(opts.message ?? ''), detail: String(opts.detail ?? '') };
          list.push(entry);
          console.error(`[desktop-smoke] unexpected shutdown dialog: ${JSON.stringify(entry)}`);
          return { response: typeof opts.cancelId === 'number' ? opts.cancelId : 0, checkboxChecked: false };
        };
        return list;
      }),
      new Promise((resolve) => setTimeout(() => resolve([]), 3_000)),
    ]);
  } catch {
    // 忽略窗口已退出导致的读取失败。
  }
  const proc = app.process();
  let timer;
  try {
    await Promise.race([
      app.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Electron shutdown timed out after 25s at step "${currentStep}" (dialogs=${JSON.stringify(dialogs)})`));
        }, 25_000);
      }),
    ]);
  } catch (error) {
    try { proc?.kill('SIGKILL'); } catch {}
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (expectNoDialogs && dialogs.length > 0) {
    throw new Error(`Unexpected native dialog(s) at step "${currentStep}": ${JSON.stringify(dialogs)}`);
  }
}

async function capture(page, name) {
  if (!evidence) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, name), scale: 'css' });
}

async function presentationFiles() {
  const pdf = join(testRoot, '会议议程.pdf');
  await writeFile(pdf, testPdf());
  const files = [pdf];
  const width = 2048;
  const headerSize = 54;
  const image = Buffer.alloc(headerSize + width * width * 4);
  image.write('BM');
  image.writeUInt32LE(image.length, 2);
  image.writeUInt32LE(headerSize, 10);
  image.writeUInt32LE(40, 14);
  image.writeInt32LE(width, 18);
  image.writeInt32LE(width, 22);
  image.writeUInt16LE(1, 26);
  image.writeUInt16LE(32, 28);
  image.writeUInt32LE(image.length - headerSize, 34);
  for (let index = 1; index <= 4; index += 1) {
    const path = join(testRoot, `会场图表 ${index}.bmp`);
    randomFillSync(image, headerSize);
    await writeFile(path, image);
    files.push(path);
  }
  return files;
}

function mode(page, name) {
  return page.getByRole('navigation', { name: '会议控制' }).getByRole('button', { name, exact: true }).click();
}

async function publish(page) {
  const [, stage] = await Promise.all([
    page.getByRole('button', { name: '投影当前页面' }).click(),
    application.waitForEvent('window'),
  ]);
  stage.setDefaultTimeout(12_000);
  return stage;
}

try {
  await writeFile(badFile, '{}');
  if (evidence) await mkdir(evidence, { recursive: true });
  step('launch profile');
  let page = await launch(profile);
  await menu('new');
  await page.getByLabel('会议名称').fill('示例委员会');
  await page.getByLabel('副标题').fill('第一次会议');
  await page.getByRole('button', { name: '完成' }).click();
  await page.getByRole('heading', { name: '示例委员会' }).waitFor();
  await checkNativeResize(application, page, '#editor-label');
  await capture(page, 'desktop-home.png');

  step('seats and speakers');
  await mode(page, '席位');
  for (const name of ['法国', '巴西', '墨西哥']) {
    await page.getByLabel('添加席位', { exact: true }).fill(name);
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await page.getByRole('button', { name: `${name} 点名` }).click();
  }
  assert.equal(await page.locator('#quorum .counter').textContent(), '3/3');
  await mode(page, '发言名单');
  for (const name of ['法国', '巴西', '墨西哥']) {
    await page.getByLabel('添加发言席位').fill(name);
    await page.getByRole('button', { name: '添加', exact: true }).click();
  }
  await page.getByRole('button', { name: '下一位并计时' }).click();
  await page.getByRole('button', { name: '暂停发言计时' }).click();
  assert.equal(await page.locator('#speaker-list .bold strong').textContent(), '法国');
  await capture(page, 'desktop-speakers.png');

  step('vote and seal');
  await mode(page, '投票');
  await page.getByRole('button', { name: '新建表决', exact: true }).click();
  await page.getByRole('textbox', { name: '表决议题' }).fill('议程表决');
  await page.getByRole('button', { name: '创建表决', exact: true }).click();
  await page.getByRole('button', { name: '开始第 1 轮', exact: true }).click();
  await page.getByRole('button', { name: '逐席计票' }).click();
  await capture(page, 'desktop-roll-call.png');
  await page.keyboard.press('1');
  await page.keyboard.press('2');
  await page.keyboard.press('3');
  await page.getByText('出席席位已全部计票。').waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '封票', exact: true }).click();
  await page.locator('#vote-round-state').getByText('已封票 · 未通过', { exact: true }).waitFor();
  await capture(page, 'desktop-sealed-vote.png');
  await page.getByRole('button', { name: '重新表决', exact: true }).click();
  assert.equal(await page.getByLabel('法国 的投票').inputValue(), 'pending');
  await page.getByLabel('法国 的投票').selectOption('no');

  await page.getByRole('button', { name: '新建表决', exact: true }).click();
  await page.getByRole('textbox', { name: '表决议题' }).fill('决议草案');
  await page.getByRole('button', { name: '创建表决', exact: true }).click();
  await page.getByRole('list', { name: '表决议题' }).getByRole('button', { name: '议程表决', exact: true }).click();

  step('timer projection and fullscreen');
  await mode(page, '计时器');
  const stage = await publish(page);
  await stage.locator('#projection .stage-time').getByText('01:30', { exact: true }).waitFor();
  assert.equal(await stage.evaluate(() => document.querySelector('#projection').offsetWidth), await stage.evaluate(() => innerWidth));
  await capture(stage, 'desktop-timer.png');
  await stage.getByRole('button', { name: '全屏' }).click();
  await stage.locator('#projector-controls').waitFor({ state: 'hidden' });
  await stage.keyboard.press('F11');
  await stage.locator('#projector-controls').waitFor();

  step('64 MiB files and save');
  await mode(page, '文件');
  await page.locator('#stage-files').setInputFiles(await presentationFiles());
  await page.getByText('第 1 / 2 页', { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByRole('button', { name: '投影当前页面' }).click();
  await stage.getByRole('img', { name: '会议议程.pdf 第 1 页' }).waitFor();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await stage.getByRole('img', { name: '会议议程.pdf 第 2 页' }).waitFor();
  await capture(stage, 'desktop-pdf.png');
  await chooseFile('save', archive);
  const saving = page.locator('#document-progress').getByText('正在保存会议…', { exact: true });
  await saving.waitFor();
  await capture(page, 'desktop-saving-meeting.png');
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await stage.getByRole('img', { name: '会议议程.pdf 第 1 页' }).waitFor();
  assert.equal(await saving.isVisible(), true, 'PDF page changes reach the projection during the save.');

  await mode(page, '首页');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('副标题').fill('保存期间的现场笔记');
  await page.getByRole('button', { name: '完成' }).click();
  // 64 MiB 归档写盘在慢速 CI（尤其 Intel Mac）可能逼近默认 12s，仅对大文件保存/读取显式放宽。
  await page.getByText('已保存 示例委员会.clmeeting。还有更改待保存。', { exact: true }).waitFor({ timeout: 30_000 });
  await capture(page, 'desktop-save-later-edits.png');
  assert.ok((await stat(archive)).size >= 64 * 1024 * 1024);
  step('shutdown after save');
  await shutdown();
  step('relaunch profile and verify recovery');
  page = await launch(profile);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await page.getByLabel('副标题').inputValue(), '保存期间的现场笔记');
  await page.getByRole('button', { name: '完成' }).click();
  step('shutdown profile before fresh open');
  await shutdown();

  step('launch fresh and open archive');
  page = await launch(fresh);
  await chooseFile('open', archive);
  await page.getByText('已打开 示例委员会.clmeeting', { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator('#stage-file-list li').count(), 5);
  const reopenedStage = await publish(page);
  await reopenedStage.getByRole('img', { name: '会议议程.pdf 第 2 页' }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator('#quorum .counter').textContent(), '3/3');
  await mode(page, '首页');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await page.getByLabel('副标题').inputValue(), '第一次会议');
  await page.getByRole('button', { name: '完成' }).click();
  step('verify reopened vote history');
  await mode(page, '投票');
  assert.equal(await page.getByLabel('法国 的投票').inputValue(), 'no');
  await page.getByLabel('轮次', { exact: true }).selectOption('1');
  assert.equal(await page.getByLabel('法国 的投票').count(), 0);
  const records = page.getByRole('list', { name: '逐席结果' }).getByRole('listitem');
  assert.deepEqual(await records.evaluateAll((rows) => rows.map(row => row.dataset.status)), ['yes', 'no', 'abstain']);
  await capture(page, 'desktop-vote-history.png');
  await page.getByRole('button', { name: '投影当前页面' }).click();
  await reopenedStage.getByText('第 1 轮 · 已封票 · 未通过').waitFor();
  await capture(reopenedStage, 'desktop-sealed-projection.png');
  await chooseFile('open', badFile);
  await page.getByText('请选择由 Console Lite 本地版导出的会议文件', { exact: true }).waitFor();
  assert.equal(await page.locator('#vote-name').textContent(), '议程表决');

  step('export html/csv records');
  // 验证桌面端新增「导出会议记录 (HTML)」「导出表决记录 (CSV)」菜单、取消对话与「导出本轮 CSV」IPC 闭环
  const canceledHtmlPath = join(testRoot, '已取消的会议记录.html');
  const recordHtmlPath = join(testRoot, '桌面会议记录.html');
  const ballotsCsvBase = join(testRoot, '整场表决');
  const ballotsCsvPath = `${ballotsCsvBase}.csv`;
  const roundCsvPath = join(testRoot, '单轮表决.csv');
  // 通过单次递增 mock 严格验证：第 1 次取消不落盘，第 2 次确认才写入（避免覆盖 mock 引发竞态）
  await application.evaluate(({ dialog }, { canceledPath, targetPath }) => {
    const state = { calls: 0, defaultPaths: [] };
    globalThis.__smokeSaveDialogState = state;
    dialog.showSaveDialog = async (_win, options) => {
      state.calls += 1;
      state.defaultPaths.push(options?.defaultPath ?? '');
      if (state.calls === 1) return { canceled: true, filePath: canceledPath };
      return { canceled: false, filePath: targetPath };
    };
  }, { canceledPath: canceledHtmlPath, targetPath: recordHtmlPath });
  await menu('export-record-html');
  await menu('export-record-html');
  await page.getByText('已导出会议记录 (HTML)', { exact: true }).waitFor();
  const htmlDialogState = await application.evaluate(() => {
    const state = globalThis.__smokeSaveDialogState;
    delete globalThis.__smokeSaveDialogState;
    return state;
  });
  assert.equal(htmlDialogState.calls, 2, '取消后再导出应恰好触发 2 次保存对话框');
  assert.deepEqual(htmlDialogState.defaultPaths, ['示例委员会-会议记录.html', '示例委员会-会议记录.html']);
  await assert.rejects(() => stat(canceledHtmlPath), { code: 'ENOENT' });
  const recordHtml = await readFile(recordHtmlPath, 'utf8');
  assert.match(recordHtml, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.match(recordHtml, /示例委员会/);
  assert.match(recordHtml, /议程表决/);
  assert.match(recordHtml, /<td>会议议程\.pdf<\/td><td>PDF<\/td><td>2 页<\/td>/);

  // 故意不传 .csv 后缀，验证主进程 document:export-text 自动补全后缀与默认文件名
  await application.evaluate(({ dialog }, target) => {
    const defaultPaths = [];
    globalThis.__smokeSaveDefaultPaths = defaultPaths;
    dialog.showSaveDialog = async (_win, options) => {
      defaultPaths.push(options?.defaultPath ?? '');
      return { canceled: false, filePath: target };
    };
  }, ballotsCsvBase);
  await menu('export-ballots-csv');
  await page.getByText('已导出表决记录 (CSV)', { exact: true }).waitFor();
  const ballotsCsv = await readFile(ballotsCsvPath, 'utf8');
  assert.ok(ballotsCsv.startsWith('\uFEFF'), '桌面端整场 CSV 须包含 UTF-8 BOM');
  assert.match(ballotsCsv, /"示例委员会","议程表决","1"/);
  assert.match(ballotsCsv, /"法国","赞成"/);

  await application.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async (_win, options) => {
      globalThis.__smokeSaveDefaultPaths.push(options?.defaultPath ?? '');
      return { canceled: false, filePath: target };
    };
  }, roundCsvPath);
  await page.getByRole('button', { name: '导出本轮 CSV' }).click();
  await page.getByText('已导出第 1 轮表决记录 (CSV)', { exact: true }).waitFor();
  const csvDefaultPaths = await application.evaluate(() => {
    const paths = globalThis.__smokeSaveDefaultPaths;
    delete globalThis.__smokeSaveDefaultPaths;
    return paths;
  });
  assert.deepEqual(csvDefaultPaths, ['示例委员会-表决记录.csv', '示例委员会-第1轮.csv']);
  const roundCsv = await readFile(roundCsvPath, 'utf8');
  assert.ok(roundCsv.startsWith('\uFEFF'), '桌面端单轮 CSV 须包含 UTF-8 BOM');
  assert.match(roundCsv, /"墨西哥","弃权"/);

  step('import legacy tar and export markdown');
  // 验证通过桌面「文件 -> 导入旧版归档 (.tar)」导入真实 LevelDB + Markdown 附件
  const enc = new TextEncoder();
  const varint32 = (n) => {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v > 0) b |= 0x80; out.push(b); } while (v > 0);
    return out;
  };
  const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const makeWal = (pairs) => {
    const body = [...u32(1), ...u32(0), ...u32(pairs.length)];
    for (const [k, val] of pairs) {
      const kb = enc.encode(k);
      const vb = enc.encode(JSON.stringify(val));
      body.push(1, ...varint32(kb.length), ...kb, ...varint32(vb.length), ...vb);
    }
    return new Uint8Array([0, 0, 0, 0, body.length & 0xff, (body.length >>> 8) & 0xff, 1, ...body]);
  };
  const makeTar = (entries) => {
    const parts = [];
    for (const { name, data } of entries) {
      const h = new Uint8Array(512);
      h.set(enc.encode(name).subarray(0, 100), 0);
      h.set(enc.encode('0000644\0'), 100);
      h.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
      h.set(enc.encode('        '), 148);
      h[156] = 48;
      h.set(enc.encode('ustar\0'), 257);
      let s = 0;
      for (let i = 0; i < 512; ++i) s += h[i];
      h.set(enc.encode(`${s.toString(8).padStart(6, '0')}\0 `), 148);
      parts.push(h);
      if (data.length) {
        parts.push(data);
        const pad = (512 - (data.length % 512)) % 512;
        if (pad) parts.push(new Uint8Array(pad));
      }
    }
    parts.push(new Uint8Array(1024));
    return Buffer.concat(parts);
  };
  const legacyTarPath = join(testRoot, 'clexport.2019-10-01.tar');
  await writeFile(legacyTarPath, makeTar([
    { name: 'storage/main.db/000001.log', data: makeWal([['list', [{ id: 'old1', name: '旧版安理会' }]]]) },
    {
      name: 'storage/old1.db/000001.log',
      data: makeWal([
        ['seats', [{ name: '中国', present: true }, { name: '法国', present: true }]],
        ['timers', [{ id: 'tm1', name: '核心磋商', type: 'standalone' }]],
        ['timer:tm1', 240],
        ['timer:tm1:left', 120],
        ['lists', [{ id: 'ls1', name: '旧发言名单' }]],
        ['list:ls1:seats', [{ name: '中国', uid: '1' }]],
        ['list:ls1:ptr', 0],
        ['votes', []],
        ['files', [{ id: 'fmd', name: '旧版草案.md', type: 'text/markdown' }]],
      ]),
    },
    { name: 'storage/old1.files/fmd', data: enc.encode('# 旧版草案\n已从 LevelDB 无损导入') },
  ]));
  await chooseFile('import-legacy-tar', legacyTarPath);
  await page.getByRole('heading', { name: '旧版安理会' }).waitFor();
  assert.equal(await page.locator('#quorum .counter').textContent(), '2/2');
  step('verify legacy markdown preview and export');
  await mode(page, '文件');
  await page.locator('#file-md-preview h1').getByText('旧版草案', { exact: true }).waitFor();
  // 验证原文件另存到磁盘
  const exportedMdPath = join(testRoot, '导出的旧版草案.md');
  await application.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, exportedMdPath);
  await page.getByRole('button', { name: '保存 旧版草案.md' }).click();
  await page.getByText('已保存 旧版草案.md', { exact: true }).waitFor();
  assert.ok((await stat(exportedMdPath)).size > 10);

  assert.deepEqual(requests, []);
  assert.deepEqual(messages, []);
  if (packaged) {
    step('shutdown before fuse probe');
    await shutdown();
    step('fuse probe');
    const fuseProfile = join(testRoot, 'fuse-probe');
    await mkdir(fuseProfile, { recursive: true });
    await new Promise((resolveProbe, rejectProbe) => {
      const child = spawn(packaged, [
        `--user-data-dir=${fuseProfile}`,
        '-e',
        'process.stdout.write("RUN_AS_NODE_ACTIVE"); process.exit(42);',
      ], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let settled = false;
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      const timer = setTimeout(() => {
        if (!settled) child.kill();
      }, 1500);
      child.on('error', (error) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          rejectProbe(error);
        }
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        try {
          assert.equal(stdout.includes('RUN_AS_NODE_ACTIVE'), false, 'ELECTRON_RUN_AS_NODE must be disabled by Electron fuses.');
          assert.notEqual(code, 42, 'Packaged executable must not run arbitrary Node scripts.');
          resolveProbe();
        } catch (error) {
          rejectProbe(error);
        }
      });
    });
  }
  console.log('Desktop smoke passed (64 MiB save, live PDF, recovery of edits during save, fullscreen and ballots).');
} finally {
  if (application) await shutdown({ expectNoDialogs: false });
  await rm(testRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
