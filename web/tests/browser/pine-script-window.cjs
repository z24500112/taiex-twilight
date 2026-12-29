// A chart of one minute with more than 10,000 bars: its script begins with the week of the
// 10,000th from the end, and what it draws stands on the candles it is of.
// Against TestSitePreview, as pine-templates.cjs:
// node tests/browser/pine-script-window.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})
const date = '2026-11-20', minute = 60_000, day = 86_400_000, bars = 260
const days = [] // 55 weekdays, the last with 200 bars
for (let d = Date.parse(date + 'T09:00:00+08:00'); days.length < 55; d -= day) if (new Date(d).getUTCDay() % 6) days.unshift(d)
const now = days.at(-1) + 200 * minute, items = []
for (const d of days) for (let i = 0; i < bars && d + i * minute < now; i++) {
  // A step up every 20 minutes: a drawing that is a bar off is off the candles.
  const price = 100 + Math.floor(i / 20) % 4 * 3, start = d + i * minute
  items.push({date: new Date(d + 8 * 3_600_000).toISOString().slice(0, 10), session: 'regular', source: 'sampled', open: price, high: price + 1, low: price - 1, close: price,
    volume: 20 + i % 7, forming: false, missing: false, revision: 1, start: new Date(start).toISOString(), end: new Date(start + minute).toISOString()})
}
const nth = Date.parse(items.at(-10_000).start) + 8 * 3_600_000, week = Math.floor(nth / day) * day - (new Date(nth).getUTCDay() + 6) % 7 * day - 8 * 3_600_000
const wanted = items.filter(b => Date.parse(b.start) >= week)
const source = ['//@version=6', 'indicator("起點", overlay=true)', 'var int first = time', 'plot(close, "收盤", color.yellow, 2, plot.style_stepline)',
  'if bar_index % 20 == 0', '    label.new(bar_index, high, str.tostring(bar_index), size=size.small)',
  'if barstate.islast', '    log.info("算 {0,number,#} 根，從 {1,number,#}", bar_index + 1, first)'].join('\n')

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})).newPage(), wrong = [], said = []
    page.on('pageerror', e => wrong.push(e.message))
    page.on('console', m => { const told = /算 \d+ 根.*/.exec(m.text()); if (told) said.push(told[0]) })
    await page.goto(base + '/__qa/enter')
    await page.clock.install({time: now})
    await page.route(url => url.pathname === '/api/v1/realtime/candles/2330/date', route => route.fulfill({json: {date: null}}))
    await page.route(url => url.pathname === '/api/v1/realtime/candles/2330', route => {
      const end = new URL(route.request().url()).searchParams.get('date') ?? date
      return route.fulfill({json: {date: end, source: 'sampled', items: items.filter(b => b.date <= end), server_time: new Date(now + 10_000).toISOString()}})
    })
    await page.goto(base + '/?view=realtime&symbol=2330&mode=intraday&date_mode=latest&interval=1')
    await page.getByRole('button', exact('進階分析')).click()
    const dialog = page.getByRole('dialog', exact('進階分析'))
    await dialog.getByRole('textbox', {name: 'Pine Script 原始碼'}).fill(source)
    await dialog.getByRole('button', {name: '套用到圖表'}).click()
    for (let i = 0; i < 200 && !said.length; i++) await new Promise(r => setTimeout(r, 100))
    await page.clock.runFor(1000)
    await new Promise(r => setTimeout(r, 1500))
    if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'script-window.png')}) }
    assert.ok(items.length > 14_000 && wanted.length > 10_000 && wanted.length < items.length)
    assert.equal(said.at(-1), `算 ${wanted.length} 根，從 ${Date.parse(wanted[0].start)}`)
    assert.deepEqual(wrong, [])
    console.log('ok', items.length, '根的圖，腳本', said.at(-1))
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
