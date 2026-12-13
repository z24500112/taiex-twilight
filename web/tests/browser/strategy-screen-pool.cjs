// 策略研究: a pool that follows a 快速選股 template (research-v15). The
// template is chosen and summed up; 試算 says whether it selects the stock
// that day; the published version backtests, its check telling the scope and
// the screening time; 回測結果 sums the selection up and lists a day's.
// Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/strategy-screen-pool.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const lastWeekday = () => { const d = new Date(); do d.setDate(d.getDate() - 1); while ([0, 6].includes(d.getDay())); return d.toISOString().slice(0, 10) }

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1100}})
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
    await page.getByRole('button', exact('策略研究')).click()
    const editor = page.locator('.strategy-editor')
    await editor.locator('.condition-editor').first().waitFor()
    await page.locator('.strategy-list').getByRole('button', exact('＋建立策略')).click()
    await editor.getByLabel('策略名稱').fill('連動選股驗收')

    // Four ways to choose stocks; the template is for 短線 and 波段 only.
    const modes = editor.getByRole('radiogroup', exact('股票池來源')).getByRole('radio')
    assert.equal(await modes.count(), 4)
    const screenMode = editor.getByRole('radio', {name: /^快速選股範本/})
    await editor.getByLabel('交易類型').selectOption('intraday')
    assert.equal(await screenMode.isDisabled(), true)
    await editor.getByLabel('交易類型').selectOption('short')
    await screenMode.check()
    const select = editor.getByLabel('連動的選股範本')
    await select.selectOption({label: '驗收共用範本'})
    const summary = editor.locator('.strategy-screen-summary')
    assert.match(await summary.innerText(), /範圍：上市、上櫃/)
    assert.match(await summary.innerText(), /條件：.*收盤價/)
    const bar = editor.locator('.strategy-bar')
    assert.match(await bar.innerText(), /快速選股「驗收共用範本」每天選出的股票/)
    // Pine templates cannot be linked; the member's options say so.
    const options = await select.locator('option').allInnerTexts()
    assert.ok(options.includes('驗收共用範本'), options.join('|'))

    // 試算: the template's selection that day comes first.
    await editor.getByLabel('預覽日期').fill(lastWeekday())
    const previewed = page.waitForResponse(r => /\/strategies\/preview$/.test(r.url()))
    await editor.getByRole('button', exact('查看條件值')).click()
    const preview = await (await previewed).json()
    assert.ok(['matched', 'unmatched', 'unknown', 'out'].includes(preview.pool?.status), JSON.stringify(preview.pool))
    assert.match(await editor.locator('.strategy-preview-pool').innerText(), /^連動快速選股：/)
    if (preview.pool.status !== 'matched') {
      assert.match(await editor.locator('.strategy-preview-decision').innerText(), /範本這天沒有選出這檔股票/)
    }
    await shot('strategy-screen-pool')

    // Saved with the template named, published with it pinned.
    const posted = page.waitForResponse(r => /\/strategies$/.test(r.url()) && r.request().method() === 'POST')
    await bar.getByRole('button', exact('保存草稿')).click()
    const sent = (await posted).request().postDataJSON().definition
    assert.equal(sent.screen.name, '驗收共用範本')
    assert.ok(sent.screen.screener_id > 0)
    assert.equal(sent.screen.definition, undefined)
    const versioned = page.waitForResponse(r => /\/strategies\/\d+\/versions$/.test(r.url()) && r.request().method() === 'POST')
    await bar.getByRole('button', exact('發布新版本')).click()
    assert.equal((await versioned).status(), 201)
    await bar.getByRole('status').filter({hasText: '已發布版本 1'}).waitFor()

    // The check tells the scope and the time screening takes; then the run.
    const run = editor.locator('.strategy-section').filter({has: page.locator('.strategy-section-title', {hasText: /^發布與回測$/})})
    await run.getByLabel('開始').fill(new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10))
    await run.getByLabel('結束').fill(lastWeekday())
    await run.getByRole('button', exact('檢查資料與下載量')).click()
    const check = run.locator('.strategy-status').filter({hasText: '連動快速選股：選股後檢查入選股票的資料'})
    await check.waitFor()
    assert.match(await check.innerText(), /選股範圍約 \d+ 檔 · \d+ 個交易日 · 預估選股約 \d+ 分鐘/)
    await run.getByRole('button', exact('開始回測')).click()

    // 回測結果: the selection, and a day's list.
    const pool = page.locator('.backtest-pool')
    await pool.waitFor({timeout: 180000})
    assert.match(await pool.locator('h3').innerText(), /連動快速選股：驗收共用範本/)
    assert.match(await pool.innerText(), /每天入選[\s\S]*平均/)
    assert.match(await pool.innerText(), /曾經入選[\s\S]*實際買過/)
    const dayList = pool.locator('.backtest-pool-day')
    await dayList.locator('table, .small-note').first().waitFor()
    if (await dayList.locator('table').count()) {
      assert.match(await dayList.locator('caption').innerText(), /範圍 \d+ 檔，入選 \d+ 檔/)
    }
    await shot('strategy-screen-pool-backtest')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({pool: preview.pool.status, options: options.length}))
  } catch (e) {
    await shot('strategy-screen-pool-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
