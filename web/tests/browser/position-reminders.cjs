// 個股提醒: nothing in the menu until the module is on; a stock entered by
// hand and one a backtest still holds; changed, paused and removed. Against
// TestSitePreview (see condition-analysis.cjs):
// node tests/browser/position-reminders.cjs [screenshot dir]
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
  page.on('request', r => { if (r.url().includes('/position-reminders')) asked.push(r.url()) })
  const json = async url => (await context.request.get(url)).json()
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const nav = page.getByRole('button', exact('個股提醒')), root = page.locator('.position-reminders'), form = page.locator('.reminder-form')
  try {
    await page.goto(base + '/__qa/enter')
    await page.getByRole('button', exact('回測結果')).click()
    await page.getByRole('button', exact('功能模組')).click()
    const turn = page.getByRole('switch', {name: /個股提醒/})
    await page.waitForFunction(() => !document.querySelector('.strategy-modules input').disabled)
    if (await turn.isChecked()) { await turn.click(); await nav.waitFor({state: 'detached'}) }
    asked.length = 0
    assert.equal(await nav.count(), 0)
    await turn.click(); await nav.waitFor(); await page.keyboard.press('Escape')
    for (const x of (await json(api + '/position-reminders')).items || []) assert.fail('a fresh preview: ' + x.symbol)

    // One of the member's own, by the day held.
    await nav.click()
    await root.getByText('還沒有成立的提醒。').waitFor()
    await root.getByRole('button', exact('＋登記股票')).click()
    assert.match(await form.locator('[role=alert]').innerText(), /請輸入股票代號/)
    await form.getByLabel('股票代號').fill('2330')
    const open = (await json(api + '/backtests?page=1')).items.find(r => r.name === '驗收兩套回測' && !r.batch)
    const analysis = await json(`${api}/backtests/${open.id}/analysis`), days = analysis.series.map(p => p.date), from = days[days.length - 6]
    await form.getByLabel('進場日').fill(from); await form.getByLabel('進場價').fill('100'); await form.getByLabel('進場後第幾個交易日').fill('9')
    await form.getByLabel('備註（選填）').fill('看量縮')
    await form.getByRole('button', exact('儲存提醒')).click()
    await form.waitFor({state: 'detached'})
    const row = root.locator('.reminder-table tbody tr')
    assert.match(await row.innerText(), /2330[\s\S]*自己登記[\s\S]*進場後第 9 個交易日[\s\S]*看量縮[\s\S]*還有 \d 個交易日/)
    const saved = (await json(api + '/position-reminders')).items[0]
    assert.equal(saved.last.days >= 6, true, JSON.stringify(saved.last))
    assert.ok(Math.abs(saved.last.return - (saved.last.close / 100 - 1)) < 1e-9)

    // Changed to a condition with the days; a price of its own cannot be blank.
    await row.getByRole('button', exact('修改')).click()
    await form.getByLabel('提醒方式').selectOption('both')
    await form.getByLabel('兩者的關係').selectOption('and')
    await form.locator('.condition-editor, [class*=condition]').first().waitFor()
    await form.getByLabel('進場價').fill('')
    assert.match(await form.locator('[role=alert]').innerText(), /請輸入進場價/)
    await form.getByLabel('進場價').fill('90')
    await form.getByRole('button', exact('儲存提醒')).click()
    await form.waitFor({state: 'detached'})
    await root.getByText(/進場後第 9 個交易日 且 .*持有報酬率/).waitFor()
    await root.getByText('等待條件成立').waitFor()
    await row.first().getByRole('button', exact('暫停')).click(); await root.getByText('已暫停').waitFor()
    await row.first().getByRole('button', exact('繼續')).click(); await root.getByText('等待條件成立').waitFor()
    await shot('reminders')

    // From a backtest's open positions.
    await page.getByRole('button', exact('回測結果')).click()
    await page.locator('.research-table').getByRole('button', {name: /^驗收兩套回測 · v/}).click()
    await page.getByRole('tab', {name: /期末持倉/}).click()
    const held = analysis.open_positions[0]
    await page.locator('.backtest-details').getByRole('button', exact('提醒我')).first().click()
    assert.match(await form.innerText(), new RegExp(`提醒我：${held.symbol}[\\s\\S]*沿用這次回測結束時的持倉`))
    await form.getByRole('button', exact('儲存提醒')).click()
    await page.locator('.backtest-details').getByText('已加上提醒').waitFor()
    const taken = (await json(api + '/position-reminders')).items[0]
    assert.deepEqual([taken.symbol, taken.run_id, taken.from_backtest], [held.symbol, open.id, true])

    // 任務通知 has its card, in its own words.
    await page.getByRole('button', exact('通知設定')).click()
    await page.getByRole('tab', {name: /任務通知/}).click()
    const card = page.getByRole('article', exact('個股提醒'))
    await card.waitFor()
    assert.match(await card.innerText(), /提醒成立就通知/); assert.ok(!/開始時通知/.test(await card.innerText()))

    // On a phone; then removed, and the module off again.
    await nav.click()
    await page.setViewportSize({width: 390, height: 844})
    await row.first().waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0)
    await shot('reminders-phone')
    await page.setViewportSize({width: 1440, height: 1000})
    for (let n = 2; n; n--) {
      assert.equal(await row.count(), n)
      await row.first().getByRole('button', exact('刪除')).click()
      await page.getByRole('button', exact('刪除')).last().click()
      await page.waitForFunction(k => document.querySelectorAll('.reminder-table tbody tr').length < k, n)
    }
    assert.deepEqual(errors, [])
    console.log('position reminders ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
