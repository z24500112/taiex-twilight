// 規則組合: rules taken out of a strategy and written by hand, combinations
// of them on cards with their map, every pairing listed before any is made,
// and a comparison backtested to its end: one report, with a result for each.
// Against TestSitePreview (see
// condition-analysis.cjs): node tests/browser/strategy-combos.cjs [screenshot dir]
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
  page.on('request', r => { if (/strategy-rules|combos/.test(r.url()) && r.url().includes('/api/')) asked.push(r.url()) })
  const json = async url => (await context.request.get(url)).json()
  const section = page.locator('.strategy-combos')
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await section.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.getByRole('button', exact('策略研究')).click()
    const list = page.locator('.strategy-list'), turn = page.getByRole('switch', {name: /規則組合/})
    await list.getByRole('button', {name: /^驗收兩套回測(?! v)/}).click()
    await page.getByRole('button', exact('功能模組')).click()
    await page.waitForFunction(() => !document.querySelector('.strategy-modules input').disabled)
    if (!await turn.isChecked()) {
      assert.equal(await section.count(), 0)
      assert.deepEqual(asked, [])
      await turn.click()
    }
    await section.waitFor(); await page.keyboard.press('Escape')
    const strategy = (await json(api + '/strategies')).items.find(s => s.name === '驗收兩套回測')
    const combos = async () => (await json(`${api}/strategies/${strategy.id}/combos`))
    const rules = async () => (await json(api + '/strategy-rules')).items || []
    // Whatever an earlier run left goes first.
    const sure = page.getByRole('button', exact('刪除')).last()
    await section.getByText('規則庫').waitFor(); await page.waitForTimeout(500)
    for (let n; (n = await section.locator('.combo-card').count());) { await section.locator('.combo-card').first().getByRole('button', exact('刪除')).click(); await sure.click(); await page.waitForFunction(k => document.querySelectorAll('.combo-card').length < k, n) }
    for (let n; (n = await section.locator('.rule-list li').count());) { await section.locator('.rule-list li').first().getByRole('button', exact('刪除')).click(); await sure.click(); await page.waitForFunction(k => document.querySelectorAll('.rule-list li').length < k, n) }
    assert.equal((await rules()).length, 0)

    // The two sets come apart: their rules, and a combination of each.
    await section.locator('.combo-tools').getByRole('button', exact('均線多頭')).click()
    await section.getByText('已從「均線多頭」拆出規則').waitFor()
    await section.locator('.combo-tools').getByRole('button', exact('跌深反彈')).click()
    await section.getByText('已從「跌深反彈」拆出規則').waitFor()
    assert.deepEqual((await rules()).map(r => r.name).sort(), ['均線多頭－出場', '均線多頭－進場', '跌深反彈－出場', '跌深反彈－加碼', '跌深反彈－續抱', '跌深反彈－進場'].sort())
    // Again changes nothing.
    await section.locator('.combo-tools').getByRole('button', exact('均線多頭')).click()
    await page.waitForTimeout(400)
    await section.getByText('已從「均線多頭」拆出規則').waitFor()
    assert.equal((await rules()).length, 6); assert.equal((await combos()).items.length, 2)

    // A stop of the member's own; a blank hold cannot be saved.
    await section.getByRole('button', exact('＋續抱規則')).click()
    const editor = section.locator('.rule-editor')
    await editor.getByLabel('規則名稱').fill('空的')
    assert.equal(await editor.getByRole('button', exact('儲存規則')).isDisabled(), true)
    assert.match(await editor.locator('[role=alert]').innerText(), /請新增至少一條條件/)
    await editor.getByRole('button', exact('取消')).click()
    await section.getByRole('button', exact('＋停損規則')).click()
    await editor.getByLabel('規則名稱').fill('停損五趴')
    await editor.getByLabel(/虧損達到多少停損/).fill('5')
    await editor.getByRole('button', exact('儲存規則')).click()
    await section.getByText('已儲存規則「停損五趴」（第 1 版）').waitFor()
    assert.deepEqual((await rules()).find(r => r.name === '停損五趴').rule, {stop_loss: .05})

    // Every pairing is listed first; only what is kept is made.
    await section.getByRole('button', exact('展開全部搭配')).click()
    const expand = section.locator('.combo-expand')
    for (const name of ['均線多頭－進場', '跌深反彈－進場', '均線多頭－出場', '停損五趴', '沿用共用停損']) await expand.locator('.combo-expand-kinds').getByLabel(name, {exact: true}).check()
    assert.match(await expand.innerText(), /共 4 種搭配，其中 1 種已經有了/)
    await expand.locator('ul').getByRole('checkbox').last().uncheck()
    assert.equal((await combos()).items.length, 2)
    await expand.getByRole('button', exact('建立 2 個組合')).click()
    await section.getByText('已建立 2 個組合').waitFor()
    const cards = section.locator('.combo-card')
    assert.equal(await cards.count(), 4)
    assert.equal(await section.locator('.combo-map path').count(), 4)
    // Pointing at a card lights its line, and its rules alone.
    await cards.nth(1).hover()
    assert.equal(await section.locator('.combo-map path.active').count(), 1)
    assert.match(await section.locator('.combo-map svg').getAttribute('aria-label'), /跌深反彈/)
    assert.equal(await section.locator('.combo-node.active').count(), 5)
    await shot('combos')

    // A rule changed: a new version, that the cards take when told to.
    await section.locator('.rule-list li').filter({hasText: '停損五趴'}).getByRole('button', exact('修改')).click()
    await editor.getByLabel(/虧損達到多少停損/).fill('6')
    await editor.getByRole('button', exact('儲存規則')).click()
    await section.getByText('已儲存規則「停損五趴」（第 2 版）').waitFor()
    const old = section.locator('.combo-old')
    const before = await old.count()
    assert.ok(before >= 1)
    await old.first().getByRole('button').click()
    await page.waitForFunction(n => document.querySelectorAll('.combo-old').length === n, before - 1)
    // One used cannot go; a card can be turned off, and changed.
    assert.equal(await section.locator('.rule-list li').filter({hasText: '停損五趴'}).getByRole('button', exact('刪除')).isDisabled(), true)
    await cards.nth(3).getByRole('checkbox').click()
    await section.getByRole('button', exact('回測啟用的 3 個組合')).waitFor()

    // The comparison, to its end.
    const day = n => new Date(Date.now() + 8 * 36e5 - n * 864e5).toISOString().slice(0, 10)
    await section.getByLabel('開始日期').fill(day(120)); await section.getByLabel('結束日期').fill(day(1))
    await section.getByRole('button', exact('回測啟用的 3 個組合')).click()
    const go = page.getByRole('button', {name: /^仍然算到|執行$/})
    await Promise.race([section.getByText(/已送出 3 個組合/).waitFor(), go.first().waitFor()])
    if (await go.count()) await go.first().click()
    await section.getByText(/已送出 3 個組合/).waitFor()
    const reports = section.locator('.combo-reports li')
    await reports.first().getByText('3 個組合 · 已完成').waitFor({timeout: 80000})
    await shot('combos-compared')
    // On a phone nothing pushes the page sideways.
    await page.setViewportSize({width: 390, height: 844})
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0)
    await shot('combos-phone')
    await page.setViewportSize({width: 1440, height: 1000})

    // One report on 回測結果, a row of the list, with a result for each.
    const row = (await combos()).batches[0]
    await reports.first().getByRole('button', exact('開啟報告')).click()
    const report = page.locator('.backtest-report')
    await report.waitFor()
    await page.waitForFunction(() => [...document.querySelectorAll('.report-results tbody tr')].every(r => r.querySelector('.condition-bar') || /尚無已完成結果/.test(r.innerText)))
    const {items} = await json(`${api}/backtest-batches/${row.batch}`)
    const cell = r => [r.cells[5].innerText.match(/[\d,]+/)[0].replace(',', ''), r.querySelector('.condition-rate').innerText]
    const shown = await report.locator('.report-results tbody tr').evaluateAll((rows, f) => rows.map(eval(f)), cell.toString())
    assert.equal(shown.length, 3)
    items.forEach((x, i) => { assert.equal(x.state, 'completed'); assert.equal(Number(shown[i][0]), x.performance.closed_trades)
      if (x.performance.closed_trades) assert.equal(Number(parseFloat(shown[i][1]).toFixed(2)), Number((x.performance.win_rate * 100).toFixed(2))) })
    assert.equal(await report.locator('.condition-mark').count() >= 1, true)
    assert.match(await report.locator('.report-rules').innerText(), /各規則的平均表現/)
    // A page of its own: the list and the page's heading are gone, and the bar
    // stays in view as it is read, back to the list where it was.
    const records = page.locator('.backtest-records'), bar = page.locator('.report-bar'), top = () => page.evaluate(() => scrollY)
    const back = bar.getByRole('button', exact('返回回測紀錄'))
    assert.equal(await records.count(), 0); assert.equal(await page.locator('.page-heading').isVisible(), false); assert.equal(await top(), 0)
    await page.evaluate(() => scrollTo(0, 600)); await page.waitForTimeout(150)
    assert.ok(await bar.evaluate(e => { const r = e.getBoundingClientRect(), t = document.querySelector('.topbar').getBoundingClientRect(); return Math.abs(r.top - t.bottom) <= 1 && e.contains(document.elementFromPoint(r.left + 20, r.top + r.height / 2)) }), 'the bar is under the top bar')
    assert.match(await bar.innerText(), /驗收兩套回測\s*3 個組合/)
    await back.click(); await records.waitFor()
    assert.equal(await report.count(), 0); assert.equal(await page.locator('.page-heading').isVisible(), true)
    const list_ = records.locator('.research-table'), entry = list_.locator('tbody tr').filter({hasText: '組合比較報告 · 3 個組合'}).first()
    assert.equal(await entry.count(), 1)
    for (const i of items) assert.equal(await list_.getByText('#' + i.run, {exact: true}).count(), 0, 'a combination has no row of its own')
    // The list where it was, by the bar and by the browser's own way back; the menu leads to the list too.
    await page.setViewportSize({width: 1440, height: 500})
    for (const way of ['bar', 'browser', 'menu']) {
      await page.evaluate(() => scrollTo(0, 180)); await page.waitForTimeout(100)
      const from = await top(), url = page.url()
      await entry.locator('.link-button').click(); await report.waitFor()
      assert.equal(await top(), 0); await page.evaluate(() => scrollTo(0, 900)); await page.waitForTimeout(100)
      if (way === 'bar') await back.click(); else if (way === 'browser') await page.goBack(); else await page.locator('.sidebar').getByRole('button', {name: /^回測結果/}).click()
      await records.waitFor(); await page.waitForTimeout(100)
      assert.equal(page.url(), url)
      if (way !== 'menu') { assert.equal(await top(), from, way); assert.match(await page.evaluate(() => document.activeElement.textContent), /組合比較報告/) }
    }
    await page.setViewportSize({width: 1440, height: 1000})
    await entry.locator('.link-button').click(); await report.locator('.condition-bar').first().waitFor()
    // The columns sort, the best first.
    await report.getByRole('button', {name: /^總報酬/}).click()
    const totals = await report.locator('.report-results tbody tr').evaluateAll(rows => rows.map(r => parseFloat(r.cells[2].innerText)))
    assert.deepEqual(totals, [...totals].sort((a, b) => b - a))
    // A combination picked is shown in full, within the report.
    const inner = report.locator('.backtest-result')
    assert.equal(await inner.count(), 0)
    await report.locator('.condition-name').getByRole('button', {name: /^均線多頭$/}).click()
    await inner.waitFor()
    assert.match(await inner.locator('.backtest-head h2').innerText(), /^均線多頭/)
    assert.match(await inner.locator('.backtest-version').innerText(), /規則組合\s*均線多頭：進場「均線多頭－進場」第 1 版/)
    assert.equal(await inner.locator('.backtest-share').count(), 0)
    assert.match(await report.locator('.report-results tr[aria-current]').innerText(), /^均線多頭/)
    // The bar changes the combination, and leads back to the comparison.
    await page.waitForFunction(() => { const r = document.querySelector('.backtest-report .backtest-result').getBoundingClientRect(), b = document.querySelector('.report-bar').getBoundingClientRect(); return r.top >= b.bottom - 1 && r.top < b.bottom + 60 })
    await bar.getByRole('button', exact('比較表')).click()
    await page.waitForFunction(() => { const r = document.querySelector('.report-results-head').getBoundingClientRect(), b = document.querySelector('.report-bar').getBoundingClientRect(); return r.top >= b.bottom - 1 && r.top < innerHeight / 2 })
    await bar.getByRole('button', exact('下一組')).click()
    await page.waitForFunction(() => !/^均線多頭/.test(document.querySelector('.backtest-report .backtest-result .backtest-head h2')?.innerText || '均線多頭'))
    // It can stand beside any other backtest.
    await inner.getByRole('button', exact('加入版本比較')).click()
    await bar.getByRole('button', exact('版本比較（1）')).click()
    await page.locator('.backtest-compare tbody tr').waitFor(); assert.equal(await report.count(), 0)
    await entry.locator('.link-button').click(); await report.locator('.condition-bar').first().waitFor()
    // Shared as a whole.
    await report.getByLabel('分享整份報告給全站會員').check()
    await report.getByText(/已分享整份報告/).waitFor()
    assert.equal((await Promise.all(items.map(i => json(`${api}/backtests/${i.run}`)))).every(r => r.shared_at), true)
    await report.getByLabel('分享整份報告給全站會員').uncheck()
    await report.getByText(/已取消分享/).waitFor()
    // One of them opened from elsewhere is shown in its report.
    assert.equal((await json(`${api}/backtests/${items[1].run}`)).batch, row.batch)
    // And back to the combinations.
    await report.getByRole('button', exact('修改規則組合')).click()
    await section.locator('.combo-reports').waitFor()
    await page.waitForFunction(() => { const r = document.getElementById('strategy-combos').getBoundingClientRect(); return r.top < innerHeight / 2 && r.bottom > 0 })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('open-combos')), null)
    assert.deepEqual(errors, [])
    console.log('strategy combos ok', JSON.stringify(shown))
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
