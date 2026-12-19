// The daily K's chip panels' lines against TestSitePreview, as the 籌碼K線
// app draws them: 外資／投信／自營商 holdings (庫存, orange, on a scale of
// their own), the 主力 running sum from the first day on screen (red above
// the bars' zero, green below) whose readout leads with the total over the
// days on screen, each day as its 近1日 card counts it (籌碼K線's 統計區間
// 累計), the 自營商 panel with its own trading and
// hedging, and one 顯示線／不顯示 choice kept in the browser.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/chip-trend.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const fields = ['foreign_net', 'broker_net', 'trust_net', 'dealer_net']

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const panel = field => page.locator(`.volume-strip[data-panel="${field}"]`)
  const points = async (locator) => (await locator.getAttribute('d') || '').split(/[ML]/).filter(Boolean).map(p => p.split(',').map(Number))
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => { localStorage.removeItem('twstock:chip-trend-line'); localStorage.removeItem('twstock:workbench-holder-basis') })
    const lines = page.waitForResponse(r => r.url().includes('/holding-lines?'))
    const chipsLoaded = page.waitForResponse(r => r.url().includes('/indicators/2330/history?'))
    await page.goto(base + '/?symbol=2330&mode=daily')
    const data = await (await lines).json()
    const chips = await (await chipsLoaded).json()
    for (const field of fields) await panel(field).waitFor()
    // The panels in order: 外資, 主力, (家數差), 投信, 自營商.
    const order = await page.locator('.volume-strip[data-panel]').evaluateAll(ps => ps.map(p => p.dataset.panel))
    assert.deepEqual(order.filter(f => fields.includes(f)), fields)

    // 外資／投信／自營商: an orange holdings line and the day's holdings.
    const byDate = new Map(data.items.map(i => [i.date, i]))
    for (const [field, key] of [['foreign_net', 'foreign'], ['trust_net', 'trust'], ['dealer_net', 'dealer']]) {
      const p = panel(field)
      const line = p.locator(`path[data-holding="${key}"]`)
      assert.equal(await line.count(), 1, field)
      assert.equal(await line.getAttribute('stroke'), await line.evaluate(e => e.getAttribute('stroke')))
      const pts = await points(line)
      assert.ok(pts.length > 20 && pts.every(([, y]) => y >= 3 && y <= 57), field)
      const date = await p.getAttribute('data-selected-date')
      const lots = byDate.get(date)[key]
      const text = await p.locator('.trend-readout').innerText()
      assert.match(text, new RegExp('^庫存 ' + lots.toLocaleString('zh-TW', {maximumFractionDigits: 3}).replace(/[.]/g, '\\.') + ' 張'), `${field}: ${text}`)
      assert.equal(/ 估$/.test(text), key !== 'foreign', text)
      assert.equal(await p.getByRole('button', exact('顯示線')).getAttribute('aria-pressed'), 'true')
    }
    // The foreign ratio is the exchange's published one.
    assert.match(await panel('foreign_net').locator('.trend-readout').innerText(), /（\d+\.\d{2}%）$/)
    // 自營商: bars from the dealers' net, and their own trading and hedging.
    const dealer = panel('dealer_net')
    assert.ok(await dealer.locator('svg rect').count() > 20)
    assert.match(await dealer.locator('.dealer-split').innerText(), /^自行買賣 [+−]?[\d,]+ · 避險 [+−]?[\d,]+$/)
    assert.equal(await dealer.locator('.chip-history, [data-period]').count(), 0, 'no period cards on the dealer panel')

    // 主力: the running sum, red and green parts, from the first day on screen.
    const broker = panel('broker_net')
    assert.equal(await broker.locator('path[data-trend]').count(), 2)
    const interval = /^區間累計 ([+−]?[\d,.]+) 張（(\d{4}\/\d{2}\/\d{2})–(\d{4}\/\d{2}\/\d{2})）(?:，至 (\d{4}\/\d{2}\/\d{2}) ([+−]?[\d,.]+) 張)?$/
    // While the 籌碼 history loads it says so, never a raw-share sum.
    await page.waitForFunction(() => !/讀取籌碼資料中/.test(document.querySelector('.volume-strip[data-panel="broker_net"] .trend-readout')?.textContent || ''))
    assert.match(await broker.locator('.trend-readout').innerText(), interval)
    // The broker buys every day in the fixture: its sum rises above zero.
    const up = await points(broker.locator('path[data-trend="up"]'))
    assert.ok(up.length > 20 && up.at(-1)[1] < up[0][1])
    if (out) { fs.mkdirSync(out, {recursive: true}); for (const f of fields) await panel(f).locator('svg').screenshot({path: path.join(out, f + '.png')}) }

    // A panel's day reads as its 近1日 card counts it, so it can be checked
    // against 籌碼K線 (user, 2026-12-19); the dealers' raw net rounded to whole lots, as 籌碼K線 shows it.
    for (const field of ['foreign_net', 'broker_net', 'trust_net']) {
      const card = panel(field).locator('.chip-window[data-period="1"] > strong')
      await page.waitForFunction(el => !/^—/.test(el.textContent), await card.elementHandle())
      const text = (await card.innerText()).replace(/\s*張$/, '')
      assert.equal(await panel(field).locator('.volume-readout > strong').innerText(), text, field)
    }
    assert.match(await panel('dealer_net').locator('.volume-readout > strong').innerText(), /^[+−]?[\d,]+$/)

    // 不顯示: no lines, bars as before, kept after a reload.
    await panel('trust_net').getByRole('button', exact('不顯示')).click()
    for (const field of fields) {
      assert.equal(await panel(field).locator('.chip-line').count(), 0)
      assert.equal(await panel(field).locator('rect[fill-opacity="0.85"]').count(), 0)
    }
    await page.reload()
    await panel('dealer_net').waitFor()
    assert.equal(await panel('dealer_net').getByRole('button', exact('不顯示')).getAttribute('aria-pressed'), 'true')
    await panel('dealer_net').getByRole('button', exact('顯示線')).click()
    assert.equal(await panel('foreign_net').locator('.chip-line').count(), 1)

    // The broker's sum starts again from the first day on screen.
    const before = await broker.locator('.trend-readout').innerText()
    await page.getByRole('button', {name: '1M', exact: true}).click()
    await page.waitForFunction(b => document.querySelector('.volume-strip[data-panel="broker_net"] .trend-readout')?.textContent !== b, before)
    const after = await broker.locator('.trend-readout').innerText()
    assert.notEqual(after.match(/（(.+?)–/)[1], before.match(/（(.+?)–/)[1], `${before} / ${after}`)
    // 主力's 區間累計 (on 1M, where the fixture has every day's 近1日 card): each
    // day on screen as its card counts it, added up
    // (2313 on 籌碼K線, 11/09–12/18: 9,261, where the raw shares give 9,277.75);
    // a chosen day adds the sum up to it, the total staying the same.
    const lotsText = n => (n < 0 ? '−' : n > 0 ? '+' : '') + (Math.abs(n) / 1000).toLocaleString('zh-TW', {maximumFractionDigits: 3})
    const sumUpTo = (from, to) => chips.items.filter(p => p.date >= from.replaceAll('/', '-') && p.date <= to.replaceAll('/', '-'))
      .reduce((s, p) => s + (p.broker?.find(w => w.period === 1)?.net_shares ?? 0), 0)
    const whole = (await broker.locator('.trend-readout').innerText()).match(interval)
    assert.equal(whole[4], undefined, 'the last day is chosen: no running part')
    assert.equal(whole[1], lotsText(sumUpTo(whole[2], whole[3])), whole[0])
    const bars = broker.locator('svg[role="img"]')
    const box = await bars.boundingBox()
    await bars.click({position: {x: box.width / 2, y: box.height / 2}})
    const chosen = await broker.getAttribute('data-selected-date')
    const part = (await broker.locator('.trend-readout').innerText()).match(interval)
    assert.ok(part && part[4] === chosen.replaceAll('-', '/'), part?.[0])
    assert.deepEqual(part.slice(1, 4), whole.slice(1, 4))
    assert.equal(part[5], lotsText(sumUpTo(part[2], part[4])), part[0])
    await bars.click({position: {x: box.width / 2, y: box.height / 2}})
    await page.mouse.move(0, 0)
    await page.waitForFunction(() => !document.querySelector('.volume-strip[data-panel="broker_net"] .trend-readout')?.textContent.includes('，至'))

    assert.deepEqual(errors, [])
    console.log(JSON.stringify({before, after}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
