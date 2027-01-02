// A script's tables on a phone (user, 2027-01-02: 「進階分析套用腳本後 表格太大了沒有顯示
// 完整」): small enough on the chart to be seen whole, and by a touch in letters to read.
// Against TestSitePreview, as tests/browser/site-phone.cjs:
// node tests/browser/pine-table-phone.cjs [chromium|webkit] [dark|light] [<folder for screenshots>]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const playwright = require('playwright')
const {layoutIssues} = require('./layout-checks.cjs')

const engine = process.argv[2] || 'chromium', theme = process.argv[3] || 'dark', shots = process.argv[4], base = process.env.SITE_BASE || 'http://127.0.0.1:8081'
const exact = name => ({name, exact: true})
// A board of five columns as members write them, far wider than a phone; labels at the candles.
const board = `//@version=6
indicator("五層多空看板", overlay = true, max_labels_count = 500)
var table t = table.new(position.top_right, 5, 11, border_width = 1, border_color = color.gray, bgcolor = color.new(color.black, 10))
c(x, y, s, col, bg, sz, tip) => table.cell(t, x, y, s, text_color = col, bgcolor = bg, text_size = sz, tooltip = tip)
if barstate.islast
    string[] head = array.from("週期", "均線排列", "量能", "狀態", "動作 / 提醒")
    for i = 0 to 4
        c(i, 0, array.get(head, i), color.white, color.navy, size.normal, "")
    string[] names = array.from("長波", "5 分", "15 分", "30 分", "60 分")
    string[] acts = array.from("本K 無量貼5MA空｜12/31", "本K 量價候多｜13:15", "本K 無量貼5MA空 / 反彈釣空｜13:20", "前次 空方候選｜13:20", "前次 空單回補｜13:15")
    for r = 0 to 4
        bg = r % 2 == 0 ? color.new(color.navy, 40) : color.new(color.black, 0)
        c(0, r + 1, array.get(names, r), color.white, bg, size.normal, r == 0 ? "日 K 以上的走勢" : "")
        c(1, r + 1, "5>10>20>60", color.yellow, bg, size.normal, "")
        c(2, r + 1, "量縮 0.86倍", color.aqua, bg, size.normal, "")
        c(3, r + 1, "空方延續", color.lime, bg, size.normal, "")
        c(4, r + 1, array.get(acts, r), color.yellow, bg, size.normal, "")
    c(0, 6, "上次出場 11/11｜分批停利｜放量＋延伸", color.silver, color.new(color.gray, 70), size.normal, "")
    table.merge_cells(t, 0, 6, 4, 6)
if bar_index % 9 == 0
    label.new(bar_index, high, "無量貼5MA空", style = label.style_label_down, yloc = yloc.abovebar, color = color.teal, textcolor = color.white)
plot(ta.sma(close, 20))`
// Two at once, one of them of cells as wide as the script says: a gauge.
const pair = `//@version=6
indicator("兩個表格", overlay = true)
var table a = table.new(position.top_left, 2, 4, border_width = 1, border_color = color.gray)
var table b = table.new(position.top_right, 2, 4, border_width = 1, border_color = color.gray)
var table g = table.new(position.bottom_center, 10, 2)
if barstate.islast
    for r = 0 to 3
        table.cell(a, 0, r, "近 " + str.tostring(r * 5 + 5) + " 日漲跌", text_color = color.white, bgcolor = color.navy)
        table.cell(a, 1, r, "上漲 12.34%", text_color = color.red, bgcolor = color.navy)
        table.cell(b, 0, r, "法人合計", text_color = color.white, bgcolor = color.maroon)
        table.cell(b, 1, r, "買超 1,234,567 張", text_color = color.yellow, bgcolor = color.maroon)
    for i = 0 to 9
        table.cell(g, i, 0, "", bgcolor = i < 6 ? color.red : color.gray, width = 4, height = 3)
    table.cell(g, 0, 1, "多空溫度 60", text_color = color.white)
    table.merge_cells(g, 0, 1, 9, 1)
plot(close)`

