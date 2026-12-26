// 腳本通知引擎 (user, 2026-12-24) and 進階分析引擎 (2026-12-26) against
// TestSitePreview: an administrator chooses the engine in 設定; the choice is kept, and a refusal says so.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/pine-engine.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const card = title => page.locator('section.pine-engine', {has: page.getByRole('heading', {name: title, exact: true})})
  const panel = card('腳本通知引擎'), chart = card('進階分析引擎')
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await panel.screenshot({path: path.join(out, name + '.png')}) } }
  const kept = () => page.evaluate(async () => (await (await fetch('/api/v1/admin/pine-engine')).json()).engine)
  const choose = name => panel.getByRole('radio', {name}).check()
  const save = panel.getByRole('button', {name: '儲存設定'})
  // The menu keeps its groups folded.
  const go = async (group, name) => {
    const item = page.getByRole('button', {name, exact: true}).first()
    if (!await item.isVisible()) await page.getByRole('button', {name: group}).first().click()
    await item.click()
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await go('管理與設定', '設定')
    await panel.waitFor()
    await page.waitForFunction(() => document.querySelector('input[name="/admin/pine-engine"]:checked')?.value === 'javascript')
    assert.equal(await save.isDisabled(), true) // nothing to save
    await panel.getByText('目前使用').waitFor()
    await shot('first')

    // A refusal is told in the form, and the engine in use stays marked.
    await page.route('**/api/v1/admin/pine-engine', route => route.request().method() === 'PUT' ? route.fulfill({status: 500, json: {error: '資料庫忙碌'}}) : route.continue())
    await choose(/Rust 引擎/)
    await save.click()
    await panel.getByRole('alert').getByText('沒有儲存：資料庫忙碌').waitFor()
    assert.equal(await kept(), 'javascript')
    await page.unroute('**/api/v1/admin/pine-engine')
    await save.click()
    await page.getByText('腳本通知引擎已儲存，從下一檔股票開始生效').waitFor()
    assert.equal(await kept(), 'rust')
    assert.equal(await panel.getByRole('alert').count(), 0)
    assert.match(await panel.locator('label.selected').innerText(), /Rust 引擎\s*目前使用/)
    await panel.getByText(/上次變更/).waitFor()

    // With the service up and a finished run.
    await page.route('**/api/v1/admin/pine-engine', route => route.fulfill({json: {engine: 'rust', updated_at: '2026-12-24T01:00:00Z', alive: true, installed: true,
      last: {date: '2026-12-24', started_at: '2026-12-24T09:41:00Z', completed_at: '2026-12-24T10:52:00Z', done: 1995, rust: 1994}}}))
    await go('管理與設定', '會員管理')
    await go('管理與設定', '設定')
    await panel.getByText('最近一次全市場執行 2026-12-24：1,995 檔，1,994 檔用 Rust 引擎，共 1 小時 11 分鐘').waitFor()
    assert.equal(await panel.getByText(/沒有回應|沒有安裝/).count(), 0)
    await shot('running')
    await page.emulateMedia({colorScheme: 'light'})
    await page.setViewportSize({width: 390, height: 800})
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'wider than a phone')
    await shot('phone')

    // The stock page's own choice: Rust until it is changed, and the files a
    // page needs for it are there only then.
    const files = () => page.evaluate(async () => (await Promise.all(['/pine-engine.wasm', '/pine-rust-worker.js'].map(f => fetch(f)))).map(r => r.status))
    assert.match(await chart.locator('label.selected').innerText(), /Rust 引擎\s*目前使用/)
    const served = await files()
    assert.equal(await chart.getByText('沒有附上 Rust 引擎').count(), served[0] === 200 ? 0 : 1)
    await page.setViewportSize({width: 1440, height: 1000})
    if (out) await chart.screenshot({path: path.join(out, 'chart.png')})
    await chart.getByRole('radio', {name: /^原本的引擎/}).check()
    await chart.getByRole('button', {name: '儲存設定'}).click()
    await page.getByText('進階分析引擎已儲存，重新整理網頁後生效').waitFor()
    assert.deepEqual(await files(), [404, 404])
    await chart.getByRole('radio', {name: /^Rust 引擎/}).check()
    await chart.getByRole('button', {name: '儲存設定'}).click()
    await page.waitForFunction(async () => (await (await fetch('/api/v1/admin/pine-chart-engine')).json()).engine === 'rust')
    assert.deepEqual(await files(), served)
    await page.setViewportSize({width: 390, height: 800})
    assert.equal(await chart.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'wider than a phone')
    if (out) await chart.screenshot({path: path.join(out, 'chart-phone.png')})
    assert.deepEqual(errors, [])
    console.log('pine-engine: ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
