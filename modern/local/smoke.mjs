import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { testPdf } from './test-pdf.mjs';
import { checkAdaptiveLayout, checkProjectionLayout } from '../common/layout-smoke.mjs';

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const executablePath = process.env.CONSOLE_LITE_BROWSER || (existsSync(edge) ? edge : undefined);
const url = new URL('../dist/local/Console-Lite-2-Local.html', import.meta.url).href;
// Fullscreen in a popup relies on the regular browser, not Chromium's reduced headless shell.
const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chromium' });
const context = await browser.newContext({ offline: true, viewport: { width: 1440, height: 900 } });
context.setDefaultTimeout(6_000);
const errors = [];
const remoteRequests = [];
context.on('page', (page) => {
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) errors.push(message.text());
  });
});
context.on('request', (request) => {
  if (/^(https?|wss?):/.test(request.url())) remoteRequests.push(request.url());
});

try {
  const operator = await context.newPage();
  await operator.goto(url);
  assert.match(await operator.title(), /本地会议演示/);
  const selectMode = (name) => operator.getByRole('navigation', { name: '会议控制' }).getByRole('button', { name, exact: true }).click();
  const publish = () => operator.getByRole('button', { name: '投影当前页面' }).click();
  const projectionAction = async (name) => {
    const menu = operator.locator('#projection-tools');
    if (!await menu.evaluate((details) => details.open)) await menu.locator('summary').click();
    await menu.getByRole('button', { name, exact: true }).click();
  };
  const connected = () => operator.locator('#connection').getByText('投影窗口已连接').waitFor({ state: 'attached' });

  await operator.getByRole('button', { name: '编辑', exact: true }).click();
  await operator.getByLabel('会议名称').fill('联合大会');
  await operator.getByLabel('副标题').fill('全体会议');
  await operator.getByRole('button', { name: '完成' }).click();
  const [projector] = await Promise.all([operator.waitForEvent('popup'), publish()]);
  const projection = projector.locator('#projection');
  await projection.getByRole('heading', { name: '联合大会' }).waitFor();
  await connected();
  await projector.getByRole('button', { name: '全屏' }).click();
  await projector.waitForFunction(() => Boolean(document.fullscreenElement));

  const screenshotPath = process.env.CONSOLE_LITE_QA_DIR;
  if (screenshotPath) await operator.screenshot({ path: `${screenshotPath}/console-desktop.png` });

  await selectMode('计时器');
  await operator.getByLabel('分钟', { exact: true }).fill('0');
  await operator.getByLabel('秒', { exact: true }).fill('4');
  await operator.getByRole('button', { name: '设定' }).click();
  await publish();
  const timer = projection.locator('.stage-time');
  await timer.getByText('00:04', { exact: true }).waitFor();
  await operator.getByRole('button', { name: '开始', exact: true }).click();
  await projectionAction('定格');
  const frozen = await timer.textContent();
  await projectionAction('黑屏');
  await projector.locator('#projection[data-mode="dark"]').waitFor();
  await operator.locator('#timer-reading').getByText('00:00', { exact: true }).waitFor();
  await projectionAction('取消黑屏');
  await timer.waitFor();
  assert.equal(await timer.textContent(), frozen);
  assert.notEqual(frozen, '00:00');
  await projectionAction('解除定格');
  await timer.getByText('00:00', { exact: true }).waitFor();
  await operator.locator('#timer-expired-notice').getByText(/计时结束/).waitFor();
  // 验证多独立计时器与搜索过滤
  await operator.getByRole('button', { name: /新建计时器/ }).click();
  await operator.getByLabel('计时标题').fill('自由磋商');
  await operator.getByLabel('搜索计时器').fill('自由');
  assert.equal(await operator.locator('#timer-list li').count(), 1);
  await operator.getByLabel('搜索计时器').fill('');
  assert.equal(await operator.locator('#timer-list li').count(), 2);
  await projector.evaluate(() => document.fullscreenElement && document.exitFullscreen());
  await checkProjectionLayout(projector, '.stage-time', '.stage-footer');
  if (screenshotPath) await projector.screenshot({ path: `${screenshotPath}/projector-timer.png` });

  await selectMode('发言名单');
  await operator.locator('#speech-settings summary').click();
  await operator.getByLabel('每位发言（秒）').fill('3');
  await operator.getByLabel('全组时长（分:秒 或 时:分:秒）').fill('00:06');
  await operator.getByRole('button', { name: '应用并重置计时' }).click();
  for (const name of ['第一代表团', '第二代表团']) {
    await operator.getByLabel('添加发言席位').fill(name);
    await operator.getByRole('button', { name: '添加', exact: true }).click();
  }
  await operator.getByRole('button', { name: '上移 第二代表团' }).click();
  await publish();
  await operator.getByRole('button', { name: '下一位并计时' }).click();
  await projection.locator('.stage-speaker-context strong').getByText('第二代表团').waitFor();
  await projection.locator('.stage-records').getByText('第一代表团', { exact: true }).waitFor();
  if (screenshotPath) await operator.screenshot({ path: `${screenshotPath}/console-speakers.png` });
  await operator.getByText('个人时间到。请选择下一位。').waitFor();
  await projection.locator('[data-speech-clock=total]').getByText('00:03', { exact: true }).waitFor();
  await operator.getByRole('button', { name: '下一位并计时' }).click();
  await projection.locator('.stage-speaker-context strong').getByText('第一代表团').waitFor();
  await operator.getByRole('button', { name: '暂停发言计时' }).click();
  assert.notEqual(await operator.locator('#speech-clocks [data-speech-clock=total]').textContent(), '00:06');
  // 验证多发言名单隔离（新建第二份名单并操作，不打断已投影的主发言名单）
  await operator.getByRole('button', { name: /新建发言名单/ }).click();
  await operator.getByLabel('名单名称').fill('自由辩论');
  await operator.getByRole('button', { name: '应用并重置计时' }).click();
  await operator.getByLabel('搜索发言名单').fill('自由');
  assert.equal(await operator.locator('#speaker-lists-picker li').count(), 1);
  await operator.getByLabel('搜索发言名单').fill('');
  await operator.getByRole('button', { name: '选择发言名单 主发言名单' }).click();
  await projection.locator('.stage-speaker-context strong').getByText('第一代表团').waitFor();

  await selectMode('席位');
  await operator.getByLabel('添加席位').fill('第一代表团');
  await operator.getByRole('button', { name: '添加', exact: true }).click();
  await operator.getByLabel('第一代表团 的出席状态').selectOption('voting');
  await operator.locator('#seat-editor summary').click();
  await operator.getByLabel('席位名单，每行一个').fill('第四代表团\n第一代表团\n第二代表团\n第三代表团');
  await operator.getByRole('button', { name: '按拼音排序', exact: true }).click();
  assert.equal((await operator.getByLabel('席位名单，每行一个').inputValue()).split('\n')[0], '第二代表团');
  await operator.getByLabel('席位名单，每行一个').fill('第一代表团\n第二代表团\n第三代表团\n第四代表团');
  await operator.getByRole('button', { name: '保存席位名单' }).click();
  // 在发言名单页验证拼音 Trie 补全与行内改名
  await selectMode('发言名单');
  const spInput = operator.getByLabel('添加发言席位');
  await spInput.fill('dsd');
  await operator.locator('#speaker-ac').getByText('第三代表团', { exact: true }).waitFor();
  await spInput.press('Tab');
  assert.equal(await spInput.inputValue(), '第三代表团');
  await spInput.fill('');
  await selectMode('席位');
  assert.equal(await operator.getByLabel('第一代表团 的出席状态').inputValue(), 'voting');
  await operator.getByLabel('第二代表团 的出席状态').selectOption('absent');
  await operator.getByRole('button', { name: '未点名设为出席' }).click();
  assert.equal(await operator.locator('#quorum .counter').textContent(), '3/4');
  await publish();
  await projection.getByRole('heading', { name: '点名结果' }).waitFor();
  assert.equal(await projection.locator('[data-choice=voting] strong').textContent(), '1');
  assert.equal(await projection.locator('[data-choice=absent] strong').textContent(), '1');

  await selectMode('投票');
  await operator.getByRole('button', { name: '新建表决', exact: true }).click();
  await operator.getByRole('textbox', { name: '表决议题' }).fill('审议动议');
  await operator.getByLabel('通过门槛').selectOption('voting-two-thirds');
  await operator.getByRole('button', { name: '创建表决', exact: true }).click();
  assert.equal(await operator.getByRole('button', { name: '投影当前页面' }).isDisabled(), true);
  await operator.getByRole('button', { name: '开始第 1 轮', exact: true }).click();
  assert.equal(await operator.getByLabel('第二代表团 的投票').count(), 0);
  await publish();
  await projection.getByRole('heading', { name: '审议动议' }).waitFor();
  await operator.getByRole('button', { name: '逐席计票', exact: true }).click();
  assert.equal(await operator.locator('#roll-call-seat').textContent(), '第一代表团');
  await operator.keyboard.press('1');
  assert.equal(await operator.locator('#roll-call-seat').textContent(), '第三代表团');
  await operator.keyboard.press('0');
  assert.equal(await operator.locator('#roll-call-seat').textContent(), '第四代表团');
  await operator.keyboard.press('3');
  await operator.getByText('已唱至名单末尾，还有 1 席未投，可继续逐席计票。').waitFor();
  operator.once('dialog', (dialog) => dialog.accept());
  await operator.getByRole('button', { name: '封票', exact: true }).click();
  await projection.getByText('第 1 轮 · 已封票 · 通过').waitFor();
  assert.equal(await operator.getByLabel('第一代表团 的投票').count(), 0);
  await operator.getByRole('button', { name: '补录上一轮', exact: true }).click();
  await operator.getByRole('button', { name: '逐席计票', exact: true }).click();
  assert.equal(await operator.locator('#roll-call-seat').textContent(), '第三代表团');
  if (screenshotPath) await operator.screenshot({ path: `${screenshotPath}/console-roll-call.png` });
  await operator.keyboard.press('2');
  await operator.getByText('出席席位已全部计票。').waitFor();
  assert.equal(await projection.locator('[data-choice=no] strong').textContent(), '0');
  assert.equal(await projection.locator('[data-choice=pending] strong').textContent(), '1');
  await publish();
  await projection.getByText('第 2 轮 · 进行中').waitFor();
  assert.equal(await projection.locator('[data-choice=yes] strong').textContent(), '1');
  assert.equal(await projection.locator('[data-choice=no] strong').textContent(), '1');
  assert.equal(await projection.locator('[data-choice=abstain] strong').textContent(), '1');
  assert.equal(await projection.locator('[data-choice=target] strong').textContent(), '2');
  operator.once('dialog', (dialog) => dialog.accept());
  await operator.getByRole('button', { name: '封票', exact: true }).click();
  await projection.getByText('第 2 轮 · 已封票 · 未通过').waitFor();
  await operator.getByLabel('轮次', { exact: true }).selectOption('1');
  assert.equal(await operator.locator('#vote-list [data-status=pending]').count(), 1);
  await operator.getByRole('button', { name: '按票态分组排序' }).click();
  assert.equal(await operator.locator('#vote-list li').first().getAttribute('data-status'), 'pending');
  await operator.getByRole('button', { name: '当前：按票态分组（未投→赞→反→弃）' }).click();
  assert.equal(await projection.locator('[data-choice=no] strong').textContent(), '1');
  const voteViewport = operator.viewportSize();
  await operator.setViewportSize({ width: 390, height: 844 });
  assert.equal(await operator.locator('.vote-workspace').evaluate((desk) => desk.scrollWidth <= desk.clientWidth + 1), true);
  if (screenshotPath) await operator.screenshot({ path: `${screenshotPath}/console-vote-narrow.png` });
  await operator.setViewportSize(voteViewport);
  await checkProjectionLayout(projector, '.stage-vote-progress', '.stage-footer');
  await operator.getByLabel('轮次', { exact: true }).selectOption('2');
  if (screenshotPath) await projector.screenshot({ path: `${screenshotPath}/projector-vote.png` });

  await selectMode('文件');
  assert.equal(await operator.getByRole('button', { name: '投影当前页面' }).isDisabled(), true);
  await operator.locator('#stage-files').setInputFiles({
    name: '主席台.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/av07pEAAAAASUVORK5CYII=', 'base64'),
  });
  await projectionAction('投影预览');
  await operator.locator('#preview img').waitFor();
  await operator.getByRole('button', { name: '关闭预览' }).click();
  await publish();
  await projection.getByRole('img', { name: '主席台.png' }).waitFor();
  await projector.waitForFunction(() => document.querySelector('#projection img')?.naturalWidth > 0);
  // 文件头合法但图像无法解码，不应覆盖原件或中断当前放映。
  await operator.getByRole('button', { name: '替换 主席台.png' }).click();
  await operator.locator('#replace-file-input').setInputFiles({
    name: '损坏.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
  });
  await operator.getByText('替换文件内容无效或已损坏。').waitFor();
  const [originalImage] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '保存 主席台.png' }).click(),
  ]);
  assert.ok((await readFile(await originalImage.path())).length > 8);
  assert.ok(await projection.getByRole('img', { name: '主席台.png' }).evaluate((image) => image.naturalWidth > 0));

  await operator.locator('#stage-files').setInputFiles({ name: '委员会资料.pdf', mimeType: 'application/pdf', buffer: testPdf() });
  const pdfPage = (container, page) => container.getByRole('img', { name: `委员会资料.pdf 第 ${page} 页` });
  await operator.getByText('第 1 / 2 页', { exact: true }).waitFor();
  await projection.getByRole('img', { name: '主席台.png' }).waitFor();
  await publish();
  await pdfPage(projection, 1).waitFor();
  await operator.keyboard.press('PageDown');
  await pdfPage(projection, 2).waitFor();
  const pixel = await pdfPage(projection, 2).evaluate(async (image) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.drawImage(image, image.naturalWidth * .15, image.naturalHeight * .25, 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  });
  assert.ok(pixel[0] > 150 && pixel[1] < 80 && pixel[2] < 70, 'the second page actually rendered its red content');
  if (screenshotPath) await projector.screenshot({ path: `${screenshotPath}/projector-pdf.png` });
  await projectionAction('定格');
  await operator.getByRole('button', { name: '上一页' }).click();
  await operator.getByText('第 1 / 2 页', { exact: true }).waitFor();
  await pdfPage(projection, 2).waitFor();
  await projectionAction('解除定格');
  await pdfPage(projection, 1).waitFor();
  await operator.getByRole('button', { name: '预览 主席台.png' }).click();
  await pdfPage(projection, 1).waitFor();
  // 验证 Markdown 安全放映、滚屏同步、原地覆盖替换与原文件保存
  const mdV1 = Buffer.from('# 本地决议 1.0\n\n<script>window.__localXss=1</script>\n\n' + '条款说明正文段落。\n\n'.repeat(40), 'utf8');
  await operator.locator('#stage-files').setInputFiles({ name: '本地草案.md', mimeType: 'text/markdown', buffer: mdV1 });
  await operator.locator('#file-md-preview h1').getByText('本地决议 1.0', { exact: true }).waitFor();
  await publish();
  await projection.locator('.stage-file-markdown h1').getByText('本地决议 1.0', { exact: true }).waitFor();
  assert.equal(await projector.evaluate(() => Boolean(window.__localXss)), false);
  await operator.getByRole('button', { name: '下一屏' }).click();
  await projector.waitForFunction(() => (document.querySelector('#projection .stage-file-markdown')?.scrollTop ?? 0) > 0);
  const mdV2 = Buffer.from('# 本地决议 2.0\n\n已更新的正文。', 'utf8');
  await operator.getByRole('button', { name: '替换 本地草案.md' }).click();
  await operator.locator('#replace-file-input').setInputFiles({ name: '本地草案-v2.md', mimeType: 'text/markdown', buffer: mdV2 });
  await projection.locator('.stage-file-markdown h1').getByText('本地决议 2.0', { exact: true }).waitFor();
  const [savedMd] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '保存 本地草案.md' }).click(),
  ]);
  assert.match(await readFile(await savedMd.path(), 'utf8'), /本地决议 2\.0/);
  await operator.locator('#stage-files').setInputFiles({
    name: '伪造文档.pdf', mimeType: 'application/pdf', buffer: Buffer.from('NOT_A_PDF'),
  });
  await operator.getByText('请选择有效的 PDF、Markdown (.md) 或支持的图片格式。').waitFor();
  assert.equal(await operator.locator('#stage-file-list li').count(), 3);
  await projectionAction('清除投影');
  await projection.getByText('Console Lite 2', { exact: true }).waitFor();
  await selectMode('投票');
  await publish();
  await projection.getByRole('heading', { name: '审议动议' }).waitFor();

  await operator.locator('#browser-files summary').click();
  const [download] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '导出会议' }).click(),
  ]);
  const meeting = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(meeting.version, 4);
  assert.equal(meeting.title, '联合大会');
  assert.equal(meeting.timers.length, 2);
  assert.equal(meeting.speakerLists.length, 2);
  assert.equal(meeting.currentSpeaker, '第一代表团');
  assert.equal(meeting.speech.current.deadline, null);
  assert.equal(meeting.speech.total.duration, 6);
  assert.equal(meeting.votes[0].rounds[0].records[0].status, 'yes');
  assert.equal(meeting.votes[0].rounds[1].closed, true);
  assert.equal(meeting.votes[0].rule, 'voting-two-thirds');

  // 验证本地版单轮 CSV、整场逐席 CSV 与严格 CSP 离线 HTML 会议记录导出
  const [roundCsvDownload] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '导出本轮 CSV' }).click(),
  ]);
  const roundCsvText = await readFile(await roundCsvDownload.path(), 'utf8');
  assert.ok(roundCsvText.startsWith('\uFEFF'), '单轮 CSV 须包含 UTF-8 BOM');
  assert.match(roundCsvText, /"审议动议"/);

  await operator.locator('#browser-files summary').click();
  const [allCsvDownload] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '导出表决 (CSV)' }).click(),
  ]);
  const allCsvText = await readFile(await allCsvDownload.path(), 'utf8');
  assert.ok(allCsvText.startsWith('\uFEFF'), '整场 CSV 须包含 UTF-8 BOM');
  assert.match(allCsvText, /"联合大会"/);

  await operator.locator('#browser-files summary').click();
  const [recordHtmlDownload] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '导出记录 (HTML)' }).click(),
  ]);
  const recordHtmlText = await readFile(await recordHtmlDownload.path(), 'utf8');
  assert.match(recordHtmlText, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.match(recordHtmlText, /联合大会/);
  assert.match(recordHtmlText, /审议动议/);

  const fileInput = operator.locator('#import-file');
  await fileInput.setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await operator.getByText('无法导入会议，请选择本地版导出的 JSON 文件。').waitFor();
  assert.equal(await operator.locator('#vote-name').textContent(), '审议动议');
  // 验证第 60 个 UTF-16 码元处为 emoji 代理对时按码点安全截断，不产生孤立代理下载名
  const emojiTitle = 'A'.repeat(59) + '🎉';
  operator.once('dialog', (dialog) => dialog.accept());
  await fileInput.setInputFiles({
    name: 'emoji-meeting.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...meeting, title: emojiTitle })),
  });
  await operator.getByText('已导入会议').waitFor();
  await operator.locator('#browser-files summary').click();
  const [emojiHtmlDownload] = await Promise.all([
    operator.waitForEvent('download'),
    operator.getByRole('button', { name: '导出记录 (HTML)' }).click(),
  ]);
  const emojiFilename = emojiHtmlDownload.suggestedFilename();
  assert.equal(emojiFilename, `${emojiTitle}-会议记录.html`);
  assert.equal(emojiFilename.isWellFormed(), true, '导出文件名不应包含孤立 UTF-16 代理码元');
  operator.once('dialog', (dialog) => dialog.accept());
  await fileInput.setInputFiles({
    name: 'meeting.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...meeting, title: '复会记录' })),
  });
  await operator.getByText('已导入会议').waitFor();
  await selectMode('文件');
  await operator.locator('#stage-file-list li.empty').getByText('无文件', { exact: true }).waitFor();
  await operator.reload();
  await operator.getByRole('heading', { name: '复会记录' }).waitFor();
  await connected();
  await projection.getByRole('heading', { name: '审议动议' }).waitFor();
  await publish();
  await projection.getByRole('heading', { name: '复会记录' }).waitFor();
  await projector.close();
  const [reopened] = await Promise.all([
    operator.waitForEvent('popup'),
    operator.locator('#open-projector').click(),
  ]);
  await reopened.locator('#projection').getByRole('heading', { name: '复会记录' }).waitFor();

  await operator.setViewportSize({ width: 390, height: 844 });
  await selectMode('发言名单');
  await operator.locator('#speech-settings summary').click();
  if (screenshotPath) await operator.screenshot({ path: `${screenshotPath}/console-mobile.png` });
  assert.equal(await operator.evaluate(() => document.documentElement.scrollWidth), 390);
  await checkAdaptiveLayout(operator, '#editor-label', '.action-bar button');
  assert.deepEqual(errors, []);
  assert.deepEqual(remoteRequests, []);
  console.log('Local conference smoke passed (offline file://, projector windows, timer, linked clocks, attendance, roll call, PDF page sync, images, JSON, reload).');
} finally {
  await browser.close();
}
