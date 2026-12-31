// 刪除選股紀錄 (user, 2026-12-31): the records picked over the pages go after a
// question, the one shown above closes with them, a refinement of a deleted
// one stays and says so, and what cannot be deleted says why. Against
// TestSitePreview (see screening-history.cjs):
// node tests/browser/screening-delete.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport: {width: 1440, height: 950}, reducedMotion: 'reduce'})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (name, target) => { if (out) { fs.mkdirSync(out, {recursive: true}); await (target || page).screenshot({path: path.join(out, name + '.png')}) } }
  const api = (method, url, body) => page.evaluate(async ([method, url, body]) => {
    const me = await (await fetch('/api/v1/auth/me')).json()
    const r = await fetch('/api/v1' + url, {method, headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf}, body: body && JSON.stringify(body)})
    return {status: r.status, ...await r.json()}
  }, [method, url, body])
  const done = async run => { for (let i = 0; i < 200; i++) { const r = await api('GET', '/screening-runs/' + run); if (r.state === 'completed') return r; await page.waitForTimeout(100) } throw Error(`#${run} did not finish`) }
  try {
    await page.goto(base + '/__qa/enter'); await page.goto(base + '/')
    const definition = (await api('GET', '/screeners')).items[0].definition
    const start = async body => { const r = await api('POST', '/screening-runs', body); assert.equal(r.status, 202, JSON.stringify(r)); await done(r.id); return r.id }
    const all = {...definition, condition: {op: 'gt', left: {field: 'close'}, right: {value: 1}}, symbols: [], watch_only: false}
    const parent = await start({definition: all, recent: 5, name: '刪除驗收・區間'}), child = await start({definition: all, parent_run_id: parent, scope: 'range', name: '刪除驗收・二次'})
    const more = []
    for (let i = 0; i < 11; i++) more.push(await start({definition: all, name: '刪除驗收・單日'}))
    const before = (await api('GET', '/screening-runs?page=1&page_size=10')).total

    await page.goto(base + '/?screen_run=' + parent)
    await page.getByRole('button', exact('快速選股')).click()
    const history = page.locator('.screening-history'), box = run => history.getByRole('checkbox', exact(`刪除選股紀錄 #${run}`))
    if (!await history.evaluate(d => d.open)) await history.locator('summary').click()
    await history.locator('tbody tr').first().waitFor()
    await page.locator('.screening-result h2', {hasText: `#${parent}`}).waitFor()
    assert.equal(await history.getByRole('checkbox').count(), 0, 'nothing to pick until asked for')
    await history.getByRole('button', exact('刪除選股紀錄')).click()
    const bar = history.getByRole('group', exact('刪除選股紀錄')), chosen = bar.locator('span[aria-live]')
    assert.equal(await bar.getByRole('button', exact('刪除所選')).isDisabled(), true)
    // A page at a time, kept over the pages.
    await bar.getByRole('button', exact('選本頁全部')).click()
    assert.equal(await chosen.innerText(), '已選 10 筆')
    await box(more[10]).uncheck()
    await history.getByRole('button', exact('下一頁')).click()
    await box(parent).waitFor()
    await bar.getByRole('button', exact('選本頁的區間選股')).click()
    assert.equal(await box(parent).isChecked() && await box(child).isChecked(), true)
    await box(child).uncheck()
    const picked = Number((await chosen.innerText()).match(/\d+/)[0])
    assert.ok(picked >= 10)
    await shot('picking', history)

    // Asked first; no is no.
    await bar.getByRole('button', exact('刪除所選')).click()
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({hasText: '無法復原'})
    await dialog.waitFor()
    assert.match(await dialog.innerText(), new RegExp(`刪除 ${picked} 筆選股紀錄？`))
    await shot('asked')
    await dialog.getByRole('button', exact('取消')).click()
    await dialog.waitFor({state: 'detached'})
    assert.equal((await api('GET', '/screening-runs?page=1&page_size=10')).total, before)

    // One of them cannot be: it stays picked, with the reason, and the others go.
    const refused = `**/api/v1/screening-runs/${more[9]}`
    await page.route(refused, route => route.request().method() === 'DELETE' ? route.fulfill({status: 409, contentType: 'application/json', body: '{"error":"選股還在計算，等它結束後才能刪除"}'}) : route.continue())
    await bar.getByRole('button', exact('刪除所選')).click()
    await dialog.getByRole('button', exact('刪除')).click()
    const note = history.locator('.notice[role=status]')
    await note.waitFor()
    assert.equal(await note.innerText(), `已刪除 ${picked - 1} 筆；1 筆沒有刪除。#${more[9]}：選股還在計算，等它結束後才能刪除`)
    assert.equal(await chosen.innerText(), '已選 1 筆')
    assert.equal((await api('GET', '/screening-runs?page=1&page_size=10')).total, before - picked + 1)
    assert.equal((await api('GET', '/screening-runs/' + parent)).status, 404)
    // The result shown above was one of them.
    assert.equal(await page.locator('.screening-result').count(), 0)
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).has('screen_run')), false)
    await page.unroute(refused)
    await bar.getByRole('button', exact('刪除所選')).click()
    await dialog.getByRole('button', exact('刪除')).click()
    await page.waitForFunction(() => document.querySelector('.screening-history .notice[role=status]')?.innerText === '已刪除 1 筆選股紀錄')
    await bar.getByRole('button', exact('完成')).click()
    assert.equal(await history.getByRole('checkbox').count(), 0)

    // What refined the deleted one is whole, and names it.
    const row = history.locator('tbody tr').filter({has: page.getByRole('button', exact(`開啟選股結果 #${child}`))})
    await row.waitFor()
    assert.equal(await row.locator('.refine-tag').innerText(), `二次篩選 #${parent}（已刪除）`)
    await row.getByRole('button', exact(`開啟選股結果 #${child}`)).click()
    await page.locator('.screening-result h2', {hasText: `#${child}`}).waitFor()
    await page.locator('.screening-result .screening-state.done').waitFor()
    assert.equal(await page.getByRole('button', {name: /返回上一輪/}).count(), 0)
    assert.equal(await page.locator('.refine-lineage').count(), 0)

    // At every width, both ways of the bar.
    for (const [width, height] of [[1920, 950], [1100, 800], [768, 1000], [390, 844]]) {
      await page.setViewportSize({width, height})
      await shot('closed-' + width, history)
      await history.getByRole('button', exact('刪除選股紀錄')).click()
      const wide = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.screening-tidy > *')].map(e => { const r = e.getBoundingClientRect(), p = e.parentElement.getBoundingClientRect(); return Math.round(Math.max(p.left - r.left, r.right - p.right, 0)) })])
      assert.ok(wide.every(v => v <= 0), `${width}: ${wide}`)
      await shot('open-' + width, history)
      await bar.getByRole('button', exact('完成')).click()
    }
    assert.deepEqual(errors, [])
    console.log('screening delete ok')
  } catch (e) {
    if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'failed.png'), fullPage: true}) }
    throw e
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
