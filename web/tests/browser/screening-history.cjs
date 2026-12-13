// 選股紀錄: the 名稱 column shows the 選股範本 a screening ran from, and a
// click on its conditions, cut to two lines, shows them whole in a dialog.
// Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/screening-history.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport: {width: 1280, height: 900}})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png'), fullPage: false})
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.goto(base + '/')
    await page.getByRole('button', exact('快速選股')).click()
    const editor = page.locator('.screener-editor')
    await editor.waitFor()
    const name = '紀錄名稱驗收：一個很長很長的選股範本名稱，用來確認欄位會換行而不撐破表格'
    await page.getByLabel('範本名稱').fill(name)
    // Enough conditions that the column cuts them to two lines.
    for (let i = 0; i < 6; i++) await editor.getByRole('button', {name: '＋新增條件'}).first().click()
    const started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await page.getByRole('button', exact('開始選股')).click()
    const response = await started
    assert.equal(response.status(), 202)
    assert.equal(response.request().postDataJSON().name, name)
    const run = await response.json()

    const history = page.locator('.screening-history')
    if (!await history.evaluate(d => d.open)) await history.locator('summary').click()
    const row = history.locator('tbody tr').filter({has: page.getByRole('button', exact(`開啟選股結果 #${run.id}`))})
    await row.waitFor()
    const headers = await history.locator('thead th').allInnerTexts()
    assert.deepEqual(headers, ['編號', '名稱', '執行時間', '分析日期', '條件', '結果'])
    assert.equal((await row.locator('.screening-history-name').innerText()).trim(), name)
    // A long name wraps to two lines and is cut there; its whole is its title.
    const named = await row.locator('.screening-history-name > span').evaluate(el => ({title: el.title, width: el.getBoundingClientRect().width,
      lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)), cut: el.scrollHeight > el.clientHeight + 1}))
    assert.ok(named.title === name && named.lines === 2 && named.cut && named.width <= 220, JSON.stringify(named))

    const condition = row.getByRole('button', exact(`查看選股 #${run.id} 的完整條件`))
    const clipped = await condition.locator('.screening-history-condition').evaluate(el => ({text: el.textContent, cut: el.scrollHeight > el.clientHeight + 1}))
    assert.ok(clipped.cut, 'the conditions are long enough to be cut')
    await condition.click()
    const dialog = page.getByRole('dialog', {name: `#${run.id} ${name} · 選股條件`})
    await dialog.waitFor()
    const full = await dialog.locator('.screening-condition-full')
    assert.equal(await full.textContent(), clipped.text)
    const box = await dialog.evaluate(d => {
      const r = d.getBoundingClientRect(), text = d.querySelector('.screening-condition-full')
      return {inside: r.x >= 0 && r.right <= innerWidth && r.y >= 0 && r.bottom <= innerHeight,
        whole: text.scrollHeight <= text.clientHeight + 1, underTable: !!d.closest('.screening-history'),
        close: d.querySelector('header button').getBoundingClientRect().width}
    })
    assert.ok(box.inside && box.whole, JSON.stringify(box))
    assert.equal(box.underTable, false, 'the dialog is not inside the table')
    assert.ok(box.close < 200, `「關閉」 is ${box.close}px wide`)
    await shot('screening-history-dialog')
    await page.keyboard.press('Escape')
    await dialog.waitFor({state: 'detached'})
    assert.ok(await condition.evaluate(el => el === document.activeElement), 'focus returns to the conditions')

    // A click outside the dialog closes it too, on a phone as well.
    await page.setViewportSize({width: 390, height: 844})
    await condition.scrollIntoViewIfNeeded()
    await condition.click()
    await dialog.waitFor()
    assert.ok(await dialog.evaluate(d => { const r = d.getBoundingClientRect(); return r.x >= 0 && r.right <= innerWidth }))
    await shot('screening-history-dialog-390')
    await page.mouse.click(2, 2)
    await dialog.waitFor({state: 'detached'})

    // A refinement keeps its parent's name.
    await page.setViewportSize({width: 1280, height: 900})
    const runs = await (await page.request.get(base + '/api/v1/screening-runs?page=1&page_size=10')).json()
    assert.equal(runs.items.find(r => r.id === run.id).name, name)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({run: run.id, ok: true}))
  } catch (e) {
    await shot('screening-history-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
