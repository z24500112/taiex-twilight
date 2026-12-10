// 外投本比 against TestSitePreview: the market list's 外投本比 tab with its
// four sortable columns, and quick screening's one-click 前 15 名 conditions.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/foreign-trust-ranks.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const percent = v => v == null ? '—' : (v * 100).toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2}) + '%'

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png'), fullPage: true})
  }
  // The list's request after an action, with what it returned.
  const listed = async (action, sort = null) => {
    const pending = page.waitForResponse(r => /\/api\/v1\/instruments\?/.test(r.url()) && r.request().method() === 'GET' &&
      new URL(r.url()).searchParams.get('page_size') === '50' && new URL(r.url()).searchParams.get('sort') === sort)
    await action()
    const response = await pending
    return {query: new URL(response.url()).searchParams, body: await response.json()}
  }
  const rows = () => page.locator('.stock-table tbody tr').evaluateAll(trs => trs.map(tr => ({
    symbol: tr.querySelector('.stock-code').textContent,
    cells: [...tr.querySelectorAll('.foreign-trust-cell')].map(td => td.textContent),
  })))
  // The table shows the response's rows: each period's share and place. The
  // rows of the request before stay on screen until the new ones arrive.
  const shows = async body => {
    const expected = body.items.map(item => ({symbol: item.symbol,
      cells: [1, 5, 10, 20].map(n => percent(item['ft_ratio' + n]) + (item['ft_rank' + n] == null ? '' : `第 ${item['ft_rank' + n]} 名`))}))
    await page.waitForFunction(want => JSON.stringify([...document.querySelectorAll('.stock-table tbody tr')].map(tr => ({
      symbol: tr.querySelector('.stock-code').textContent,
      cells: [...tr.querySelectorAll('.foreign-trust-cell')].map(td => td.textContent),
    }))) === want, JSON.stringify(expected), {timeout: 10000}).catch(() => {})
    assert.deepEqual(await rows(), expected)
  }
  const descending = (body, key) => {
    const values = body.items.map(i => i[key]).filter(v => v != null)
    assert.ok(values.length >= 5, `${key}: ${values.length} values`)
    assert.deepEqual(values, [...values].sort((a, b) => b - a), key)
    // Stocks without a value follow the ranked ones.
    assert.ok(body.items.slice(values.length).every(i => i[key] == null), key + ' missing values last')
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => localStorage.removeItem('twstock:market-columns'))
    await listed(() => page.getByRole('button', exact('市場篩選')).click())
    const tabs = page.getByRole('tablist', {name: '表格欄位'})
    assert.deepEqual(await tabs.getByRole('tab').allInnerTexts(), ['籌碼欄位', '外投本比'])
    assert.equal(await tabs.getByRole('tab', exact('籌碼欄位')).getAttribute('aria-selected'), 'true')
    const headers = () => page.locator('.stock-table thead th').allInnerTexts().then(list => list.map(t => t.replace(/[↕▲▼\s]+$/, '')))
    assert.ok((await headers()).includes('投信 5 日／股本'))
    assert.ok(!(await headers()).some(h => h.startsWith('外投')))

    // The tab opens as a ranking: the largest one-day share first.
    let list = await listed(() => tabs.getByRole('tab', exact('外投本比')).click(), 'ft1')
    assert.equal(list.query.get('sort'), 'ft1')
    assert.equal(list.query.get('sort_dir'), 'desc')
    descending(list.body, 'ft_ratio1')
    await shows(list.body)
    assert.deepEqual((await headers()).filter(h => h.startsWith('外投')), ['外投 1 日／股本', '外投 5 日／股本', '外投 10 日／股本', '外投 20 日／股本'])
    assert.ok(!(await headers()).includes('投信 5 日／股本'))
    const header = n => page.locator('.stock-table thead th', {hasText: `外投 ${n} 日／股本`})
    assert.equal(await header(1).getAttribute('aria-sort'), 'descending')
    assert.equal(list.body.items[0].ft_rank1, 1)
    assert.equal(await page.locator('.stock-table tbody tr').first().locator('.foreign-trust-cell small.top').count(), 4)
    assert.match(await page.locator('.stock-table tbody tr').first().locator('.foreign-trust-cell').first().getAttribute('title'), /^外資＋投信近 1 日買賣超 [\d,]+ 張$/)
    await shot('market-foreign-trust')

    // Each column sorts: largest first, then smallest, then the list's own order.
    list = await listed(() => header(20).getByRole('button').click(), 'ft20')
    assert.equal(list.query.get('sort'), 'ft20')
    descending(list.body, 'ft_ratio20')
    await shows(list.body)
    list = await listed(() => header(20).getByRole('button').click(), 'ft20')
    assert.equal(list.query.get('sort_dir'), 'asc')
    assert.equal(await header(20).getAttribute('aria-sort'), 'ascending')
    const ascending = list.body.items.map(i => i.ft_ratio20).filter(v => v != null)
    assert.deepEqual(ascending, [...ascending].sort((a, b) => a - b))
    list = await listed(() => header(20).getByRole('button').click())
    assert.equal(list.query.get('sort'), null)
    await shows(list.body)

    // A day whose institutions' figures have not arrived says so.
    const note = page.locator('.market-column-note')
    assert.equal(await note.count(), 0)
    const empty = /\/api\/v1\/instruments\?/
    await page.route(empty, async route => {
      const response = await route.fetch(), body = await response.json()
      for (const item of body.items) for (const key of Object.keys(item)) if (key.startsWith('ft_')) item[key] = null
      await route.fulfill({response, json: body})
    })
    await page.locator('.filter-bar').getByTitle('更新').click()
    await note.waitFor()
    assert.match(await note.innerText(), /沒有外投本比.*前一交易日/)
    await shot('market-foreign-trust-empty')
    await page.unroute(empty)
    await page.locator('.filter-bar').getByTitle('更新').click()
    await note.waitFor({state: 'detached'})

    // The tab is remembered, and comes back as the one-day ranking.
    assert.equal(await page.evaluate(() => localStorage.getItem('twstock:market-columns')), 'foreign_trust')
    await page.reload()
    await page.locator('.topbar').waitFor()
    list = await listed(() => page.getByRole('button', exact('市場篩選')).click(), 'ft1')
    assert.equal(list.query.get('sort'), 'ft1')
    assert.equal(await tabs.getByRole('tab', exact('外投本比')).getAttribute('aria-selected'), 'true')
    await shows(list.body)
    // Back on the chip columns the ranking's order is dropped; arrow keys move between the tabs.
    await tabs.getByRole('tab', exact('外投本比')).focus()
    list = await listed(() => page.keyboard.press('ArrowLeft'))
    assert.equal(list.query.get('sort'), null)
    assert.equal(await tabs.getByRole('tab', exact('籌碼欄位')).getAttribute('aria-selected'), 'true')
    await page.waitForFunction(() => [...document.querySelectorAll('.stock-table thead th')].some(th => th.textContent.includes('投信 5 日／股本')))
    assert.equal(await page.locator('.foreign-trust-cell').count(), 0)

    // The export carries the four shares and the four places.
    const exported = await (await context.request.get(base + '/api/v1/instruments/export?listing=current&sort=ft5&format=json')).json()
    const labels = exported.columns.map(c => c.label)
    for (const n of [1, 5, 10, 20]) assert.ok(labels.includes(`外投 ${n} 日／股本（%）`) && labels.includes(`外投 ${n} 日排名`), `export columns of ${n}`)
    const fifth = exported.items.map(i => i.ft5).filter(v => v != null)
    assert.ok(fifth.length >= 5)
    assert.deepEqual(fifth, [...fifth].sort((a, b) => b - a))

    // Quick screening: 快速套用 opens a picker of the ready-made conditions.
    await page.getByRole('button', exact('快速選股')).click()
    const editor = page.locator('.screener-editor')
    const quick = editor.getByRole('button', exact('快速套用'))
    const picker = page.getByRole('dialog', {name: '快速套用條件'})
    const applied = editor.locator('.quick-apply-applied')
    // Ticks and unticks items by name, then applies.
    const pick = async (changes, lookback) => {
      await quick.click()
      await picker.waitFor()
      for (const [name, on] of Object.entries(changes)) {
        const box = picker.getByRole('checkbox', {name: new RegExp('^' + name)})
        if (on) await box.check(); else await box.uncheck()
      }
      if (lookback) await picker.getByLabel('P2 喇叭回看').selectOption(lookback)
      await picker.getByRole('button', exact('套用')).click()
      await picker.waitFor({state: 'detached'})
    }
    assert.equal(await editor.locator('.horn-shortcuts button').count(), 1, 'one button for every ready-made condition')
    await quick.click()
    await picker.waitFor()
    assert.deepEqual(await picker.locator('legend').allInnerTexts(), ['技術面', '籌碼面'])
    assert.deepEqual(await picker.locator('.quick-apply-item b').allInnerTexts(),
      ['布林多喇叭', '布林空喇叭', '1日外投本比前15', '5日外投本比前15', '10日外投本比前15', '20日外投本比前15'])
    assert.equal(await picker.getByRole('checkbox', {checked: true}).count(), 0)
    assert.equal(await picker.getByLabel('P2 喇叭回看').isDisabled(), true, 'the horn setting waits for a horn')
    // The two horns exclude each other; closing without applying changes nothing.
    await picker.getByRole('checkbox', {name: /^布林多喇叭/}).check()
    await picker.getByRole('checkbox', {name: /^布林空喇叭/}).check()
    assert.equal(await picker.getByRole('checkbox', {name: /^布林多喇叭/}).isChecked(), false)
    assert.equal(await picker.getByLabel('P2 喇叭回看').isDisabled(), false)
    await shot('quick-apply-picker')
    await page.keyboard.press('Escape')
    await picker.waitFor({state: 'detached'})
    assert.ok(await quick.evaluate(el => el === document.activeElement), 'focus returns to the button')
    assert.equal(await editor.locator('.condition-summary').innerText(), '全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20)）')
    assert.match(await applied.innerText(), /一次勾選/)

    // An untouched template starts over with the picked items: a horn with its setting, and a period.
    await pick({'布林空喇叭': true, '5日外投本比前15': true}, '120')
    assert.equal(await applied.innerText(), '已套用：布林空喇叭、5日外投本比前15')
    assert.equal(await editor.locator('.condition-summary').innerText(), '全部符合 AND（布林空喇叭 等於 true 且 5日外投本比全市場排名 小於等於 第 15 名）')
    assert.equal(await editor.locator('.is-leaf').count(), 2)
    assert.equal(await editor.getByRole('combobox', {name: 'P2 喇叭回看'}).inputValue(), '120')
    assert.equal(await editor.getByLabel('預設排序依據').inputValue(), 'operand')
    assert.equal(await editor.getByLabel('選股排序方向').inputValue(), 'true')
    // The picker opens on what the conditions hold; a second period joins, the horn leaves.
    await quick.click()
    assert.deepEqual(await picker.getByRole('checkbox', {checked: true}).evaluateAll(boxes => boxes.map(b => b.closest('label').querySelector('b').textContent)), ['布林空喇叭', '5日外投本比前15'])
    await page.keyboard.press('Escape')
    await pick({'布林空喇叭': false, '20日外投本比前15': true})
    assert.equal(await applied.innerText(), '已套用：5日外投本比前15、20日外投本比前15')
    assert.equal(await editor.locator('.is-leaf').count(), 2)
    assert.equal(await editor.getByRole('combobox', {name: 'P2 喇叭回看'}).count(), 0, 'no horn, no horn setting')
    await pick({'20日外投本比前15': false})
    assert.equal(await editor.locator('.is-leaf').count(), 1)
    // A place changed by hand stays the picker's item.
    await editor.locator('.is-leaf').getByLabel('比較值', {exact: true}).fill('3')
    assert.equal(await applied.innerText(), '已套用：5日外投本比前15')
    assert.equal(await editor.locator('.condition-summary').innerText(), '全部符合 AND（5日外投本比全市場排名 小於等於 第 3 名）')
    await shot('screening-foreign-trust')
    const started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await editor.getByRole('button', exact('開始選股')).click()
    const started5 = await started
    assert.equal(started5.status(), 202, await started5.text())
    const run = await started5.json()
    const definition = started5.request().postDataJSON().definition
    assert.deepEqual(definition.condition, {op: 'and', children: [{op: 'lte', left: {field: 'foreign_trust_rank5'}, right: {value: 3}}]})
    assert.deepEqual(definition.sort, {field: 'foreign_trust_capital5'})
    assert.equal(definition.descending, true)
    const result = page.locator('.screening-result')
    await result.getByRole('button', {name: /^符合 · 3$/}).waitFor({timeout: 60000})
    const api = base + '/api/v1'
    let results
    for (let i = 0; i < 60; i++) {
      results = await (await context.request.get(`${api}/screening-runs/${run.id}/results?status=matched&sort=sort_value&page_size=50`)).json()
      if (results.total === 3) break
      await page.waitForTimeout(500)
    }
    assert.equal(results.total, 3)
    // The three largest five-day shares of the market list, in that order.
    const market = await (await context.request.get(`${api}/instruments?listing=current&sort=ft5&page_size=50&date=${results.items[0].date}`)).json()
    assert.deepEqual(results.items.map(i => i.symbol), market.items.slice(0, 3).map(i => i.symbol))
    for (const [i, item] of results.items.entries()) {
      assert.equal(item.values.foreign_trust_rank5, market.items[i].ft_rank5)
      assert.equal(item.values.foreign_trust_capital5, market.items[i].ft_ratio5)
    }
    await page.waitForFunction(first => document.querySelector('.screening-table tbody tr .link-button')?.textContent.startsWith(first), results.items[0].symbol)
    const first = await page.locator('.screening-table tbody tr').first().locator('.screening-values').innerText()
    assert.ok(first.includes(`5日外投本比全市場排名：第 ${results.items[0].values.foreign_trust_rank5} 名`), first)
    assert.ok(first.includes(percent(results.items[0].values.foreign_trust_capital5)), first)
    await shot('screening-foreign-trust-result')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({market: list.body.items.length, run: run.id, matched: results.items.map(i => i.symbol)}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
