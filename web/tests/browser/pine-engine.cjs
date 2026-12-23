// 腳本通知引擎 (user, 2026-12-24) against TestSitePreview: an administrator
// chooses the engine in 設定; the choice is kept, and a refusal says so.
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
  const panel = page.locator('section.pine-engine')
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await panel.screenshot({path: path.join(out, name + '.png')}) } }
  const kept = () => page.evaluate(async () => (await (await fetch('/api/v1/admin/pine-engine')).json()).mode)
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
    await page.waitForFunction(() => document.querySelector('.pine-engine input:checked')?.value === 'auto')
    assert.equal(await save.isDisabled(), true) // nothing to save
    await panel.getByText('目前使用').waitFor()
    await shot('auto')

    await choose(/只用原本的引擎/)
    await save.click()
    await page.getByText('腳本通知引擎已儲存，從下一檔股票開始生效').waitFor()
    assert.equal(await kept(), 'javascript')
    assert.match(await panel.locator('label.selected').innerText(), /只用原本的引擎\s*目前使用/)
    await panel.getByText(/上次變更/).waitFor()

    // A refusal is told in the form, and the choice in use stays marked.
    await page.route('**/api/v1/admin/pine-engine', route => route.request().method() === 'PUT' ? route.fulfill({status: 500, json: {error: '資料庫忙碌'}}) : route.continue())
    await choose(/全部優先用 Rust/)
    await save.click()
    await panel.getByRole('alert').getByText('沒有儲存：資料庫忙碌').waitFor()
    assert.equal(await kept(), 'javascript')
    await page.unroute('**/api/v1/admin/pine-engine')
    await save.click()
    await page.waitForFunction(() => document.querySelector('.pine-engine label.selected em'))
    assert.equal(await kept(), 'rust')
    assert.equal(await panel.getByRole('alert').count(), 0)

    // With the service up and a finished run.
    await page.route('**/api/v1/admin/pine-engine', route => route.fulfill({json: {mode: 'auto', updated_at: '2026-12-24T01:00:00Z', alive: true, rust: '70bd5dd3133c',
      scripts: {total: 5, enabled: 1, compared: 3, enabled_compared: 1}, last: {date: '2026-12-24', started_at: '2026-12-24T09:41:00Z', completed_at: '2026-12-24T10:52:00Z', done: 1995, rust: 1994}}}))
    await go('管理與設定', '會員管理')
    await go('管理與設定', '設定')
    await panel.getByText('2026-12-24：1,995 檔，1,994 檔用 Rust、1 檔用原本的引擎，共 1 小時 11 分鐘').waitFor()
    await panel.getByText('1 支，其中 1 支已比對相同').waitFor()
    await shot('running')
    await page.emulateMedia({colorScheme: 'light'})
    await page.setViewportSize({width: 390, height: 800})
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'wider than a phone')
    await shot('phone')
    assert.deepEqual(errors, [])
    console.log('pine-engine: ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
