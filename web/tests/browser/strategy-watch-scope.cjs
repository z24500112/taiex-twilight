// 策略研究: a stock pool of the watchlist only, fixed when a version is
// published, and condition blocks moved by dragging in the entry and exit
// editors. Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/strategy-watch-scope.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const {pickField} = require('./field-picker.cjs')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const api = base + '/api/v1'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 2200}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png')})
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const {csrf} = await (await context.request.get(api + '/auth/me')).json()
    const watch = async symbol => assert.equal((await context.request.put(`${api}/watchlists/${symbol}`, {headers: {'X-CSRF-Token': csrf}})).status(), 200)
    const watched = async () => (await (await context.request.get(api + '/watchlists')).json()).items.map(i => i.symbol).sort()
    const before = await watched()
    for (const symbol of ['2330', '6488']) await watch(symbol)
    const pool = [...new Set([...before, '2330', '6488'])].sort()

    await page.getByRole('button', exact('策略研究')).click()
    const editor = page.locator('.strategy-editor')
    await editor.locator('.condition-editor').first().waitFor()
    await editor.getByLabel('策略名稱').fill('自選股策略驗收')
    // The pool is chosen among four cards; the watchlist is one of them.
    const modes = editor.getByRole('radiogroup', exact('股票池來源')).getByRole('radio')
    assert.equal(await modes.count(), 4)
    assert.equal(await editor.locator('.strategy-watch-scope').count(), 0)
    await editor.getByRole('radio', {name: /^自選股/}).check()
    const scope = editor.locator('.strategy-watch-scope')
    await scope.waitFor()
    assert.equal(await scope.getByRole('radio', exact('全部自選股')).isChecked(), true)
    assert.ok(await editor.locator('label', {hasText: '再限定股票代號（選填，空白為全部自選股）'}).count())
    assert.equal(await editor.locator('label', {hasText: /^市場/}).count(), 0)
    assert.match(await scope.innerText(), /發布版本時，當時的自選股會固定成該版本的股票清單/)
    // A group choice needs a group before the draft can be saved.
    const save = editor.getByRole('button', exact('保存草稿')), publish = editor.getByRole('button', exact('發布新版本'))
    await scope.getByRole('radio', exact('指定群組')).check()
    await scope.getByText('請至少選擇一個自選群組').waitFor()
    assert.equal(await save.isDisabled(), true)
    await scope.getByRole('checkbox', {name: /^預設群組/}).check()
    await scope.getByText('請至少選擇一個自選群組').waitFor({state: 'detached'})
    assert.equal(await save.isDisabled(), false)
    await shot('strategy-watch-scope')
    await scope.getByRole('radio', exact('全部自選股')).check()

    // Publishing fixes the stocks watched now in the version.
    const published = async () => {
      const done = page.waitForResponse(r => /\/strategies\/\d+\/versions$/.test(r.url()) && r.request().method() === 'POST')
      await publish.click()
      const response = await done
      assert.equal(response.status(), 201, await response.text())
      const sid = Number(response.url().match(/strategies\/(\d+)\//)[1])
      return {sid, version: await response.json()}
    }
    const first = await published()
    await editor.getByRole('status').filter({hasText: '已發布版本 1'}).waitFor()
    const versions = async sid => (await (await context.request.get(`${api}/strategies/${sid}/versions`)).json()).items
    let list = await versions(first.sid)
    const today = list[0].definition.watched_on
    assert.match(today, /^\d{4}-\d\d-\d\d$/)
    assert.deepEqual({symbols: list[0].definition.symbols, watch: list[0].definition.watch_only}, {symbols: pool, watch: true})
    const line = editor.locator('.strategy-version-pool')
    await line.waitFor()
    assert.equal(await line.innerText(), `此版本的股票池：${pool.length} 檔，是 ${today} 發布時的自選股。`)
    // The draft itself holds no list of stocks.
    const drafts = (await (await context.request.get(api + '/strategies')).json()).items
    const draft = drafts.find(s => s.id === first.sid).draft
    assert.deepEqual({watch: draft.watch_only, symbols: draft.symbols || [], on: draft.watched_on}, {watch: true, symbols: [], on: undefined})
    // A stock watched later reaches the next version, not the first.
    if (!pool.includes('2317')) await watch('2317')
    await published()
    list = await versions(first.sid)
    assert.deepEqual(list.map(v => v.definition.symbols.length), [[...new Set([...pool, '2317'])].length, pool.length])

    // The entry and exit conditions are two editors: blocks move within each.
    const editors = editor.locator('.condition-editor')
    assert.equal(await editors.count(), 2)
    const entry = editors.nth(0), exit = editors.nth(1)
    const block = (scope, id) => scope.locator(`[data-condition-path="${id}"]`)
    await block(entry, '').locator(':scope > .condition-children > .condition-actions').getByRole('button', exact('＋新增條件')).click()
    await pickField(block(entry, '1').getByLabel('欄位或常數').nth(0),'volume_lots')
    await pickField(block(entry, '1').getByLabel('欄位或常數').nth(1),'$constant')
    const summary = () => editor.locator('h4', {hasText: '進場條件'}).locator('xpath=following-sibling::p[1]').innerText()
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20) 且 成交張數 大於 0）')
    const grip = await block(entry, '1').locator(':scope > .condition-top .condition-drag').boundingBox()
    const hold = async (x, y) => {
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await page.mouse.down()
      await page.mouse.move(grip.x + 20, grip.y + 20, {steps: 3})
      await page.mouse.move(x, y, {steps: 14})
    }
    // Over the exit editor there is nowhere to land.
    const other = await block(exit, '0').boundingBox()
    await hold(other.x + other.width / 2, other.y + 30)
    assert.equal(await editor.locator('.condition-drop-line').count(), 0)
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20) 且 成交張數 大於 0）')
    // Above the first entry condition it lands.
    const target = await block(entry, '0').boundingBox()
    await hold(target.x + target.width / 2, target.y + 30)
    assert.equal(await entry.locator('.condition-drop-line').count(), 1)
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（成交張數 大於 0 且 收盤價 大於 簡單移動平均線 SMA(20)）')
    await shot('strategy-drag')
    // The moved order is what the draft saves.
    const saved = page.waitForResponse(r => /\/strategies\/\d+$/.test(r.url()) && r.request().method() === 'PUT')
    await save.click()
    const body = (await saved).request().postDataJSON().definition
    assert.deepEqual(body.entry.children.map(c => c.left.field), ['volume_lots', 'close'])
    assert.equal(body.watch_only, true)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({strategy: first.sid, pool, versions: list.map(v => v.version)}))
  } catch (e) {
    await shot('strategy-watch-scope-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
