// 熱力圖 (user, 2026-12-23) against TestSitePreview, on quotes made up here:
// industries with their own change, the small stocks of each in one tile,
// one industry opened and left, a stock found, the ranking, the breadth, the
// whole window, and what is kept for the next visit.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/heatmap.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei'}).format(new Date())
// The days the map keeps: today and the nineteen before.
const days = Array.from({length: 20}, (_, i) => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei'}).format(new Date(Date.now() - i * 864e5)))
const industries = ['半導體業', '電子零組件業', '金融保險', '航運業', '生技醫療業', '鋼鐵工業']
const quotes = Array.from({length: 420}, (_, i) => {
  const change_rate = i % 7 === 0 ? 0 : (i * 37 % 200 - 100) / 10, previous = 100
  return {symbol: String(1101 + i), name: '示範' + (i + 1), kind: 'stock', market: i % 3 ? 'twse' : 'tpex', industry: industries[i % 6], close: previous + change_rate, change: change_rate, change_rate,
    total_volume: 1000 * (420 - i), total_amount: Math.round(4e9 / (i + 1)), market_value: 1e9 * (i + 1), market_value_date: today, watched: i < 5, trading_date: today, source_time: today + 'T10:15:00+08:00', fetched_at: today + 'T10:15:03+08:00'}
})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = [], asked = []
  let traded = true // something has today
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  await page.route('**/api/v1/realtime/heatmap?*', route => {
    const q = new URL(route.request().url()).searchParams, key = q.get('basis') === 'market_value' ? 'market_value' : 'total_amount'
    asked.push(Object.fromEntries(q))
    const kept = traded ? days : days.slice(1), date = q.get('date') || kept[0]
    const items = quotes.filter(r => q.get('market') === 'listed' || r.market === q.get('market')).map(r => ({...r, value: r[key], ...(date === today ? {} : {trading_date: date, source_time: null, close: 88, change: 8, change_rate: 10})})).sort((a, b) => b.value - a.value)
    return route.fulfill({json: {items, missing: 2, excluded_count: 3, industries: [], date, days: kept, today}})
  })
  const enter = async () => {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const item = page.getByRole('button', exact('熱力圖'))
    if (!await item.isVisible()) await page.getByRole('button', exact('盤中即時')).click()
    await item.click()
    await page.locator('.heat-tile').first().waitFor()
  }
  try {
    await enter()
    const panel = page.getByRole('region', {name: '台股產業熱力圖'}), rank = page.locator('.heat-rank'), map = page.locator('.heat-tiles')
    // Every industry, biggest first, with its own change; 300 stocks of their
    // own and the others of each industry in one.
    assert.deepEqual(await map.locator('.heat-block-name b').allInnerTexts(), industries)
    assert.equal(await map.locator('.heat-tile[data-symbol]').count(), 300)
    assert.equal(await map.locator('.heat-tile.rest').count(), 6)
    const up = quotes.filter(q => q.change_rate > 0).length, down = quotes.filter(q => q.change_rate < 0).length
    assert.match(await panel.locator('.heat-breadth').innerText(), new RegExp(`上漲 ${up}[\\s\\S]*平盤 ${420 - up - down}[\\s\\S]*下跌 ${down}[\\s\\S]*420 檔`))
    // Nothing drawn outside the map or cut: each text fits its tile.
    assert.deepEqual(await map.locator('.heat-tile').evaluateAll(l => l.filter(t => t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1).map(t => t.innerText)), [])
    await shot('map')

    // The card of the tile under the pointer.
    await map.locator('.heat-tile[data-symbol="1101"]').hover()
    assert.match(await page.locator('.heat-card').innerText(), /示範1\s*1101 · 半導體業\s*100\.00 元　0\.00%\s*成交\s*40 億 · 420 張\s*市值\s*10 億\s*占成交/)
    // The ranking, by rise, fall and share.
    const top = async () => Number((await rank.locator('li b').first().innerText()).replace('−', '-').replace('%', ''))
    const highest = await top()
    await rank.getByRole('button', exact('跌幅')).click()
    assert.ok(await top() < highest)
    await rank.getByRole('button', exact('占比')).click()
    assert.equal(await rank.locator('.heat-rank-name').first().innerText(), '半導體業')

    // One industry, from its name on the map; Escape leaves it.
    await map.locator('.heat-block-name', {hasText: '金融保險'}).click()
    assert.equal(await map.locator('.heat-tile[data-symbol]').count(), 70)
    assert.equal(await map.locator('.heat-tile.rest').count(), 0)
    assert.match(await panel.getByRole('navigation', {name: '目前位置'}).innerText(), /全部產業\s*金融保險\s*[+−]?[\d.]+%\s*70 檔 · 占/)
    await rank.getByRole('heading', {name: '個股排行'}).waitFor()
    await shot('industry')
    await page.keyboard.press('Escape')
    assert.equal(await map.locator('.heat-block-name').count(), 6)
    await rank.locator('li button', {hasText: '航運業'}).click()
    await panel.getByRole('button', {name: '← 全部產業'}).click()

    // A stock too small for a tile of its own gets one when looked for.
    const last = quotes.at(-1)
    assert.equal(await map.locator(`[data-symbol="${last.symbol}"]`).count(), 0)
    await page.getByLabel('在熱力圖中找股票').fill(last.symbol)
    assert.match(await map.locator(`[data-symbol="${last.symbol}"]`).getAttribute('class'), / hit/)
    assert.match(await map.locator('[data-symbol="1101"]').getAttribute('class'), / dim/)
    await page.getByText('標出 1 檔').waitFor()
    await page.getByLabel('在熱力圖中找股票').fill('')

    // Only the watched, at once; then the choices the server is asked for.
    const before = asked.length
    await page.getByLabel('只看自選股').check()
    assert.equal(await map.locator('.heat-tile').count(), 5)
    await page.getByLabel('只看自選股').uncheck()
    await panel.getByRole('group', {name: '單獨顯示'}).getByRole('button', exact('全部')).click()
    assert.equal(await map.locator('.heat-tile[data-symbol]').count(), 420)
    const red = () => map.locator('[data-symbol="1103"]').evaluate(e => getComputedStyle(e).backgroundColor)
    const wide = await red()
    await panel.getByRole('group', {name: '顏色範圍'}).getByRole('button', exact('±10%')).click()
    // Four hundred tiles are drawn again: soon after the click.
    await page.waitForFunction(was => getComputedStyle(document.querySelector('[data-symbol="1103"]')).backgroundColor !== was, wide, {timeout: 3000})
    assert.ok(asked.length - before <= 1, 'these are picked without asking the server')
    await panel.getByRole('group', {name: '面積'}).getByRole('button', exact('市值')).click()
    await page.waitForFunction(() => document.querySelector('.heat-top p').textContent.includes('面積是市值'))
    assert.equal(asked.at(-1).basis, 'market_value')

    // The days before, kept as they closed (user, 2026-12-24).
    const day = panel.getByRole('group', {name: '顯示哪一天'}), chosen = day.getByRole('combobox')
    assert.equal(await chosen.locator('option').count(), 20)
    assert.equal(await chosen.inputValue(), today)
    assert.equal(await day.getByRole('button', {name: /後一天/}).isDisabled(), true)
    await day.getByRole('button', {name: /前一天/}).click()
    await page.waitForFunction(() => document.querySelector('.heat-top p').textContent.includes('正式收盤'))
    assert.equal(asked.at(-1).date, days[1])
    assert.equal(await chosen.inputValue(), days[1])
    assert.equal(await panel.locator('.heat-note').count(), 0)
    await shot('day-before')
    await chosen.selectOption(days[19])
    await page.waitForFunction(day => document.querySelector('.heat-top p').textContent.includes(day.slice(5).replace('-', '/')) || document.querySelector('.heat-top p').textContent.includes(day), days[19])
    assert.equal(await day.getByRole('button', {name: /前一天/}).isDisabled(), true)
    await chosen.selectOption(today)
    await page.waitForFunction(() => document.querySelector('.heat-top p').textContent.includes('行情時間'))
    assert.equal(asked.at(-1).date, undefined)
    // Before anything has traded, the trading day before, and says so.
    traded = false
    await enter()
    await panel.locator('.heat-note').getByText(/今天還沒有成交/).waitFor()
    assert.equal(await chosen.inputValue(), days[1])
    assert.ok(await map.locator('.heat-tile').count() > 100)
    await shot('before-open')
    traded = true
    await enter()
    await page.waitForFunction(() => document.querySelector('.heat-top p').textContent.includes('行情時間'))

    // The whole window, and a stock from it.
    await panel.getByRole('button', exact('全螢幕')).click()
    const box = await panel.boundingBox()
    assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, 1440, 1000])
    await shot('full')
    await page.keyboard.press('Escape')
    await panel.getByRole('button', exact('全螢幕')).waitFor()

    // Kept for the next visit.
    await enter()
    for (const [group, choice] of [['面積', '市值'], ['單獨顯示', '全部'], ['顏色範圍', '±10%']]) assert.equal(await panel.getByRole('group', {name: group}).getByRole('button', exact(choice)).getAttribute('aria-pressed'), 'true')
    await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('twstock:heat-')).forEach(k => localStorage.removeItem(k)))

    // A phone has its own frame (site-phone.cjs); this is the narrowest of the computer's.
    await page.setViewportSize({width: 700, height: 844})
    await enter()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await shot('phone')
    assert.deepEqual(errors, [])
    console.log('heatmap: ok')
  } catch (e) {
    await shot('failed')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
