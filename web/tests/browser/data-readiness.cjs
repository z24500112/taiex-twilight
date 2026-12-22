// Before a run whose conditions read data that is not in yet (user,
// 2026-12-22), 快速選股, 二次篩選 and 策略研究 say so, against
// TestSitePreview, where 八大行庫 stops two trading days before the last
// (readiness_test.go, seedLate): the member can leave it, run anyway, or run
// to the last day everything is in for. Conditions on what is in start at once.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/data-readiness.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', api = base + '/api/v1'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const short = date => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage(), errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const csrf = (await (await context.request.get(api + '/auth/me')).json()).csrf
    const call = async (method, where, data) => {
      const r = await context.request.fetch(api + where, {method, headers: {'X-CSRF-Token': csrf, 'Content-Type': 'application/json'}, data})
      assert.ok(r.ok(), where + ' ' + r.status() + ' ' + await r.text())
      return r.json()
    }
    const defaults = (await call('GET', '/rule-fields')).screening_defaults, strategy = (await call('GET', '/rule-fields')).defaults
    const above = field => ({op: 'gt', left: {field}, right: {value: 0}})
    const screen = field => ({...defaults, markets: ['twse', 'tpex'], condition: {op: 'and', children: [above(field), above('close')]}, sort: {field: 'close'}})
    const stamp = Date.now()
    for (const [name, field] of [['驗收行庫', 'bank_net'], ['驗收收盤', 'amount']]) await call('POST', '/screeners', {name: name + stamp, definition: screen(field)})
    const late = await call('POST', '/screening-check', {definition: screen('bank_net')})
    assert.equal(late.items.length, 1); assert.equal(late.items[0].days.length, 2)

    const runs = async () => (await call('GET', '/screening-runs')).items
    const pick = async name => {
      await page.goto(base + '/'); await page.locator('.topbar').waitFor()
      await page.getByRole('button', exact('快速選股')).first().click()
      await page.locator('.strategy-list').getByRole('button', {name: new RegExp('^' + name + stamp)}).click()
    }
    const start = page.getByRole('button', exact('開始選股')), dialog = page.getByRole('dialog', {name: '條件用到的資料還沒更新'})

    // What is late, which condition reads it, and leaving it.
    await pick('驗收行庫')
    const before = (await runs()).length
    await start.click()
    await dialog.waitFor()
    const text = await dialog.innerText()
    for (const part of ['八大行庫買賣超', `${short(late.end)} 還沒有資料，預計`, '開始匯入', '用到的條件：八大行庫淨買賣超', '符合的股票可能比實際少', `改用 ${short(late.complete)}`, `仍然用 ${short(late.end)}`, '先不執行']) assert.ok(text.includes(part), `對話框要有「${part}」：${text}`)
    assert.ok(!text.includes('日行情'), '已到齊的資料不提')
    assert.ok(await dialog.evaluate(d => [...d.querySelectorAll('*')].every(e => e.getBoundingClientRect().right <= d.getBoundingClientRect().right + 1)), '內容不能超出對話框')
    await shot('screening')
    await dialog.getByRole('button', exact('先不執行')).click()
    await dialog.waitFor({state: 'detached'})
    assert.equal((await runs()).length, before, '取消後不執行')
    // The last day all of it is in for.
    await start.click(); await dialog.getByRole('button', {name: /^改用/}).click()
    await page.getByRole('heading', {name: /^選股結果 #/}).waitFor()
    let newest = (await runs())[0]
    assert.equal(newest.date, late.complete)
    // Anyway.
    await start.click(); await dialog.getByRole('button', {name: /^仍然用/}).click()
    await page.waitForFunction(n => document.querySelector('.screening-result h2')?.textContent !== n, `選股結果 #${newest.id}`)
    newest = (await runs())[0]
    assert.equal(newest.date, late.end)
    // A range ends at the earlier day.
    await page.getByLabel('日期模式').selectOption('recent')
    await start.click(); await dialog.getByRole('button', {name: /^改算到/}).click()
    await page.waitForFunction(n => document.querySelector('.screening-result h2')?.textContent !== n, `選股結果 #${newest.id}`)
    newest = (await runs())[0]
    assert.equal(newest.range_end, late.complete)
    // Nothing late: it starts at once.
    await pick('驗收收盤'); await start.click()
    await page.getByRole('heading', {name: /^選股結果 #/}).waitFor()
    assert.equal(await dialog.count(), 0); assert.equal((await runs())[0].date, late.end)

    // 策略研究: beside the check, and again when the backtest starts.
    const saved = await call('POST', '/strategies', {name: '驗收行庫策略' + stamp, definition: {...strategy, type: 'short', symbols: ['2330'], entry: above('bank_net'), exit: above('close'), sort: {field: 'close'}, sets: undefined}})
    await call('POST', `/strategies/${saved.id}/versions`, {})
    await page.evaluate(id => sessionStorage.setItem('open-strategy', id), String(saved.id))
    await page.getByRole('button', exact('策略研究')).first().click()
    const section = page.locator('#strategy-run')
    await section.waitFor()
    if (await section.getByLabel('版本').count() === 0 || !await section.getByLabel('版本').isVisible()) await section.getByRole('button', {name: /發布與回測/}).click()
    await section.getByLabel('版本').selectOption({index: 1})
    await section.getByRole('button', exact('檢查資料與下載量')).click()
    const beside = section.locator('.strategy-behind')
    await beside.waitFor()
    assert.match(await beside.innerText(), /有些資料還沒更新[\s\S]*八大行庫買賣超/)
    await beside.scrollIntoViewIfNeeded(); await shot('strategy-check')
    await section.getByRole('button', {name: /回測$/}).last().click()
    await dialog.waitFor()
    assert.match(await dialog.innerText(), /還補不到的資料會讓回測停在那一天/)
    await shot('strategy')
    await dialog.getByRole('button', {name: /^改算到/}).click()
    await dialog.waitFor({state: 'detached'})
    await page.waitForTimeout(800)
    const backtest = (await call('GET', '/backtests')).items[0]
    assert.equal(backtest.end.slice(0, 10), late.complete)

    // A phone.
    await page.setViewportSize({width: 390, height: 844})
    await pick('驗收行庫'); await start.click(); await dialog.waitFor(); await shot('phone')
    const box = await dialog.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, '手機上要完整看到對話框')
    assert.deepEqual(errors, [])
    console.log('執行前的資料檢查：全部通過')
  } catch (e) { await shot('failed').catch(() => {}); throw e } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
