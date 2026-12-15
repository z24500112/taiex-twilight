// Quick screening results join watchlist groups: a first pass into a new
// group, the same list again (nothing doubles), a refinement into the default
// group, and a Pine Screener scan without its failed row.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081).
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const {pickField} = require('./field-picker.cjs')
const path = require('node:path')

const out = process.argv[2] || 'reports'
const base = 'http://127.0.0.1:8081'

;(async () => {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport:{width:1440,height:1000}})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const button = (scope, name) => scope.getByRole('button', {name, exact:true})
  // The new-group checkbox and its name field share one centre line.
  const aligned = async dialog => {
    const gap = await dialog.locator('.screening-watch-new').evaluate(row => {
      const centre = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
      return Math.abs(centre(row.querySelector('label')) - centre(row.querySelector('input:not([type=checkbox])')))
    })
    assert.ok(gap <= 2, `new-group row off by ${gap}px`)
  }
  const added = async (dialog, pattern) => {
    const pending = page.waitForResponse(r => /\/screening-runs\/\d+\/watchlist$/.test(r.url()))
    await dialog.locator('footer').getByRole('button', {name:'加入自選群組'}).click()
    const response = await pending
    assert.equal(response.status(), 200, await response.text())
    const status = dialog.getByRole('status')
    await status.waitFor()
    assert.match(await status.innerText(), pattern)
    return {request:response.request().postDataJSON(), body:await response.json()}
  }
  try {
    await page.goto(base + '/__qa/enter')
    await button(page, '快速選股').click()
    const editor = page.locator('.screener-editor')
    const result = page.locator('.screening-result')
    await editor.getByLabel('包含 ETF').check()
    await pickField(editor.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await editor.getByLabel('比較值', {exact:true}).fill('150')
    const started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await button(editor, '開始選股').click()
    const run = await (await started).json()
    const watch = result.getByRole('button', {name:/^加入自選群組（\d+ 檔）$/})
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('.screening-result button')].find(b => /^加入自選群組（[1-9]\d* 檔）$/.test(b.textContent))
      return b && !b.disabled
    })
    const matched = Number((await watch.innerText()).match(/（(\d+) 檔）/)[1])

    // First pass, into a group created on the spot.
    await watch.click()
    let dialog = page.getByRole('dialog', {name:'加入自選群組'})
    await dialog.waitFor()
    assert.match(await dialog.getByRole('heading').innerText(), new RegExp(`共 ${matched} 檔`))
    assert.ok(await dialog.locator('footer button').isDisabled(), 'no group chosen yet')
    await dialog.getByLabel('同時新增群組').check()
    const name = await dialog.getByLabel('新群組名稱').inputValue()
    assert.match(name, new RegExp(`^選股 #${run.id} \\d\\d/\\d\\d$`))
    await aligned(dialog)
    await page.screenshot({path:path.join(out, 'screening-watch-dialog-1440.png')})
    let call = await added(dialog, new RegExp(`已加入 ${matched} 檔到「${name}」`))
    assert.equal(call.body.added, matched)
    // The new group is listed with its stocks once the request is done.
    await dialog.getByRole('checkbox', {name:`${name} ${matched}檔`}).waitFor()
    assert.ok(call.request.date && !call.request.scope && !call.request.symbols)
    await button(dialog, '完成').click()
    await dialog.waitFor({state:'detached'})
    assert.ok(await watch.evaluate(el => el === document.activeElement), 'focus returns to the button')

    // The same list again: nothing doubles, the count says so.
    await watch.click()
    dialog = page.getByRole('dialog', {name:'加入自選群組'})
    await dialog.getByRole('checkbox', {name:new RegExp('^' + name)}).check()
    await added(dialog, new RegExp(`已加入 0 檔到「${name}」；${matched} 檔原本已在群組`))
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'detached'})

    // A refinement adds its own, smaller list.
    await result.getByRole('button', {name:/^二次篩選：從符合的/}).click()
    const refine = page.getByRole('dialog', {name:'二次篩選'})
    const addedCondition = refine.locator('.refine-added')
    await addedCondition.getByRole('button', {name:'＋新增條件'}).click()
    await pickField(addedCondition.locator('.is-leaf').getByLabel('欄位或常數').nth(1),'$constant')
    await addedCondition.getByLabel('比較值', {exact:true}).fill('250')
    const refined = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await refine.getByRole('button', {name:/^執行二次篩選/}).click()
    const child = await (await refined).json()
    await result.getByRole('heading', {name:'二次篩選結果 #' + child.id, exact:true}).waitFor()
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('.screening-result button')].find(b => /^加入自選群組（[1-9]\d* 檔）$/.test(b.textContent))
      return b && !b.disabled
    })
    const narrowed = Number((await watch.innerText()).match(/（(\d+) 檔）/)[1])
    assert.ok(narrowed < matched, `refinement ${narrowed} of ${matched}`)
    await watch.click()
    dialog = page.getByRole('dialog', {name:'加入自選群組'})
    assert.match(await dialog.getByLabel('新群組名稱').inputValue(), new RegExp(`^二次篩選 #${child.id} `))
    // The fixture's 預設群組 already holds a stock (2317, for 處置股); one the
    // refinement also matched is counted as already there.
    const groups = async () => (await (await page.request.get(base + '/api/v1/watchlist-groups')).json()).items
    const held = (await groups()).find(g => g.is_default).symbols.length
    await dialog.getByRole('checkbox', {name:/^預設群組/}).check()
    call = await added(dialog, /已加入 \d+ 檔到「預設群組」/)
    assert.equal(call.body.added + call.body.existing, narrowed)
    if (call.body.existing) assert.match(await dialog.getByRole('status').innerText(), new RegExp(`已加入 ${call.body.added} 檔到「預設群組」；${call.body.existing} 檔原本已在群組`))
    const inDefault = held + call.body.added
    assert.equal((await groups()).find(g => g.is_default).symbols.length, inDefault)
    await page.setViewportSize({width:390, height:844})
    const fits = await dialog.evaluate(d => {const r = d.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 0.5 && d.scrollWidth <= d.clientWidth + 1})
    assert.ok(fits, 'dialog fits a phone')
    await aligned(dialog)
    await dialog.getByRole('checkbox', {name:`預設群組 ${inDefault}檔`}).waitFor()
    await page.screenshot({path:path.join(out, 'screening-watch-dialog-390.png')})
    await page.setViewportSize({width:1440, height:1000})
    await button(dialog, '完成').click()

    // The watchlist page shows both groups with their stocks.
    await button(page, '自選股').click()
    await page.getByRole('button', {name:new RegExp(`${name} · ${matched}`)}).click()
    await page.waitForFunction(n => document.querySelectorAll('.stock-table tbody tr').length === n, matched)
    await page.getByRole('button', {name:new RegExp(`預設群組 · ${inDefault}`)}).click()
    await page.waitForFunction(n => document.querySelectorAll('.stock-table tbody tr').length === n, inDefault)

    // Pine Screener: the rows on screen that passed, never the failed one.
    await button(page, '快速選股').click()
    await page.getByRole('tab', {name:'Pine 選股器'}).click()
    const pineWatch = page.getByRole('button', {name:'加入自選群組（2 檔）', exact:true})
    await pineWatch.waitFor()
    await pineWatch.click()
    dialog = page.getByRole('dialog', {name:'加入自選群組'})
    assert.match(await dialog.getByLabel('新群組名稱').inputValue(), /^Pine 選股 #\d+ /)
    await dialog.getByLabel('同時新增群組').check()
    call = await added(dialog, /已加入 2 檔到「Pine 選股 #\d+ /)
    assert.deepEqual(call.request.symbols.sort(), ['2317', '2330'])
    await button(dialog, '完成').click()

    assert.deepEqual(errors, [])
    console.log(JSON.stringify({run:run.id, matched, refinement:child.id, narrowed, pine:call.body}))
  } catch (e) {
    await page.screenshot({path:path.join(out, 'screening-watch-failure.png')})
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
