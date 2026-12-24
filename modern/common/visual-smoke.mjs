import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pixelmatch from 'pixelmatch';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const modernRoot = resolve(here, '..');
const defaultBaselineDir = join(here, 'visual-baselines');
const platformBaselineDir = join(defaultBaselineDir, process.platform);
const baselineDir = process.env.CONSOLE_LITE_VISUAL_BASELINE_DIR
  ? resolve(modernRoot, process.env.CONSOLE_LITE_VISUAL_BASELINE_DIR)
  : (existsSync(platformBaselineDir) ? platformBaselineDir : defaultBaselineDir);
const update = process.argv.includes('--update');
const diffDir = process.env.CONSOLE_LITE_VISUAL_DIFF_DIR || join(modernRoot, 'dist', 'visual-diffs');
const rawThreshold = process.env.CONSOLE_LITE_VISUAL_THRESHOLD ?? '0.005';
const maxDiffRatio = Number(rawThreshold);
assert.ok(
  rawThreshold.trim() !== '' && Number.isFinite(maxDiffRatio) && maxDiffRatio >= 0 && maxDiffRatio <= 1,
  `Invalid CONSOLE_LITE_VISUAL_THRESHOLD: ${rawThreshold} (expected number between 0 and 1).`,
);

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const preferred = process.env.CONSOLE_LITE_BROWSER?.trim();
const executablePath = preferred || (process.platform === 'win32' && existsSync(edge) ? edge : undefined);
const localHtml = resolve(modernRoot, 'dist/local/Console-Lite-2-Local.html');
assert.ok(existsSync(localHtml), 'Run npm run build:local before npm run test:visual.');

const localUrl = new URL('../dist/local/Console-Lite-2-Local.html', import.meta.url).href;

/**
 * 对当前页面截图并与基准 PNG 做像素级差异比对（--update 模式下刷新基准图）。
 */
async function checkSnapshot(page, name) {
  await mkdir(baselineDir, { recursive: true });
  const actualBuf = await page.screenshot({ animations: 'disabled', timeout: 15_000 });
  const baselinePath = join(baselineDir, `${name}.png`);

  if (update || !existsSync(baselinePath)) {
    if (!update && process.env.CI) {
      throw new Error(`Missing visual baseline in CI: ${baselinePath}. Run npm run test:visual:update locally.`);
    }
    await writeFile(baselinePath, actualBuf);
    console.log(`[UPDATED] visual baseline: ${name}.png`);
    return;
  }

  const expected = PNG.sync.read(await readFile(baselinePath));
  const actual = PNG.sync.read(actualBuf);
  assert.equal(actual.width, expected.width, `[${name}] width mismatch: ${actual.width} !== ${expected.width}`);
  assert.equal(actual.height, expected.height, `[${name}] height mismatch: ${actual.height} !== ${expected.height}`);

  const diff = new PNG({ width: expected.width, height: expected.height });
  const mismatched = pixelmatch(expected.data, actual.data, diff.data, expected.width, expected.height, {
    threshold: 0.1,
  });
  const ratio = mismatched / (expected.width * expected.height);

  if (ratio > maxDiffRatio) {
    await mkdir(diffDir, { recursive: true });
    await writeFile(join(diffDir, `${name}-actual.png`), actualBuf);
    await writeFile(join(diffDir, `${name}-diff.png`), PNG.sync.write(diff));
    throw new Error(`[${name}] visual regression: ${(ratio * 100).toFixed(3)}% pixels differ (limit ${(maxDiffRatio * 100).toFixed(3)}%). Diff saved to ${diffDir}.`);
  }
  console.log(`[PASS] visual snapshot ${name}.png (diff ${(ratio * 100).toFixed(3)}%)`);
}

const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chromium' });
try {
  const context = await browser.newContext({
    offline: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(localUrl);
  await page.evaluate(() => document.fonts.ready);

  const selectMode = (label) => page.getByRole('navigation', { name: '会议控制' }).getByRole('button', { name: label, exact: true }).click();

  // 1. 主席台首页（固定内容保证像素确定性）
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('会议名称').fill('安全理事会');
  await page.getByLabel('副标题').fill('第 1 次全体会议');
  await page.getByRole('button', { name: '完成' }).click();
  await page.evaluate(() => document.fonts.ready);
  await checkSnapshot(page, 'local-home-1280x800');

  // 2. 席位点名页面
  await selectMode('席位');
  await page.locator('#seat-editor summary').click();
  await page.getByLabel('席位名单，每行一个').fill('中国\n法国\n英国');
  await page.getByRole('button', { name: '保存席位名单' }).click();
  await page.getByLabel('中国 的出席状态').selectOption('present');
  await page.getByLabel('法国 的出席状态').selectOption('voting');
  await page.evaluate(() => document.fonts.ready);
  await checkSnapshot(page, 'local-seats-1280x800');

  // 3. 计时器页面（静态未启动，时间完全确定）
  await selectMode('计时器');
  await page.getByLabel('分钟', { exact: true }).fill('2');
  await page.getByLabel('秒', { exact: true }).fill('0');
  await page.getByRole('button', { name: '设定', exact: true }).click();
  await page.evaluate(() => document.fonts.ready);
  await checkSnapshot(page, 'local-timer-1280x800');

  // 4. 独立投影窗口计时画面
  const [projector] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: '投影当前页面' }).click(),
  ]);
  await projector.setViewportSize({ width: 1280, height: 720 });
  await projector.locator('.stage-time').getByText('02:00', { exact: true }).waitFor();
  await projector.evaluate(() => document.fonts.ready);
  await checkSnapshot(projector, 'local-projector-timer-1280x720');
  await projector.close();

  console.log(update ? 'Visual baselines updated.' : 'All visual snapshot checks passed.');
} finally {
  await browser.close();
}
