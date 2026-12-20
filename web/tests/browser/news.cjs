// 盤後總覽's news (user, 2026-12-20) against TestSitePreview, whose news are
// made-up headlines (layout_preview_test.go): two columns above 市場觀察
// of the same height whatever they hold (user: 要對稱), each with two feeds
// that the arrow keys move between and that the page remembers, eight rows
// and the rest scrolling, headlines opening at their source, and a tagged
// stock opening its page. Also 籌碼訊號分布 and 資料進度 in an accordion,
// closed at first (user, 2026-12-20).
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
    // The same height, whatever each shows.
    const even = async why => { const [a, b] = [await left.boundingBox(), await right.boundingBox()]; assert.ok(Math.abs(a.height - b.height) < 1 && Math.abs(a.y - b.y) < 1, why + `：${a.height} 對 ${b.height}`) }
    await even('兩欄要一樣高')
    const rows = column => column.locator('.news-item').evaluateAll(ls => [...new Set(ls.map(l => Math.round(l.getBoundingClientRect().height)))])

    // 籌碼訊號分布 and 資料進度: closed at first, summed up in the heading.
    const fold = page.getByRole('button', {name: /^籌碼訊號分布與資料進度/})
    assert.equal(await fold.getAttribute('aria-expanded'), 'false')
    assert.match(await fold.innerText(), /閃電發動點 \d+ · 續抱 \d+ · 主力斜率改善 \d+ · 籌碼轉空 \d+ · 行情 \d+ 檔/)
    assert.equal(await page.getByRole('heading', exact('籌碼訊號分布')).isVisible(), false)
    assert.ok((await fold.boundingBox()).y < l.y, '折疊區塊在新聞上方')
    await fold.click()
    assert.equal(await fold.getAttribute('aria-expanded'), 'true')
    await page.getByRole('heading', exact('籌碼訊號分布')).waitFor()
    assert.ok(await page.getByRole('heading', exact('資料進度')).isVisible())
    await fold.click()
    assert.equal(await page.getByRole('heading', exact('籌碼訊號分布')).isVisible(), false)

    // 投顧觀點 first: the outlets that carried a piece.
    const leftTabs = left.getByRole('tablist'), rightTabs = right.getByRole('tablist')
    assert.equal(await leftTabs.getByRole('tab', exact('投顧觀點')).getAttribute('aria-selected'), 'true')
    assert.deepEqual((await titles(left)).length, 5)
    assert.match(await left.locator('.news-item').first().innerText(), /驗收投顧 1：示範看法[\s\S]*甲報 等 3 家/)
    assert.match(await left.locator('.news-foot').innerText(), /資料來源：Google 新聞、Yahoo股市 · 每 10 分鐘更新\s*共 5 則$/)

    // 台股要聞: twelve, eight in sight and the rest scrolling; every row the
    // same height, the headline and the summary cut to one line each.
    await leftTabs.getByRole('tab', exact('台股要聞')).click()
    assert.equal((await titles(left)).length, 12)
    await even('台股要聞和國際財經也要一樣高')
    assert.deepEqual(await rows(left), [64])
    assert.deepEqual(await rows(right), [64])
    const list = left.locator('.news-list')
    assert.ok(await list.evaluate(e => e.scrollHeight > e.clientHeight + 200 && Math.round(e.clientHeight) === 8 * 64), '八列以外要在清單裡捲動')
    await list.hover()
    await page.mouse.wheel(0, 300)
    await page.waitForFunction(() => document.querySelector('[aria-label="投顧新聞"] .news-list').scrollTop > 0)
    for (const cut of [left.locator('.news-title').first(), left.locator('.news-summary').first()])
      assert.ok(await cut.evaluate(e => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis'), '標題和摘要都截成一行')
    assert.match(await left.locator('.news-foot').innerText(), /資料來源：鉅亨網、Yahoo股市、經濟日報、MoneyDJ、工商時報 · 每 10 分鐘更新\s*共 12 則，捲動看更多/)
    // Two tagged stocks fit a row; the third is counted.
    const first = left.locator('.news-item').first()
    assert.equal(await first.locator('.news-stock').count(), 2)
    assert.equal(await first.locator('.news-more-stocks').innerText(), '+1')
    assert.equal(await first.locator('.news-more-stocks').getAttribute('title'), '1102 驗收亞泥')

    // A headline opens at its source, in a new tab.
    const link = left.locator('.news-title').first()
    assert.equal(await link.getAttribute('href'), 'https://news.invalid/tw/1')
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.match(await link.getAttribute('rel'), /noopener/)
    await shot('news-1440')

    // The arrow keys move between 國際財經, 國際要聞 and 英文媒體 (user,
    // 2026-12-21), the sources behind each named on one line.
    await rightTabs.getByRole('tab', exact('國際財經')).focus()
    assert.deepEqual(await rightTabs.getByRole('tab').allInnerTexts(), ['國際財經', '國際要聞', '英文媒體'])
    assert.equal((await titles(right)).length, 6)
    assert.match(await right.locator('.news-foot').innerText(), /資料來源：鉅亨網、Yahoo股市 · 每 10 分鐘更新\s*共 6 則$/)
    await page.keyboard.press('ArrowRight')
    assert.equal(await rightTabs.getByRole('tab', exact('國際要聞')).getAttribute('aria-selected'), 'true')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '國際要聞')
    assert.equal((await titles(right)).length, 9)
    assert.match(await right.locator('.news-foot').innerText(), /資料來源：Google 新聞、BBC 中文、自由時報/)
    await even('切換後仍一樣高')
    await page.keyboard.press('ArrowRight')
    assert.equal(await rightTabs.getByRole('tab', exact('英文媒體')).getAttribute('aria-selected'), 'true')
    assert.equal(await right.locator('.news-list').getAttribute('lang'), 'en')
    assert.equal((await titles(right)).length, 10)
    assert.match((await titles(right))[0], /^Sample world headline 1: /)
    const source = right.locator('.news-source')
    assert.match(await source.innerText(), /資料來源：CNBC、BBC、MarketWatch、Investing.com、紐約時報、衛報/)
    assert.ok(await source.evaluate(e => e.getBoundingClientRect().height < 20), '來源說明只佔一行')
    await even('英文媒體也一樣高')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await rightTabs.getByRole('tab', exact('國際要聞')).getAttribute('aria-selected'), 'true')

    // Each column remembers its feed.
    await page.reload()
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('盤後總覽')).first().click()
    await left.locator('.news-title').first().waitFor()
    assert.equal(await leftTabs.getByRole('tab', exact('台股要聞')).getAttribute('aria-selected'), 'true')
    assert.equal(await rightTabs.getByRole('tab', exact('國際要聞')).getAttribute('aria-selected'), 'true')
    assert.equal(await left.locator('.news-list').evaluate(e => e.scrollTop), 0, '重新整理後從頭顯示')
    assert.equal(await fold.getAttribute('aria-expanded'), 'false', '折疊區塊每次都先收合')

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
