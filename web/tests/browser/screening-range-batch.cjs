// A fixed span of trading days in quick screening, handled as a whole: every
// day's matches join a watchlist group at once, and a refinement judges every
// day from that day's own matches. Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/screening-range-batch.cjs [screenshot dir]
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
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png'), fullPage: true})
  }
  const json = async url => (await context.request.get(url)).json()
  // The stocks a run matched on any of its days, and each day's count.
  const matches = async run => {
    const progress = await json(`${api}/screening-runs/${run}`)
    const symbols = new Set(), days = []
    for (const day of progress.days) {
      const results = await json(`${api}/screening-runs/${run}/results?status=matched&page_size=100&date=${day.date}`)
      for (const item of results.items) symbols.add(item.symbol)
      days.push({date: day.date, matched: results.total, candidates: day.total})
    }
    return {progress, symbols: [...symbols].sort(), days}
  }
  const result = page.locator('.screening-result')
  const whole = result.getByRole('group', {name: '整個區間一次處理'})
  const batch = whole.getByRole('button', {name: /^批次加入自選群組/})
  const refineAll = whole.getByRole('button', exact('二次篩選整個區間'))
  const added = async dialog => {
    const pending = page.waitForResponse(r => /\/screening-runs\/\d+\/watchlist$/.test(r.url()))
    await dialog.locator('footer').getByRole('button', {name: '加入自選群組'}).click()
    const response = await pending
    assert.equal(response.status(), 200, await response.text())
    await dialog.getByRole('status').waitFor()
    return {request: response.request().postDataJSON(), body: await response.json(), status: await dialog.getByRole('status').innerText()}
  }
  // On a phone the dialog stays inside the screen and each choice is a radio beside its text.
  const fitsPhone = async (dialog, name) => {
    await page.setViewportSize({width: 390, height: 844})
    const layout = await dialog.evaluate(d => {
      const r = d.getBoundingClientRect()
      return {inside: r.left >= 0 && r.right <= innerWidth + 0.5 && d.scrollWidth <= d.clientWidth + 1,
        radios: [...d.querySelectorAll('.screening-watch-scope label')].map(label => {
          const input = label.querySelector('input').getBoundingClientRect(), box = label.getBoundingClientRect()
          return {width: Math.round(input.width), left: Math.round(input.left - box.left)}
        })}
    })
    assert.ok(layout.inside, name + ' fits a phone')
    assert.deepEqual(layout.radios, [{width: 18, left: 0}, {width: 18, left: 0}], name + ' radios')
    if (out) await page.screenshot({path: path.join(out, name + '-390.png')})
    await page.setViewportSize({width: 1440, height: 1000})
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('快速選股')).click()
    const editor = page.locator('.screener-editor')
    // Close above 150, over the last five trading days.
    await pickField(editor.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await editor.getByLabel('比較值', {exact: true}).fill('150')
    await editor.locator('label', {hasText: /^日期模式/}).locator('select').selectOption('recent')
    await editor.locator('label', {hasText: /^天數/}).locator('select').selectOption('5')
    await editor.locator('.recent-span').filter({hasText: '5 個交易日'}).waitFor()
    let started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await editor.getByRole('button', exact('開始選股')).click()
    const parent = await (await started).json()
    await result.getByRole('heading', {name: '選股結果 #' + parent.id, exact: true}).waitFor()
    // While the days are still being judged the whole range waits.
    await whole.waitFor()
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('.range-actions button')].find(b => b.textContent.startsWith('批次加入自選群組'))
      return b && !b.disabled
    }, null, {timeout: 60000})
    const first = await matches(parent.id)
    assert.equal(first.days.length, 5)
    assert.equal(first.progress.matched_symbols, first.symbols.length)
    const total = first.days.reduce((sum, d) => sum + d.matched, 0)
    assert.ok(first.symbols.length > 0 && total > first.symbols.length, `stocks matched on several days: ${total} rows, ${first.symbols.length} stocks`)
    assert.equal((await whole.locator('b').innerText()).replace(/\s+/g, ' '), `整個區間 · 5 個交易日 · 共 ${first.symbols.length} 檔`)
    assert.equal(await batch.innerText(), `批次加入自選群組（${first.symbols.length} 檔）`)
    await shot('range-actions')

    // Every day's matches join a new group at once, each stock once.
    await batch.click()
    let dialog = page.getByRole('dialog', {name: '加入自選群組'})
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('heading').innerText(), `加入自選群組 · 整個區間共 ${first.symbols.length} 檔`)
    const scopes = dialog.getByRole('radio')
    assert.equal(await scopes.nth(1).isChecked(), true, 'opens on the whole range')
    assert.match(await dialog.locator('.screening-watch-scope').innerText(), new RegExp(`整個區間 ${first.days[0].date} ～ ${first.days[4].date}（5 個交易日，共 ${first.symbols.length} 檔；同一檔在多天符合只加入一次）`))
    await dialog.getByLabel('同時新增群組').check()
    const name = await dialog.getByLabel('新群組名稱').inputValue()
    assert.match(name, new RegExp(`^選股 #${parent.id} \\d\\d/\\d\\d–\\d\\d/\\d\\d$`))
    await shot('range-watch-dialog')
    await fitsPhone(dialog, 'range-watch-dialog')
    let call = await added(dialog)
    assert.deepEqual({scope: call.request.scope, date: call.request.date}, {scope: 'range', date: undefined})
    assert.equal(call.body.added, first.symbols.length)
    assert.ok(call.status.includes(`已加入 ${first.symbols.length} 檔到「${name}」`), call.status)
    await dialog.getByRole('button', exact('完成')).click()
    await dialog.waitFor({state: 'detached'})
    const groups = await json(api + '/watchlist-groups')
    const group = groups.items.find(g => g.name === name)
    assert.equal(group.count, first.symbols.length)

    // The whole range again, with one more condition: close above 250.
    await refineAll.click()
    const refine = page.getByRole('dialog', {name: '二次篩選'})
    await refine.waitFor()
    assert.equal(await refine.getByRole('radio').nth(1).isChecked(), true, 'opens on the whole range')
    assert.ok((await refine.locator('header small').innerText()).includes(`整個區間（${first.days[0].date} ～ ${first.days[4].date}，5 個交易日）`))
    assert.ok((await refine.locator('.refine-steps').innerText()).includes(`5 個交易日合計符合 ${total} 筆`))
    // 快速套用 in the refinement opens the same picker over the dialog and adds to the new conditions.
    const picker = page.getByRole('dialog', {name: '快速套用條件'})
    await refine.getByRole('button', exact('快速套用')).click()
    await picker.waitFor()
    assert.deepEqual(await picker.locator('.quick-apply-item b').allInnerTexts(),
      ['布林多喇叭', '布林空喇叭', '1日外投本比前15', '5日外投本比前15', '10日外投本比前15', '20日外投本比前15',
        '所屬產業資金流入前5', '所屬產業法人買超前5', '所屬產業主力買超前5'])
    await picker.getByRole('checkbox', {name: /^1日外投本比前15/}).check()
    await picker.getByRole('button', exact('套用')).click()
    await picker.waitFor({state: 'detached'})
    assert.equal(await refine.locator('.quick-apply-applied').innerText(), '已套用：1日外投本比前15')
    assert.equal(await refine.locator('.refine-added .is-leaf').count(), 1)
    // Taken out again, the refinement has no condition yet.
    await refine.getByRole('button', exact('快速套用')).click()
    await picker.getByRole('checkbox', {name: /^1日外投本比前15/}).uncheck()
    await picker.getByRole('button', exact('套用')).click()
    await picker.waitFor({state: 'detached'})
    await refine.waitFor()
    const condition = refine.locator('.refine-added')
    await condition.getByRole('button', {name: '＋新增條件'}).click()
    await pickField(condition.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await condition.getByLabel('比較值', {exact: true}).fill('250')
    const run = refine.getByRole('button', {name: /^執行二次篩選/})
    assert.equal(await run.innerText(), `執行二次篩選（${total} 筆候選）`)
    await shot('range-refine-dialog')
    await fitsPhone(refine, 'range-refine-dialog')
    // Back on the day on screen the candidates are that day's stocks.
    await refine.getByRole('radio').nth(0).check()
    assert.equal(await run.innerText(), `執行二次篩選（${first.days[4].matched} 檔候選）`)
    await refine.getByRole('radio').nth(1).check()
    started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await run.click()
    const response = await started
    assert.equal(response.status(), 202, await response.text())
    const sent = response.request().postDataJSON()
    assert.deepEqual({scope: sent.scope, date: sent.date, parent: sent.parent_run_id}, {scope: 'range', date: undefined, parent: parent.id})
    const child = await response.json()
    assert.equal(child.total, total)
    await result.getByRole('heading', {name: '二次篩選結果 #' + child.id, exact: true}).waitFor()
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('.range-actions button')].find(b => b.textContent.startsWith('批次加入自選群組'))
      return b && !b.disabled
    }, null, {timeout: 60000})
    const second = await matches(child.id)
    // The same five days, each judged from the stocks the first round matched that day.
    assert.deepEqual(second.days.map(d => d.date), first.days.map(d => d.date))
    assert.deepEqual(second.days.map(d => d.candidates), first.days.map(d => d.matched))
    assert.ok(second.symbols.length > 0 && second.symbols.length < first.symbols.length, `refined ${second.symbols.length} of ${first.symbols.length}`)
    assert.ok(second.symbols.every(s => first.symbols.includes(s)))
    assert.equal(await result.getByLabel('查看交易日').locator('option').count(), 5)
    assert.equal((await whole.locator('b').innerText()).replace(/\s+/g, ' '), `整個區間 · 5 個交易日 · 共 ${second.symbols.length} 檔`)
    assert.ok((await result.locator('.refine-lineage').innerText()).includes('#' + parent.id))
    await shot('range-refined')

    // The refinement's whole range joins the default group.
    await batch.click()
    dialog = page.getByRole('dialog', {name: '加入自選群組'})
    assert.equal(await dialog.getByRole('heading').innerText(), `加入自選群組 · 整個區間共 ${second.symbols.length} 檔`)
    assert.match(await dialog.getByLabel('新群組名稱').inputValue(), new RegExp(`^二次篩選 #${child.id} \\d\\d/\\d\\d–\\d\\d/\\d\\d$`))
    await dialog.getByRole('checkbox', {name: /^預設群組/}).check()
    call = await added(dialog)
    assert.equal(call.request.scope, 'range')
    assert.equal(call.body.added + call.body.existing, second.symbols.length)
    await dialog.getByRole('button', exact('完成')).click()

    // The record list holds both runs, newest first, and opens the first one again.
    const history = page.locator('.screening-history')
    const records = history.locator('tbody tr')
    await history.locator('summary').filter({hasText: /共 \d+ 次/}).waitFor()
    const listed = await json(api + '/screening-runs?page=1&page_size=10')
    assert.deepEqual(listed.items.slice(0, 2).map(r => r.id), [child.id, parent.id])
    assert.equal(await records.count(), listed.items.length)
    // Compared without white space: a cell's second line and its tag sit beside the text.
    const flat = text => text.replace(/\s+/g, '')
    // Columns: 編號, 名稱, 執行時間, 分析日期, 條件, 結果 (名稱 since 2026-12-13): 執行時間 is left out.
    const cells = row => row.locator('td').evaluateAll(tds => tds.map(td => td.innerText.replace(/\s+/g, '')).filter((_, i) => i !== 2))
    const range = flat(`${first.days[0].date} ～ ${first.days[4].date} 5 個交易日`)
    let shown = await cells(records.nth(0))
    assert.equal(shown[0], `#${child.id}目前查看`)
    assert.equal(shown[2], range)
    assert.equal(shown[3], flat(`二次篩選 #${parent.id} 全部符合 AND（全部符合 AND（收盤價 大於 150） 且 全部符合 AND（收盤價 大於 250））`))
    assert.equal(shown[4], flat(`共 ${second.symbols.length} 檔 最後一日 ${second.days[4].matched} 檔`))
    assert.equal(await records.nth(0).getAttribute('aria-current'), 'true')
    shown = await cells(records.nth(1))
    assert.deepEqual([shown[0], shown[2], shown[3], shown[4]],
      [`#${parent.id}`, range, flat('全部符合 AND（收盤價 大於 150）'), flat(`共 ${first.symbols.length} 檔 最後一日 ${first.days[4].matched} 檔`)])
    await shot('screening-history')
    await records.nth(1).getByRole('button', {name: `開啟選股結果 #${parent.id}`}).click()
    await result.getByRole('heading', {name: '選股結果 #' + parent.id, exact: true}).waitFor()
    await page.waitForFunction(() => document.querySelector('.screening-history tbody tr:nth-child(2)')?.getAttribute('aria-current') === 'true')
    assert.equal(new URL(page.url()).searchParams.get('screen_run'), String(parent.id))
    assert.ok(await result.evaluate(el => { const r = el.getBoundingClientRect(); return r.top >= -1 && r.top < innerHeight }), 'the opened result is in view')
    assert.equal(await result.getByLabel('查看交易日').locator('option').count(), 5)
    // Folded away, the list stays folded after a reload.
    await history.locator('summary').click()
    assert.equal(await page.evaluate(() => localStorage.getItem('twstock:screening-history')), 'closed')
    await page.reload()
    await page.locator('.screening-history').waitFor()
    assert.equal(await page.locator('.screening-history').evaluate(el => el.open), false)
    await page.locator('.screening-history summary').click()
    await page.locator('.screening-history tbody tr').first().waitFor()
    await page.evaluate(() => localStorage.removeItem('twstock:screening-history'))
    // The refinement again, for the checks below.
    await page.locator('.screening-history tbody tr').first().getByRole('button', {name: /^開啟選股結果/}).click()
    await result.getByRole('heading', {name: '二次篩選結果 #' + child.id, exact: true}).waitFor()

    // The day's own buttons still work on the day on screen.
    const day = second.days[4]
    await result.getByRole('button', {name: `加入自選群組（${day.matched} 檔）`, exact: true}).waitFor()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({parent: parent.id, rows: total, stocks: first.symbols.length, child: child.id, refined: second.symbols.length}))
  } catch (e) {
    await shot('screening-range-batch-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
