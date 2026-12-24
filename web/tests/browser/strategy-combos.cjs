// 規則組合: rules taken out of a strategy and written by hand, combinations
// of them on cards with their map, every pairing listed before any is made,
// and a comparison backtested to its end. Against TestSitePreview (see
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
    const batch = section.locator('.combo-batch')
    await batch.locator('.combo-batch-head').getByText('已完成').waitFor({timeout: 80000})
    await page.waitForFunction(() => [...document.querySelectorAll('.combo-batch tbody tr')].every(r => r.querySelector('.condition-bar') || /尚無已完成結果/.test(r.innerText)))
    const items = (await combos()).batches[0].items
    const shown = await batch.locator('tbody tr').evaluateAll(rows => rows.map(r => [r.cells[2].innerText.match(/[\d,]+/)[0].replace(',', ''), r.querySelector('.condition-rate').innerText]))
    assert.equal(shown.length, 3)
    items.forEach((x, i) => { assert.equal(x.state, 'completed'); assert.equal(Number(shown[i][0]), x.performance.closed_trades)
      if (x.performance.closed_trades) assert.equal(Number(parseFloat(shown[i][1]).toFixed(2)), Number((x.performance.win_rate * 100).toFixed(2))) })
    assert.equal(await batch.locator('.condition-mark').count() >= 1, true)
    await shot('combos-compared')

    // On a phone nothing pushes the page sideways.
    await page.setViewportSize({width: 390, height: 844})
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0)
    await shot('combos-phone')
    await page.setViewportSize({width: 1440, height: 1000})
    // A combination opens its backtest.
    await batch.locator('.condition-name button').first().click()
    await page.locator('.backtest-result').waitFor()
    assert.match(await page.locator('.backtest-head').innerText(), /驗收兩套回測/)
    // The run says which combination it is, in the list and with its rules.
    assert.match(await page.locator('.research-table tr[aria-current]').innerText(), /組合：均線多頭/)
    assert.match(await page.locator('.backtest-version').innerText(), /規則組合\s*均線多頭：進場「均線多頭－進場」第 1 版/)
    // As the comparison's notification leads: the strategy, at its combinations.
    await page.evaluate(id => { sessionStorage.setItem('open-strategy', id); sessionStorage.setItem('open-combos', '1') }, String(strategy.id))
    await page.getByRole('button', exact('策略研究')).click()
    await section.locator('.combo-batch').waitFor()
    await page.waitForFunction(() => { const r = document.getElementById('strategy-combos').getBoundingClientRect(); return r.top < innerHeight / 2 && r.bottom > 0 })
    assert.equal(await page.evaluate(() => sessionStorage.getItem('open-combos')), null)
    assert.deepEqual(errors, [])
    console.log('strategy combos ok', JSON.stringify(shown))
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
