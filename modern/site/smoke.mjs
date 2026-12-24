import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { preview } from 'vite'
import { MODE_ICONS } from '../local/model.js'
import release from './release.json' with { type: 'json' }

const dist = new URL('../dist/site/', import.meta.url)
assert.ok(existsSync(new URL('index.html', dist)), 'Run npm run build:site first.')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const executablePath = process.env.CONSOLE_LITE_BROWSER || (existsSync(edge) ? edge : undefined)
const source = process.argv[2]
const server = source ? null : await preview({
  configFile: false,
  build: { outDir: fileURLToPath(dist) },
  preview: { host: '127.0.0.1' },
})
const url = source ?? server.resolvedUrls.local[0]
let browser
try {
  browser = await chromium.launch({ executablePath })
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.url())
  })
  const item = selector => page.locator(selector)
  const text = selector => item(selector).textContent()
  const click = selector => item(selector).click()
  const checkLayout = async () => {
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    assert.ok(fits, 'Content overflows at ' + page.viewportSize().width + 'px')
  }
  await page.goto(url)
  await page.evaluate(() => document.fonts.ready)
  await checkLayout()
  assert.equal(await text('h1'), 'Console Lite 2')
  assert.match(await text('.release'), /^v\d+\.\d+\.\d+/)
  assert.ok((await text('.systems')).includes(release.tag))
  const sample = await item('#guide a[download]').getAttribute('href')
  assert.equal(sample, '/assembly.clmeeting')
  const response = await page.request.get(new URL(sample, url).href)
  assert.equal(response.status(), 200)
  assert.deepEqual(await response.body(), readFileSync(new URL('../../docs/examples/assembly.clmeeting', import.meta.url)))
  for (const client of ['local', 'cloud']) {
    await click(`.hero [data-client="${client}"]`)
    const packages = item('[data-installers]:visible a')
    assert.equal(await packages.count(), 3)
    for (const [i, file] of release[client].entries()) {
      assert.equal(await packages.nth(i).getAttribute('href'),
        `https://github.com/${release.repo}/releases/download/${release.tag}/${file.name}`)
    }
    await click('#downloads .close')
  }
  for (const mode of ['seats', 'speakers', 'timer', 'files', 'vote']) {
    assert.equal(await text(`#tab-${mode} .material-icons`), MODE_ICONS[mode])
  }
  await click('.chair')
  assert.equal(await text('#preview-title'), '主席台')
  await click('#switch-screen')
  assert.equal(await text('#preview-title'), '会场大屏')
  assert.equal(await item('#preview img').getAttribute('src'), await item('.projector img').getAttribute('src'))
  await page.keyboard.press('Escape')
  assert.ok(await item('#preview').isHidden())
  assert.equal(await text('#present'), '5 / 6')
  await item('#roster select').nth(3).selectOption('present')
  assert.equal(await text('#present'), '6 / 6')
  assert.equal(await text('#majority'), '4')
  assert.equal(await text('#two-thirds'), '4')
  await click('#tab-speakers')
  await click('#next')
  assert.match(await text('#queue [aria-current]'), /巴西/)
  await click('#first')
  assert.match(await text('#queue [aria-current]'), /中国/)
  await item('#tab-speakers').press('ArrowRight')
  assert.ok(await item('#timer').isVisible())
  await click('[data-seconds="30"]')
  await click('#start')
  await page.waitForFunction(() => document.querySelector('#digits').textContent !== '00:30')
  await click('#start')
  assert.equal(await text('#clock-status'), '已暂停')
  await click('#reset')
  assert.equal(await text('#digits'), '00:30')
  await click('#tab-files')
  await click('#next-page')
  assert.equal(await text('#pages'), '2 / 3')
  await click('#next-page')
  assert.ok(await item('#next-page').isDisabled())
  await click('#prev-page')
  assert.equal(await text('#pages'), '2 / 3')
  await click('#tab-vote')
  await click('[data-answer="yes"]')
  assert.equal(await text('#yes'), '3')
  assert.equal(await text('#no'), '2')
  assert.equal(await text('#abstain'), '1')
  assert.match(await text('#result'), /已达到门槛/)
  await click('[data-answer="no"]')
  assert.match(await text('#result'), /未达到门槛/)
  assert.equal(await text('#yes'), '2')
  await click('[data-answer="abstain"]')
  assert.match(await text('#result'), /需 3 票赞成/)
  await click('.faq summary:first-of-type >> nth=0')
  assert.ok(await item('.faq details[open] p').isVisible())
  await click('.faq details[open] summary')
  for (const selector of ['#faq', '#guide']) {
    assert.match(await text(selector), /「确认加入」。加入后核对委员会和角色，代表也要核对自己的席位/)
  }

  for (const [width, height] of [[768, 1024], [820, 1180], [1440, 1250]]) {
    await page.setViewportSize({ width, height })
    for (const section of ['versions', 'faq', 'versions', 'home']) {
      if (await item('.menu').isVisible()) await click('.menu')
      await click(`nav a[href="#${section}"]`)
      await page.waitForFunction(hash => location.hash === hash &&
        document.querySelector('nav [aria-current="location"]')?.hash === hash, '#' + section)
      assert.equal(await item('nav [aria-current]').count(), 1)
    }
  }

  for (const [width, height] of [[812, 375], [740, 360]]) {
    await page.setViewportSize({ width, height })
    for (const [dialog, open, reopen] of [
      ['#downloads', '.hero [data-client="local"]', '.hero [data-client="cloud"]'],
      ['#guide', '[data-guide]', '[data-guide]'],
    ]) {
      await click(open)
      const scrolled = await item(dialog).evaluate(el => {
        el.scrollTop = el.scrollHeight
        return el.scrollTop
      })
      assert.ok(scrolled > 0)
      await click(dialog + ' .close')
      await click(reopen)
      assert.equal(await item(dialog).evaluate(el => el.scrollTop), 0)
      if (dialog === '#downloads') {
        const note = await item('[data-installers="cloud"] p').boundingBox()
        const bar = await item('#downloads .dialog-header').boundingBox()
        assert.ok(note.y >= bar.y + bar.height && note.y + note.height <= height)
      }
      await page.keyboard.press('Escape')
    }
  }

  await page.setViewportSize({ width: 320, height: 740 })
  await click('.menu')
  await click('nav a[href="#demo"]')
  assert.equal(await item('.menu').getAttribute('aria-expanded'), 'false')
  assert.equal(new URL(page.url()).hash, '#demo')
  for (const tab of await item('[role=tab]').all()) {
    await tab.click()
    await checkLayout()
    assert.equal(await item('[role=tabpanel]:visible').count(), 1)
  }
  await click('[data-guide]')
  assert.ok(await item('#guide').isVisible())
  await click('#guide [data-client="cloud"]')
  assert.ok(await item('#downloads').isVisible())
  await checkLayout()
  await page.keyboard.press('Escape')
  assert.ok(await item('#guide').isVisible())
  await page.keyboard.press('Escape')
  assert.ok(await item('#guide').isHidden())
  assert.deepEqual(errors, [])

  console.log('Site navigation, product previews, icons, five demos, guide, layout and installer links passed.')
} finally {
  await browser?.close()
  await server?.close()
}
