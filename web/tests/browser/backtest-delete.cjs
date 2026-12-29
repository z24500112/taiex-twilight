// 刪除舊回測: on 回測結果 the rows picked are deleted once confirmed, one still
// running cannot be picked, and what is left stays. Against TestSitePreview,
// as backtest-result.cjs:
// node tests/browser/backtest-delete.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', api = base + '/api/v1', out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const list = async () => (await (await context.request.get(api + '/backtests?page=1')).json()).items
  try {
    await page.goto(base + '/__qa/enter')
    await page.getByRole('button', exact('回測結果')).click()
    const before = await list()
    const records = page.locator('.backtest-records'), tidy = records.getByRole('group', exact('刪除舊回測'))
    await records.getByRole('button', exact('刪除舊回測')).click()
    await tidy.waitFor()
    // Picked by the page, then by hand; what is running cannot be.
    await tidy.getByRole('button', exact('選本頁全部')).click()
    const busy = before.filter(r => r.batch ? !r.completed && !r.cancelled : ['queued', 'running', 'waiting'].includes(r.state))
    assert.match(await tidy.innerText(), new RegExp(`已選 ${before.length - busy.length} 筆`))
    for (const r of busy) assert.ok(await records.getByLabel(r.batch ? `刪除組合比較報告${r.batch}` : `刪除回測${r.id}`, {exact: true}).isDisabled())
    await tidy.getByRole('button', exact('全部不選')).click()
    assert.ok(await tidy.getByRole('button', exact('刪除所選')).isDisabled())
    const single = before.filter(r => !r.batch && !busy.includes(r)).at(-1)
    assert.ok(single, 'the preview has a backtest that ended')
    if (out) {
      fs.mkdirSync(out, {recursive: true})
      await records.getByLabel(`刪除回測${single.id}`, {exact: true}).check()
      for (const width of [1440, 1024, 820, 560, 390]) {
        await page.setViewportSize({width, height: 900})
        await page.waitForTimeout(300)
        await page.screenshot({path: path.join(out, `list-${width}.png`)})
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `the page scrolls sideways at ${width}`)
      }
      await page.setViewportSize({width: 1440, height: 1000})
    } else await records.getByLabel(`刪除回測${single.id}`, {exact: true}).check()
    // Turned down, nothing goes.
    await tidy.getByRole('button', exact('刪除所選')).click()
    const dialog = page.getByRole('dialog', {name: '刪除 1 筆回測？'})
    assert.match(await dialog.innerText(), /無法復原/)
    if (out) await page.screenshot({path: path.join(out, 'confirm.png')})
    await dialog.getByRole('button', exact('取消')).click()
    assert.equal((await list()).length, before.length)
    await tidy.getByRole('button', exact('刪除所選')).click()
    await dialog.getByRole('button', exact('刪除')).click()
    await records.getByText('已刪除 1 筆回測', {exact: true}).waitFor()
    const after = await list()
    assert.deepEqual(after.map(r => r.batch ? 'b' + r.batch : r.id), before.filter(r => r !== single).map(r => r.batch ? 'b' + r.batch : r.id))
    assert.equal((await context.request.get(`${api}/backtests/${single.id}`)).status(), 404)
    await records.locator(`[data-report="${single.id}"]`).waitFor({state: 'detached'})
    // A comparison's report goes with all of its backtests.
    const batch = before.find(r => r.batch && !busy.includes(r))
    if (batch) {
      await records.getByLabel(`刪除組合比較報告${batch.batch}`, {exact: true}).check()
      await tidy.getByRole('button', exact('刪除所選')).click()
      const all = page.getByRole('dialog', {name: '刪除 1 筆回測？'})
      assert.match(await all.innerText(), /組合比較報告，裡面的每個回測都會刪除/)
      await all.getByRole('button', exact('刪除')).click()
      await records.locator(`[data-report="b${batch.batch}"]`).waitFor({state: 'detached'})
      assert.equal((await context.request.get(`${api}/backtest-batches/${batch.batch}`)).status(), 404)
    }
    await tidy.getByRole('button', exact('完成')).click()
    await records.getByLabel(/^比較回測/).first().waitFor()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ok: true, before: before.length, busy: busy.length, batch: !!batch, after: (await list()).length}))
  } catch (e) {
    if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'failure.png')}).catch(() => {}) }
    throw e
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
