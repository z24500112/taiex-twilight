// 策略優化模組 and 條件分析: nothing of it until the member turns it on; then
// each condition's figures as counted here from the API, the target, the
// member's own rows, and the trades behind a row. Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/condition-analysis.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', api = base + '/api/v1', out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage(), errors = [], asked = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => { if (/\/conditions$/.test(r.url())) asked.push(r.url()) })
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const json = async url => (await context.request.get(url)).json()
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  try {
    await page.goto(base + '/__qa/enter')
    const open = async name => {
      await page.getByRole('button', exact('回測結果')).click()
      await page.locator('.research-table').getByRole('button', {name}).click()
      await page.locator('.backtest-charts canvas, .backtest-charts svg').first().waitFor()
    }
    // Off, whatever an earlier run left.
    await page.getByRole('button', exact('回測結果')).click()
    await page.getByRole('button', exact('功能模組')).click()
    const turn = page.getByRole('switch', {name: /條件分析/})
    await page.waitForFunction(() => !document.querySelector('.strategy-modules input').disabled)
    if (await turn.isChecked()) { await turn.click(); await page.waitForFunction(() => !document.querySelector('.strategy-modules input').checked) }
    await page.reload(); asked.length = 0
    await open(/驗收兩套回測 · v/)
    const run = (await json(api + '/backtests?page=1')).items.find(r => r.name === '驗收兩套回測' && !r.batch)
    const [a, d] = await Promise.all([json(`${api}/backtests/${run.id}/analysis`), json(`${api}/backtests/${run.id}/conditions`)])

    // Off: the page as before.
    assert.equal(await page.locator('.condition-analysis').count(), 0)
    assert.equal(await page.getByText('平均單日報酬').count(), 0)
    assert.equal(await page.getByRole('combobox', exact('出場原因')).count(), 0)
    assert.deepEqual(asked, [])

    // On, from the list's button; it stays on after a reload.
    await page.getByRole('button', exact('返回回測紀錄')).click()
    await page.getByRole('button', exact('功能模組')).click()
    await page.getByRole('switch', {name: /條件分析/}).click()
    await page.waitForFunction(() => document.querySelector('.strategy-modules input').checked && !document.querySelector('.strategy-modules input').disabled)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.strategy-modules-popup').count(), 0)
    const section = page.locator('.condition-analysis')
    await open(/驗收兩套回測 · v/)
    await section.locator('tbody tr').first().waitFor()
    await page.reload()
    await open(/驗收兩套回測 · v/)
    await section.locator('tbody tr').first().waitFor()

    // Each row as counted from the entries.
    const table = () => section.locator('tbody tr').evaluateAll(rows => rows.map(r => ({name: r.cells[1].querySelector('button').innerText, closed: parseInt(r.cells[2].innerText.replace(/,/g, '')),
      rate: r.cells[3].querySelector('b').innerText, mark: r.cells[3].querySelector('.condition-mark')?.innerText || '', perDay: r.cells[4].innerText, bands: r.querySelectorAll('.condition-bar button').length})))
    const count = letters => {
      const trips = d.entries.filter(e => letters(e) === '1' && e.trip >= 0).map(e => a.round_trips[e.trip])
      const wins = trips.filter(t => t.profit > 0).length, days = trips.reduce((n, t) => n + t.held_days, 0), sum = trips.reduce((n, t) => n + t.return, 0)
      return {closed: trips.length, rate: trips.length ? wins / trips.length : null, perDay: days ? sum / days : null}
    }
    const same = (rows, counted) => {
      assert.equal(rows.length, counted.length)
      const key = r => r.closed + '|' + r.rate
      assert.deepEqual(rows.map(r => key({closed: r.closed, rate: r.rate === '—' ? '—' : Number(parseFloat(r.rate).toFixed(2))})).sort(),
        counted.map(r => key({closed: r.closed, rate: r.rate == null ? '—' : Number((r.rate * 100).toFixed(2))})).sort())
    }
    let rows = await table()
    same(rows, d.terms.map((_, i) => count(e => e.terms[i])))
    assert.ok(d.entries.length === a.round_trips.length + a.open_positions.length, 'every entry is counted once')
    const best = Math.max(...rows.map(r => parseFloat(r.rate)))
    assert.ok(best < 87)
    for (const r of rows) assert.equal(r.mark, parseFloat(r.rate) === best ? '本榜最高，未達 87%' : '')
    await shot('condition-terms')
    if (out) await section.screenshot({path: path.join(out, 'condition-section.png')})

    // A lower target is reached; one that makes no sense is refused in words.
    const target = section.getByLabel('勝率目標')
    await target.fill('1')
    rows = await table()
    assert.ok(rows.filter(r => r.closed && parseFloat(r.rate) >= 1).every(r => r.mark === '達標 1%'))
    await target.fill('0')
    assert.match(await section.locator('.condition-settings [role=alert]').innerText(), /勝率目標需大於 0%/)
    await target.fill('87')

    // A row, then a part of its distribution, leads to exactly its trades.
    rows = await table()
    const first = rows[0]
    await section.locator('tbody tr').first().locator('.condition-name button').first().click()
    const details = page.locator('.backtest-details')
    await details.locator('.backtest-focus').waitFor()
    assert.match(await details.getByRole('tab', {selected: true}).innerText(), new RegExp(`每趟交易（${first.closed.toLocaleString('zh-TW')}）`))
    const part = section.locator('tbody tr').first().locator('.condition-bar button').first(), n = Number((await part.getAttribute('aria-label')).match(/ (\d+) 筆/)[1])
    await part.click()
    assert.match(await details.getByRole('tab', {selected: true}).innerText(), new RegExp(`每趟交易（${n}）`))
    await details.getByRole('button', exact('顯示全部交易')).click()
    assert.match(await details.getByRole('tab', {selected: true}).innerText(), new RegExp(`（${a.round_trips.length}）`))
    const reason = a.exit_reasons[0]
    await details.getByRole('combobox', exact('出場原因')).selectOption(reason.reason)
    assert.match(await details.locator('.task-toolbar').innerText(), new RegExp(`共 ${reason.count} 趟`))

    // The member's own threshold, and a combination of two rows.
    await section.getByRole('spinbutton', exact('門檻')).fill('50')
    await section.getByRole('button', exact('加入')).click()
    assert.equal((await table()).length, d.terms.length + 1)
    const operand = d.operands.findIndex(o => o.operand)
    same(await table(), [...d.terms.map((_, i) => count(e => e.terms[i])), count(e => e.values[operand] == null ? '-' : e.values[operand] >= 50 ? '1' : '0')])
    const boxes = section.locator('tbody input[type=checkbox]')
    await boxes.nth(0).check(); await boxes.nth(1).check()
    await section.getByRole('button', {name: /^任一符合/}).click()
    assert.equal(await section.getByRole('tab', {selected: true}).innerText(), `條件組合（${d.groups.length + 1}）`)
    assert.equal((await table()).length, d.groups.length + 1)
    await shot('condition-groups')
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    if (out) await section.screenshot({path: path.join(out, 'condition-section-light.png')})
    // They come back with the backtest, and go together.
    await page.reload(); await open(/驗收兩套回測 · v/)
    await section.locator('tbody tr').first().waitFor()
    assert.equal((await table()).length, d.terms.length + 1)
    await section.getByRole('button', exact('移除')).click()
    assert.equal(await section.getByRole('tab', {name: /條件組合/}).innerText(), `條件組合（${d.groups.length}）`)

    // The comparison has the figure too.
    await page.getByRole('button', exact('返回回測紀錄')).click()
    await page.getByRole('checkbox', exact(`比較回測${run.id}`)).check()
    await page.locator('.backtest-compare').getByText('／天').waitFor()

    // Light, and on a phone, without the page growing sideways.
    await page.emulateMedia({reducedMotion: 'reduce'})
    await page.setViewportSize({width: 390, height: 844})
    assert.ok(await wide() <= 0, 'no sideways scroll on a phone')
    await shot('condition-phone')
    await page.getByRole('button', exact('功能模組')).click()
    const popup = await page.locator('.strategy-modules-popup').boundingBox()
    assert.ok(popup.x >= 0 && popup.x + popup.width <= 390, JSON.stringify(popup))
    if (out) await page.screenshot({path: path.join(out, 'condition-modules-phone.png')})

    // Off again: as before.
    await page.getByRole('switch', {name: /條件分析/}).click()
    await section.waitFor({state: 'detached'})
    assert.deepEqual(errors, [])
    console.log('condition analysis ok', d.entries.length, 'entries')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
