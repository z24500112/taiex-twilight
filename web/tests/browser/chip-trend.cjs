// The daily K's 外資／主力／投信 net buying panels' trend line against
// TestSitePreview: the running sum from the first day on screen (red above
// the zero line, green below, on a scale of its own), the five-day average,
// none, one choice for the three kept in the browser.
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

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const panel = field => page.locator(`.volume-strip[data-panel="${field}"]`)
  // A path's points, as numbers.
  const points = async (field, part) => (await panel(field).locator(`path[data-trend="${part}"]`).getAttribute('d') || '')
    .split(/[ML]/).filter(Boolean).map(p => p.split(',').map(Number))
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => localStorage.removeItem('twstock:chip-trend-line'))
    await page.goto(base + '/?symbol=2330&mode=daily')
    for (const field of ['foreign_net', 'broker_net', 'trust_net']) await panel(field).waitFor()

    // The running sum by default, red and green parts of one line.
    for (const field of ['foreign_net', 'broker_net', 'trust_net']) {
      const p = panel(field)
      assert.equal(await p.locator('.chip-trend').getAttribute('data-mode'), 'cumulative', field)
      assert.equal(await p.locator('path[data-trend]').count(), 2, field)
      assert.equal(await p.getByRole('button', exact('累計')).getAttribute('aria-pressed'), 'true')
      assert.match(await p.locator('.trend-readout').innerText(), /^累計 [+−]?[\d,.]+ 張（自 \d{4}\/\d{2}\/\d{2}）$/, field)
      assert.equal(await p.locator('rect[fill-opacity="0.45"]').count() > 0, true, 'the bars are dimmed under the line')
    }
    // 投信 buys every day in the fixture: its sum rises above zero (red);
    // 外資 sells every day: below (green). Both start at one day's size.
    const trust = await points('trust_net', 'up'), foreign = await points('foreign_net', 'down')
    assert.ok(trust.length > 20 && trust.every(([, y]) => y < 30) && trust.at(-1)[1] < trust[0][1], JSON.stringify(trust.slice(0, 3)))
    assert.ok(foreign.length > 20 && foreign.every(([, y]) => y > 30) && foreign.at(-1)[1] > foreign[0][1])
    assert.match(await panel('trust_net').locator('.trend-readout').getAttribute('class'), /\bup\b/)
    assert.match(await panel('foreign_net').locator('.trend-readout').getAttribute('class'), /\bdown\b/)
    // The scale of the line is written on the right.
    assert.match(await panel('trust_net').locator('.chip-trend text').first().textContent(), /^\+[\d,]+$/)
    if (out) { fs.mkdirSync(out, {recursive: true}); await panel('foreign_net').locator('..').screenshot({path: path.join(out, 'cumulative.png')}) }

    // The five-day average: a constant daily figure is a flat line.
    await panel('trust_net').getByRole('button', exact('5 日均')).click()
    for (const field of ['foreign_net', 'broker_net', 'trust_net']) {
      assert.equal(await panel(field).locator('.chip-trend').getAttribute('data-mode'), 'ma5', 'one choice for the three')
    }
    assert.match(await panel('trust_net').locator('.trend-readout').innerText(), /^5 日均 \+[\d,.]+ 張$/)
    const flat = await points('trust_net', 'up')
    assert.ok(flat.length > 20 && new Set(flat.map(([, y]) => y.toFixed(1))).size === 1, JSON.stringify(flat.slice(0, 3)))

    // None: no line, the bars as before; kept after a reload.
    await panel('broker_net').getByRole('button', exact('不顯示')).click()
    for (const field of ['foreign_net', 'broker_net', 'trust_net']) {
      assert.equal(await panel(field).locator('.chip-trend').count(), 0)
      assert.equal(await panel(field).locator('rect[fill-opacity="0.45"]').count(), 0)
    }
    await page.reload()
    await panel('trust_net').waitFor()
    assert.equal(await panel('trust_net').getByRole('button', exact('不顯示')).getAttribute('aria-pressed'), 'true')
    assert.equal(await panel('trust_net').locator('.chip-trend').count(), 0)

    // Back to the sum: it starts again from the first day on screen.
    await panel('trust_net').getByRole('button', exact('累計')).click()
    const before = await panel('trust_net').locator('.trend-readout').innerText()
    await page.getByRole('button', {name: '1M', exact: true}).click()
    await page.waitForFunction(b => document.querySelector('.volume-strip[data-panel="trust_net"] .trend-readout')?.textContent !== b, before)
    const after = await panel('trust_net').locator('.trend-readout').innerText()
    assert.notEqual(after.match(/自 (.+)）/)[1], before.match(/自 (.+)）/)[1], `${before} / ${after}`)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({before, after}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
