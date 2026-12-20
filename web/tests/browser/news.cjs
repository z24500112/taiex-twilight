// 盤後總覽's news (user, 2026-12-20) against TestSitePreview, whose news are
// made-up headlines (layout_preview_test.go): two columns above 市場觀察,
// each with two feeds that the arrow keys move between and that the page
// remembers, 顯示更多, headlines opening at their source, and a tagged stock
// opening its page.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/news.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('news-feed:')) localStorage.removeItem(k) })
    await page.getByRole('button', exact('盤後總覽')).first().click()
    const left = page.getByRole('region', {name: '投顧新聞'}), right = page.getByRole('region', {name: '國際新聞'})
    const titles = column => column.locator('.news-title').allInnerTexts()
    await left.locator('.news-title').first().waitFor()
    await right.locator('.news-title').first().waitFor()

    // Above 市場觀察, side by side.
    const watch = page.locator('section.panel').filter({has: page.getByRole('heading', exact('市場觀察'))})
    const [l, r, w] = [await left.boundingBox(), await right.boundingBox(), await watch.boundingBox()]
    assert.ok(l.y + l.height <= w.y && r.y + r.height <= w.y, '新聞要在市場觀察上方')
    assert.ok(Math.abs(l.y - r.y) < 1 && l.x + l.width <= r.x, '兩欄要並排')
    assert.match(await left.locator('.panel-header p').innerText(), /^台股 · 更新於 /)

    // 投顧觀點 first: the outlets that carried a piece.
    const leftTabs = left.getByRole('tablist'), rightTabs = right.getByRole('tablist')
    assert.equal(await leftTabs.getByRole('tab', exact('投顧觀點')).getAttribute('aria-selected'), 'true')
    assert.deepEqual((await titles(left)).length, 5)
    assert.match(await left.locator('.news-item').first().innerText(), /驗收投顧 1：示範看法[\s\S]*甲報 等 3 家/)
    assert.match(await left.locator('.news-foot').innerText(), /資料來源：Google 新聞 · 每 10 分鐘更新/)

    // 台股要聞: eight, then all twelve; a summary on one line.
    await leftTabs.getByRole('tab', exact('台股要聞')).click()
    assert.equal((await titles(left)).length, 8)
    const more = left.getByRole('button', {name: /^顯示更多/})
    assert.equal(await more.innerText(), '顯示更多（共 12 則）')
    await more.click()
    assert.equal((await titles(left)).length, 12)
    assert.equal(await left.getByRole('button', exact('收合')).getAttribute('aria-expanded'), 'true')
    const summary = left.locator('.news-summary').first()
    assert.ok(await summary.evaluate(e => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis'), '摘要要截成一行')
    assert.match(await left.locator('.news-foot').innerText(), /資料來源：鉅亨網/)

    // A headline opens at its source, in a new tab.
    const link = left.locator('.news-title').first()
    assert.equal(await link.getAttribute('href'), 'https://news.invalid/tw/1')
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.match(await link.getAttribute('rel'), /noopener/)
    await shot('news-1440')

    // The arrow keys move between 國際財經 and 國際要聞.
    await rightTabs.getByRole('tab', exact('國際財經')).focus()
    assert.equal((await titles(right)).length, 6)
    assert.equal(await right.getByRole('button', {name: /^顯示更多/}).count(), 0)
    await page.keyboard.press('ArrowRight')
    assert.equal(await rightTabs.getByRole('tab', exact('國際要聞')).getAttribute('aria-selected'), 'true')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '國際要聞')
    assert.equal((await titles(right)).length, 8)
    assert.match(await right.locator('.news-foot').innerText(), /資料來源：Google 新聞/)

    // Each column remembers its feed.
    await page.reload()
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('盤後總覽')).first().click()
    await left.locator('.news-title').first().waitFor()
    assert.equal(await leftTabs.getByRole('tab', exact('台股要聞')).getAttribute('aria-selected'), 'true')
    assert.equal(await rightTabs.getByRole('tab', exact('國際要聞')).getAttribute('aria-selected'), 'true')
    assert.equal((await titles(left)).length, 8, '換頁後回到先顯示 8 則')

    // A stock a headline is about opens its page.
    await left.locator('.news-item').first().getByRole('button', exact('2330 驗收台積')).click()
    const workbench = page.getByRole('dialog', {name: '個股研究工作台'})
    await workbench.waitFor()
    assert.match(await workbench.innerText(), /2330/)
    await page.keyboard.press('Escape')
    await workbench.waitFor({state: 'detached'})

    // A phone puts the columns one above the other.
    await page.setViewportSize({width: 390, height: 900})
    await page.waitForTimeout(200)
    const [ln, rn] = [await left.boundingBox(), await right.boundingBox()]
    assert.ok(ln.y + ln.height <= rn.y, '手機上要上下排')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '手機上不能橫向捲動')
    await shot('news-390')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ok: true}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
