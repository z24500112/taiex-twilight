// 策略研究: the redesigned editor and a strategy's condition sets. Sets are
// added, copied, removed and restored, reordered, given their own risk
// settings; the draft saves and reloads them; 試算 checks every set; a
// published version backtests, and 回測結果 names each trip's set.
// Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/strategy-sets.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const {fieldValue,fieldOptions} = require('./field-picker.cjs')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const api = base + '/api/v1'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

// The last weekday before today: the preview's prices are on weekdays.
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
    // A name of its own: the test can run again on the same preview.
    const title = '兩套驗收' + String(Date.now()).slice(-6)
    await editor.getByLabel('策略名稱').fill(title)

    // Six numbered sections, each a button that folds it.
    const steps = editor.getByRole('navigation', exact('策略設定步驟')).getByRole('button')
    assert.deepEqual((await steps.allInnerTexts()).map(s => s.replace(/^\d\s*/, '')), ['基本設定', '股票池', '進出場條件', '排序與資金風控', '試算', '發布與回測'])
    const section = title => editor.locator('.strategy-section').filter({has: page.locator('.strategy-section-title', {hasText: new RegExp('^' + title + '$')})})
    const fold = title => section(title).locator('.strategy-section-head button')

    // Sets: the first, then a second named 回檔.
    const tabs = editor.getByRole('tablist', exact('進出場條件套別')).getByRole('tab')
    assert.equal(await tabs.count(), 1)
    await editor.getByRole('button', exact('＋新增一套')).click()
    assert.equal(await tabs.count(), 2)
    assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true')
    await editor.getByLabel('這一套的名稱').fill('回檔')
    assert.match(await tabs.nth(1).innerText(), /第 2 套\s*回檔/)
    assert.match(await editor.locator('.strategy-sets').innerText(), /第一個符合的套別負責這檔股票的進出場與風控/)
    // Each set edits its own entry and exit: two editors, the chosen set's.
    assert.equal(await editor.locator('.condition-editor').count(), 2)

    // A copy follows its original; removed, it can be restored.
    await editor.getByRole('button', exact('複製這一套')).click()
    assert.equal(await tabs.count(), 3)
    assert.equal(await editor.getByLabel('這一套的名稱').inputValue(), '回檔（複製）')
    await editor.getByRole('button', exact('刪除這一套')).click()
    assert.equal(await tabs.count(), 2)
    const removed = editor.locator('.strategy-set-removed')
    assert.match(await removed.innerText(), /已刪除「回檔（複製）」/)
    await removed.getByRole('button', exact('復原')).click()
    assert.equal(await tabs.count(), 3)
    await editor.getByRole('button', exact('刪除這一套')).click()
    assert.equal(await tabs.count(), 2)

    // Order is priority: 回檔 moves first and back.
    await tabs.nth(1).click()
    await editor.getByRole('button', exact('往前')).click()
    assert.match(await tabs.nth(0).innerText(), /回檔/)
    assert.equal(await editor.getByRole('button', exact('往前')).isDisabled(), true)
    await editor.getByRole('button', exact('往後')).click()
    assert.match(await tabs.nth(1).innerText(), /回檔/)

    // 回檔's own risk: 3 days and a 5% stop loss; the rest is the strategy's.
    const risk = editor.locator('.strategy-set-risk')
    assert.match(await risk.locator('summary').innerText(), /沿用共用設定/)
    await risk.locator('summary').click()
    assert.equal(await risk.getByLabel('持有幾個交易日後出場').getAttribute('placeholder'), '沿用 5')
    await risk.getByLabel('持有幾個交易日後出場').fill('3')
    await risk.getByLabel('收盤確認停損（%）').fill('5')
    assert.match(await risk.locator('summary').innerText(), /持有 3 日 · 停損 5/)

    // 回檔 also takes profit by a condition; a position's fields are for it alone.
    await editor.getByRole('button', exact('＋加上停利條件')).click()
    const take = editor.locator('.strategy-risk-condition')
    assert.equal(await take.count(), 1)
    assert.equal(await fieldValue(take.getByLabel('欄位或常數').first()), 'position_return')
    const option = async (scope, id) => (await fieldOptions(scope.getByLabel('欄位或常數').first())).find(o => o.id === id)
    assert.equal((await option(take, 'position_drawdown')).disabled, false)
    const entryEditor = editor.locator('.condition-editor').first()
    const held = await option(entryEditor, 'position_return')
    assert.equal(held.disabled, true)
    assert.match(held.text, /僅停利、停損條件/)
    assert.equal(await editor.getByRole('button', exact('＋加上停損條件')).count(), 1)
    // It is kept while it holds a condition, and added to: half each time, once.
    await editor.getByRole('button', exact('＋加上續抱條件')).click()
    await editor.getByRole('button', exact('＋加上加碼條件')).click()
    assert.equal(await editor.locator('.strategy-risk-condition').count(), 3)
    const adds = editor.locator('.strategy-add-settings')
    assert.equal(await adds.getByLabel('每檔最多加碼次數').getAttribute('placeholder'), '沿用 2')
    await adds.getByLabel('每檔最多加碼次數').fill('1')
    await adds.getByLabel(/每次加碼比例/).fill('50')
    assert.match(await risk.locator('summary').innerText(), /可續抱 · 加碼最多 1 次、每次 50/)
    await shot('strategy-sets')

    // Folded, a section shows its summary.
    await fold('進出場條件').click()
    assert.equal(await fold('進出場條件').getAttribute('aria-expanded'), 'false')
    assert.match(await fold('進出場條件').innerText(), /2 套：第 1 套、回檔/)
    assert.equal(await section('進出場條件').locator('.strategy-section-body').isHidden(), true)
    await fold('進出場條件').click()
    assert.equal(await fold('進出場條件').getAttribute('aria-expanded'), 'true')

    // The bar keeps the strategy in a line, and marks what is unsaved or wrong.
    const bar = editor.locator('.strategy-bar')
    assert.match(await bar.innerText(), /短線 · 上市＋上櫃全部股票 · 2 套進出場 · 最多 \d+ 檔/)
    assert.match(await bar.innerText(), /有尚未保存的修改/)
    const save = bar.getByRole('button', exact('保存草稿')), publish = bar.getByRole('button', exact('發布新版本'))
    await editor.getByLabel('策略名稱').fill('')
    assert.equal(await save.isDisabled(), true)
    assert.equal(await editor.locator('.strategy-steps button.has-problem').count(), 1)
    assert.match(await bar.innerText(), /請輸入策略名稱/)
    await editor.getByLabel('策略名稱').fill(title)
    assert.equal(await editor.locator('.strategy-steps button.has-problem').count(), 0)

    // Saved: the first set is the entry and exit, the sets are listed.
    const posted = page.waitForResponse(r => /\/strategies$/.test(r.url()) && r.request().method() === 'POST')
    await save.click()
    const response = await posted
    assert.equal(response.status(), 200)
    const sent = response.request().postDataJSON().definition
    assert.equal(sent.sets.length, 2)
    assert.deepEqual({name: sent.sets[1].name, hold: sent.sets[1].hold_days, stop: sent.sets[1].stop_loss, take: sent.sets[1].take_profit}, {name: '回檔', hold: 3, stop: .05, take: undefined})
    assert.deepEqual(sent.entry, sent.sets[0].entry)
    assert.match(JSON.stringify(sent.sets[1].take_profit_if), /position_return/)
    assert.equal(sent.sets[1].stop_loss_if, undefined)
    assert.match(JSON.stringify(sent.sets[1].hold_if), /"sma"/)
    assert.match(JSON.stringify(sent.sets[1].add_if), /position_return/)
    assert.deepEqual([sent.sets[1].max_adds, sent.sets[1].add_ratio], [1, .5])
    await bar.getByRole('status').filter({hasText: '草稿已保存'}).waitFor()
    assert.match(await bar.innerText(), /草稿已是最新內容/)
    const sid = (await response.json()).id

    // Reloaded, the strategy has both sets and nothing unsaved.
    await page.reload()
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('策略研究')).click()
    await page.locator('.strategy-list').getByRole('button', {name: new RegExp('^' + title)}).click()
    assert.equal(await tabs.count(), 2)
    await tabs.nth(1).click()
    assert.equal(await editor.getByLabel('這一套的名稱').inputValue(), '回檔')
    assert.match(await editor.locator('.strategy-set-risk summary').innerText(), /持有 3 日 · 停損 5/)
    assert.match(await bar.innerText(), /草稿已是最新內容/)
    assert.match(await page.locator('.strategy-list').innerText(), new RegExp(title + '\\s*短線 · 2 套'))

    // 試算: each set on the day, and the set the stock would enter by.
    await editor.getByLabel('預覽日期').fill(lastWeekday())
    const previewed = page.waitForResponse(r => /\/strategies\/preview$/.test(r.url()))
    await editor.getByRole('button', exact('查看條件值')).click()
    const preview = await (await previewed).json()
    assert.equal(preview.sets.length, 2)
    const rows = editor.locator('.strategy-preview-set')
    assert.equal(await rows.count(), 2)
    assert.match(await rows.nth(1).locator('summary').innerText(), /回檔/)
    const decision = await editor.locator('.strategy-preview-decision').innerText()
    const chosen = preview.sets.findIndex(s => s.entry.result === true)
    if (preview.sets.findIndex(s => s.entry.result == null) < 0) {
      assert.equal(decision, chosen < 0 ? '這天沒有任何一套的進場條件成立。' : `這天會用「${['第 1 套', '回檔'][chosen]}」進場，之後依這一套出場。`)
    }
    await shot('strategy-preview')

    // Published and backtested: 回測結果 compares the sets.
    const versioned = page.waitForResponse(r => /\/strategies\/\d+\/versions$/.test(r.url()) && r.request().method() === 'POST')
    await publish.click()
    assert.equal((await versioned).status(), 201)
    await bar.getByRole('status').filter({hasText: '已發布版本 1'}).waitFor()
    const run = section('發布與回測')
    await run.getByLabel('開始').fill(new Date(Date.now() - 200 * 864e5).toISOString().slice(0, 10))
    await run.getByLabel('結束').fill(lastWeekday())
    await run.getByRole('button', exact('檢查資料與下載量')).click()
    await run.locator('.strategy-status').filter({hasText: /資料檢查/}).waitFor()
    await run.getByRole('button', {name: /回測$/}).click()
    await page.locator('.backtest-result').waitFor()
    await page.locator('.backtest-result figcaption', {hasText: '各套進出場條件'}).waitFor({timeout: 120000})
    const table = page.locator('.backtest-result figure', {has: page.locator('figcaption', {hasText: '各套進出場條件'})})
    assert.match(await table.innerText(), /第 1 套/)
    assert.match(await table.innerText(), /回檔/)
    const trips = page.locator('.backtest-trips').first()
    if (await page.getByRole('combobox', exact('套別')).count()) {
      await page.getByRole('combobox', exact('套別')).selectOption({label: '回檔'})
      const names = await trips.locator('tbody tr').evaluateAll(rows => rows.map(r => r.children[9]?.textContent))
      assert.ok(names.every(n => n === '回檔'), names.join(','))
    }
    await shot('strategy-sets-backtest')

    // On a phone the editor stays inside the screen, the bar at its bottom.
    await page.setViewportSize({width: 390, height: 844})
    await page.getByRole('button', exact('策略研究')).click().catch(async () => {
      await page.getByRole('button', {name: /選單/}).first().click(); await page.getByRole('button', exact('策略研究')).click()
    })
    await editor.locator('.strategy-bar').waitFor()
    const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth)
    assert.ok(overflow <= 1, 'horizontal overflow ' + overflow)
    await shot('strategy-sets-phone')

    assert.deepEqual(errors, [])
    console.log(JSON.stringify({strategy: sid, sets: sent.sets.length, preview: preview.sets.map(s => s.entry.result)}))
  } catch (e) {
    await shot('strategy-sets-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
