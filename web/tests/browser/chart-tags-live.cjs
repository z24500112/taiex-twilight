// K線標籤 while the market is open, against TestSitePreview with the day's
// candles in the test's hands: the tag of the candle under way comes, goes
// and stays once the candle has ended. Serve the fixture as for
// layout-audit.cjs, then node tests/browser/chart-tags-live.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const source = `//@version=6
indicator("盤中示範", overlay=true)
if close > open and bar_index % 2 == 0 or close > open * 1.02
    label.new(bar_index, high, "走強 " + str.tostring(close))`
;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1300}})).newPage(), errors = [], engines = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => { if (/pine-runtime|pine-rust-worker/.test(r.url())) engines.push(new URL(r.url()).pathname) })
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    // A tag of this test's own, whatever the other tests have.
    const made = await page.evaluate(async source => {
      const me = await (await fetch('/api/v1/auth/me')).json()
      const r = await fetch('/api/v1/chart-tags', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf}, body: JSON.stringify({name: '走強', script_id: null, source, match: 'any', phrases: ['走強'], color: 'cyan', timeframes: ['5'], enabled: true})})
      return r.json()
    }, source)
    assert.ok(made.id, JSON.stringify(made))
    // The day so far: `bars` candles, the last one under way at `gain` over its open.
    const now = {bars: 0, gain: 1.03}
    await page.route('**/api/v1/market-session', async route => { const r = await route.fetch(), body = await r.json(); await route.fulfill({response: r, json: {...body, open: true, closed: false}}) })
    await page.route('**/api/v1/realtime/candles/2330?*', async route => {
      const r = await route.fetch(), body = await r.json()
      const today = body.items.at(-1).date, first = body.items.findIndex(b => b.date === today)
      const items = body.items.slice(0, first + 6 + now.bars).map(b => ({...b}))
      const last = items.at(-1)
      last.forming = true; last.close = Math.round(last.open * now.gain * 100) / 100
      last.high = Math.max(last.open, last.close) + 1; last.low = Math.min(last.open, last.close) - 1
      await route.fulfill({response: r, json: {...body, items}})
    })
    await page.goto(base + '/?symbol=2330&mode=intraday&interval=5')
    await page.locator('.workbench').waitFor()
    const chip = page.locator(`.chart-tag-chip[data-tag="${made.id}"] strong`)
    const count = async wanted => { await page.waitForFunction(([id, wanted]) => document.querySelector(`.chart-tag-chip[data-tag="${id}"] strong`)?.textContent === String(wanted), [made.id, wanted], {timeout: 40_000}); return Number(await chip.innerText()) }
    await page.waitForFunction(id => /^\d+$/.test(document.querySelector(`.chart-tag-chip[data-tag="${id}"] strong`)?.textContent ?? ''), made.id, {timeout: 40_000})
    const strong = Number(await chip.innerText())
    assert.ok(strong > 3)
    // What the tooltip says of the last candle: the keyboard holds it.
    const held = async () => { const chart = page.getByTestId('minute-chart'); await chart.focus(); await page.keyboard.press('End'); await page.waitForTimeout(300); return (await page.getByTestId('chart-tag-held').count()) ? page.getByTestId('chart-tag-held').innerText() : '' }
    await shot('live-strong')
    assert.match(await held(), /尚未定案/)
    // The price falls back: the tag goes, and the page's own candles stay.
    now.gain = .97
    await count(strong - 1)
    assert.equal(await held(), '')
    await shot('live-weak')
    // Strong again, and the next candle begins: it stays, no longer under way.
    now.gain = 1.03
    await count(strong)
    now.gain = .97; now.bars = 1
    await page.waitForTimeout(12_000)
    await shot('live-next')
    const after = Number(await chip.innerText())
    console.log(JSON.stringify({strong, after, engines}))
    // The last one ended as the source has it now (not under way): the script judged that anew.
    assert.ok(after >= strong - 1 && after <= strong)
    assert.deepEqual([...new Set(engines)], ['/pine-rust-worker.js'])
    await page.evaluate(async id => { const me = await (await fetch('/api/v1/auth/me')).json(); await fetch('/api/v1/chart-tags/' + id, {method: 'DELETE', headers: {'X-CSRF-Token': me.csrf}}) }, made.id)
    assert.deepEqual(errors, [])
    console.log('K線標籤盤中：全部通過')
  } catch (error) { await shot('live-failed').catch(() => {}); throw error } finally { await browser.close() }
})().catch(error => { console.error(error); process.exit(1) })