;(async () => {
  if (shots) fs.mkdirSync(shots, {recursive: true})
  const browser = await playwright[engine].launch(engine === 'chromium' ? {executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'} : {})
  const page = await (await browser.newContext({viewport: {width: 402, height: 714}, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-TW'})).newPage(), errors = [], issues = []
  page.setDefaultTimeout(15000); page.on('pageerror', e => { if (!/due to access control checks/.test(e.message)) errors.push(e.message) })
  const shot = async name => { if (shots) await page.screenshot({path: path.join(shots, `${engine}-${theme}-${name}.png`)}) }
  const sheet = page.locator('dialog.phone-sheet[open]'), workspace = page.locator('dialog.pine-workspace'), button = workspace.getByRole('button', exact('看完整表格'))
  const apply = async script => {
    await workspace.locator('.pine-phone-nav').getByRole('button', exact('編輯器')).click()
    await workspace.getByLabel('Pine Script 原始碼').fill(script)
    await workspace.locator('#pine-editor').getByRole('button', exact('套用到圖表')).click()
    await workspace.locator('#pine-editor').waitFor({state: 'hidden'}); await button.waitFor(); await page.waitForTimeout(1200)
  }
  /** Each table of the sheet in the width of the phone, each of its words on the screen's width. What colours it has is the script's. */
  const whole = async (name, width, height) => {
    await page.setViewportSize({width, height}); await page.waitForTimeout(350)
    const found = await sheet.locator('.pine-phone-table').evaluateAll((boxes, wide) => boxes.map(box => ({over: box.scrollWidth - box.clientWidth, letters: parseFloat(getComputedStyle(box).fontSize),
      out: [...box.querySelectorAll('td')].filter(td => { const range = document.createRange(); range.selectNodeContents(td); const r = range.getBoundingClientRect(), cell = td.getBoundingClientRect(); return r.width && (r.left < cell.left - 1 || r.right > cell.right + 1 || r.right > wide) }).map(td => td.textContent),
      split: [...box.querySelectorAll('td.is-label')].filter(td => td.textContent && td.querySelector('span').getBoundingClientRect().height > parseFloat(getComputedStyle(td).fontSize) * 2).map(td => td.textContent)})), width)
    for (const [i, t] of found.entries()) { if (t.over > 0 || t.out.length || t.split.length || t.letters < 11) issues.push(`${name} ${width} 第 ${i + 1} 個：${JSON.stringify(t)}`) }
    for (const issue of await page.evaluate(`(${layoutIssues})({theme: '${theme}', only: [...document.querySelectorAll('dialog.phone-sheet[open] :not(.pine-phone-table *)')]})`)) issues.push(`${name} ${width}: ${issue.kind} ${issue.where} ${issue.detail}`)
    await shot(`${name}-${width}`)
    return found
  }
  const tap = async (x, y) => { const box = await workspace.locator('.pine-canvas').boundingBox(); await page.touchscreen.tap(box.x + x, box.y + y); await page.waitForTimeout(450) }
  try {
    await page.goto(base + '/__qa/enter'); await page.locator('.phone-app').waitFor()
    await page.locator('.phone-nav button').last().click(); await sheet.getByRole('button', exact(theme === 'light' ? '明亮' : '深色')).click()
    await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.getByRole('button', exact('更多')).click(); await sheet.getByRole('button', exact('進階分析')).click()
    await workspace.locator('canvas').first().waitFor(); await workspace.locator('.pine-data-status').waitFor({state: 'detached'})
    assert.equal(await button.count(), 0, 'no button without a table')

    await apply(board); await shot('board-chart')
    // The legend stays behind its button: it is not over the table.
    const fold = workspace.locator('.vela-ind-fold'), at = await fold.boundingBox(), chart = await workspace.locator('.pine-canvas').boundingBox()
    assert.match(await fold.innerText(), /\d/)
    assert.ok(at.y + at.height - chart.y <= 42, 'the legend keeps to the line above the table')
    // A touch on the table opens it; one beside it is the chart's own.
    await tap(60, 340); assert.equal(await sheet.count(), 0)
    await tap(60, 110); await sheet.waitFor()
    assert.equal(await sheet.locator('h2').innerText(), '腳本的表格')
    assert.equal(await sheet.locator('.pine-phone-table').count(), 1)
    assert.equal(await sheet.locator('td').filter({hasText: '上次出場 11/11'}).getAttribute('colspan'), '5')
    for (const [w, h] of [[375, 548], [402, 714], [440, 796], [874, 330]]) { const [t] = await whole('board', w, h); if (w === 874) assert.equal(t.letters, 16) }
    await page.setViewportSize({width: 402, height: 714}); await page.waitForTimeout(300)
    // What a pointer reads over a cell, a finger reads below the table.
    await sheet.getByRole('button', exact('長波的說明')).click(); assert.equal(await sheet.locator('.pine-phone-table-tip').innerText(), '日 K 以上的走勢')
    // Off the chart: a touch there is the chart's again, and the button is still there.
    await sheet.getByLabel('圖上也顯示表格').uncheck(); await page.goBack(); await sheet.waitFor({state: 'detached'}); await page.waitForTimeout(500)
    await shot('board-off'); await tap(60, 110); assert.equal(await sheet.count(), 0)
    await button.click(); await page.waitForTimeout(450); await sheet.getByLabel('圖上也顯示表格').check(); await sheet.getByRole('button', exact('完成')).click(); await sheet.waitFor({state: 'detached'})
    await tap(60, 110); await sheet.waitFor(); await page.goBack(); await sheet.waitFor({state: 'detached'})
    await page.setViewportSize({width: 874, height: 330}); await page.waitForTimeout(700); await shot('board-side'); await page.setViewportSize({width: 402, height: 714}); await page.waitForTimeout(400)

    await apply(pair); await shot('pair-chart')
    await button.click(); await sheet.waitFor()
    assert.equal(await sheet.locator('.pine-phone-table').count(), 3)
    assert.deepEqual(await sheet.locator('h3').allInnerTexts(), ['兩個表格'])
    await whole('pair', 402, 714)
    await sheet.getByRole('button', exact('完成')).click()
    assert.equal(await workspace.locator('.pine-error').count(), 0)
    assert.deepEqual(issues, []); assert.deepEqual(errors, [])
    console.log(engine, theme, 'ok')
  } catch (e) { await shot('failed'); console.error(issues, errors); throw e }
  finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
