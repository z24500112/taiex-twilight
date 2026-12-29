// A strategy on a live chart: every update brings a new run, and the list of trades has
// to stay on the page while the new one is read. Taken away in between it blinks, and a
// reader further down is thrown back up (seen on the live chart of 2330, 2026-12-29).
// Against TestSitePreview, as pine-templates.cjs:
// node tests/browser/pine-live-ledger.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})
const date = '2026-11-20', minute = 60_000, open = Date.parse(date + 'T09:00:00+08:00'), bars = 200
const now = open + bars * minute
let last = 100
const candle = i => {
  const forming = i === bars, price = forming ? last : 100 + i % 4
  return {date, session: 'regular', source: 'sampled', open: price, high: price + 1, low: price - 1, close: price, volume: 20,
    forming, missing: false, revision: 1, start: new Date(open + i * minute).toISOString(), end: new Date(open + (i + 1) * minute).toISOString()}
}
const source = ['//@version=6', 'strategy("明細不閃", overlay=true, calc_on_every_tick=true)',
  'if bar_index % 4 == 0', '    strategy.entry("買", strategy.long)', 'if bar_index % 4 == 2', '    strategy.close("買")',
  'plot(close, "收盤")'].join('\n')

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})).newPage(), wrong = []
    page.on('pageerror', e => wrong.push(e.message))
    await page.goto(base + '/__qa/enter')
    await page.clock.install({time: now})
    await page.route(url => url.pathname === '/api/v1/realtime/candles/2330', route => route.fulfill({json: {date, source: 'sampled',
      items: Array.from({length: bars + 1}, (_, i) => candle(i)), server_time: new Date(now + 10_000).toISOString()}}))
    await page.goto(base + '/?view=realtime&symbol=2330&mode=intraday&date_mode=latest&interval=1')
    await page.getByRole('button', exact('進階分析')).click()
    const dialog = page.getByRole('dialog', exact('進階分析'))
    await dialog.getByRole('textbox', {name: 'Pine Script 原始碼'}).fill(source)
    await dialog.getByRole('button', {name: '套用到圖表'}).click()
    const ledger = dialog.getByRole('region', {name: '明細不閃交易明細'}), rows = ledger.locator('tbody tr')
    await rows.nth(40).waitFor({timeout: 30000})
    // Down to the last trades, as somebody reading them.
    await rows.last().scrollIntoViewIfNeeded()
    await dialog.evaluate(root => {
      const box = root.querySelector('.pine-market'), list = root.querySelector('.pine-ledger')
      const seen = window.__seen = {gone: 0, updates: 0, top: box.scrollTop, moved: 0}
      new MutationObserver(() => {
        seen.updates++
        if (!list.querySelector('tbody tr')) seen.gone++
        if (box.scrollTop !== seen.top) seen.moved++
      }).observe(list, {childList: true, subtree: true, characterData: true})
    })
    const cell = () => rows.last().innerText(), before = await cell()
    for (const price of [105, 109, 103]) {
      last = price
      const shown = await cell()
      await page.clock.fastForward(10_001)
      await page.waitForFunction(([sel, old]) => { const all = document.querySelectorAll(sel); return all.length && all[all.length - 1].innerText !== old },
        ['.pine-ledger tbody tr', shown], {timeout: 15000, polling: 50})
    }
    const seen = await page.evaluate(() => window.__seen)
    if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'live-ledger.png')}) }
    assert.notEqual(await cell(), before, 'the open trade follows the price')
    assert.ok(seen.top > 0, 'the page can be scrolled')
    assert.deepEqual({gone: seen.gone, moved: seen.moved}, {gone: 0, moved: 0}, 'the list stays while the next one is read')
    assert.deepEqual(wrong, [])
    console.log('ok', JSON.stringify(seen))
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
