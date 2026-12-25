// A big table in a corner, and words at the candles under it: both are read
// (user, 2026-12-25: 「表格每次都會很不清楚」, then 「可是這樣k線上面的文字就會變看不到」).
// The script writes like the member's own: a board of five columns, and labels of
// several lines over and under the bars. Against TestSitePreview:
// node tests/browser/pine-table-room.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})
const script = `//@version=6
indicator("表格與文字", overlay = true, max_labels_count = 500)
place = input.string("右上", "位置", options = ["右上", "右下", "左上"])
var table t = table.new(place == "右上" ? position.top_right : place == "右下" ? position.bottom_right : position.top_left, 5, 9, border_width = 1, border_color = color.gray)
if barstate.islast
    for r = 0 to 8
        for c = 0 to 4
            table.cell(t, c, r, (c == 4 ? "前次 空方失效｜12/16 09:00" : c == 3 ? "多空拉鋸" : "第 " + str.tostring(r) + " 列"), text_color = color.white, bgcolor = color.new(color.navy, r % 2 * 40))
if bar_index % 9 == 0
    label.new(bar_index, high, "【長波】量價\\n沿上軌\\n四線多", style = label.style_label_down, yloc = yloc.abovebar, color = color.red, textcolor = color.white, size = size.small)
if bar_index % 9 == 4
    label.new(bar_index, low, "【長波】回補\\n縮量", style = label.style_label_up, yloc = yloc.belowbar, color = color.green, textcolor = color.white, size = size.small)
plot(ta.sma(close, 20))`

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})).newPage(), wrong = []
  page.on('pageerror', e => wrong.push('an error: ' + e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.stock-header-actions').getByRole('button', exact('進階分析')).click()
    const workspace = page.locator('dialog.pine-workspace')
    await workspace.locator('.pine-canvas canvas').first().waitFor({timeout: 60000})
    await page.waitForTimeout(2500)
    const tables = workspace.getByRole('button', {name: /^(隱藏|顯示)表格$/})
    assert.equal(await tables.count(), 0, 'no button without a table')
    await workspace.getByLabel('Pine Script 原始碼').fill(script)
    await workspace.locator('#pine-editor').getByRole('button', exact('套用到圖表')).click()
    await workspace.locator('.pine-studies > div').first().waitFor({timeout: 60000})
    await tables.waitFor()
    await page.waitForTimeout(1200)
    await shot('room-top-right')
    await tables.click()
    await page.waitForTimeout(900)
    assert.equal(await tables.innerText(), '顯示表格')
    await shot('room-hidden')
    await tables.click()
    await page.waitForTimeout(900)
    for (const [i, place] of ['右下', '左上'].entries()) {
      await workspace.getByLabel('Pine Script 原始碼').fill(script.replace('input.string("右上"', `input.string("${place}"`))
      await workspace.locator('#pine-editor').getByRole('button', exact('套用到圖表')).click()
      await page.waitForTimeout(2500)
      await shot('room-' + ['bottom-right', 'top-left'][i])
    }
    assert.equal(await workspace.locator('.pine-error').count(), 0)
    // The canvas covers whole pixels of the screen, so its words are sharp, at every zoom and width.
    const state = await page.context().storageState()
    for (const zoom of [1, 1.25, 1.5]) {
      const sharp = await (await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: zoom, storageState: state})).newPage()
      await sharp.goto(base + '/?symbol=2330&mode=daily')
      await sharp.locator('.stock-header-actions').getByRole('button', exact('進階分析')).click()
      await sharp.locator('.pine-canvas canvas').first().waitFor({timeout: 60000})
      for (const [width, height] of [[1440, 900], [1050, 900], [1280, 777], [768, 1000]]) {
        await sharp.setViewportSize({width, height}); await sharp.waitForTimeout(250)
        const off = await sharp.locator('.pine-canvas').evaluate(e => { const r = e.getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(v => { const p = v * devicePixelRatio; return Math.abs(p - Math.round(p)) }) })
        if (off.some(v => v > .05)) wrong.push(`${zoom} ${width}: ${off.map(v => v.toFixed(2))}`)
      }
      await sharp.context().close()
    }
    assert.deepEqual(wrong, [])
    console.log('ok')
  } catch (e) { await shot('room-failed'); console.error(wrong); throw e }
  finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
