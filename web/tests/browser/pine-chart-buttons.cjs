// Every button of the chart with an icon shows it, wherever it comes up: the pane's own on
// hover, the panels', the dialog's (user, 2026-12-27: 「我畫圈的地方 是不是沒有上icon?」).
// The site's `button` has a padding that leaves a small one no room.
// Against TestSitePreview: node tests/browser/pine-chart-buttons.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})

/** The buttons in sight whose icon is not, or is not inside of them. */
const bare = () => [...document.querySelectorAll('.pine-workspace button')].flatMap(button => {
  const icon = button.querySelector('svg')
  if (!icon || !button.checkVisibility({visibilityProperty: true, opacityProperty: true})) return []
  const b = button.getBoundingClientRect(), i = icon.getBoundingClientRect()
  const inside = i.left >= b.left - 1 && i.right <= b.right + 1 && i.top >= b.top - 1 && i.bottom <= b.bottom + 1
  return i.width >= 8 && i.height >= 8 && inside ? [] : [`${button.className} "${button.title || button.getAttribute('aria-label')}" ${Math.round(b.width)}×${Math.round(b.height)}, icon ${Math.round(i.width)}×${Math.round(i.height)}`]
})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})).newPage(), wrong = []
  page.on('pageerror', e => wrong.push('an error: ' + e.message))
  try {
    await page.goto(base + '/__qa/enter')
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.stock-header-actions').getByRole('button', exact('進階分析')).click()
    const workspace = page.locator('dialog.pine-workspace'), canvas = workspace.locator('.pine-canvas'), tools = workspace.locator('.pine-chart-actions')
    await canvas.locator('canvas').first().waitFor({timeout: 60000})
    for (const name of ['KD 指標', 'RSI 相對強弱指標']) {
      await tools.getByRole('button', exact('指標範本')).click()
      await page.getByRole('button', exact(`套用 ${name} 到圖表`)).click()
      await workspace.locator('.pine-studies').getByText(name, {exact: true}).waitFor({timeout: 60000})
    }
    const look = async (name, more = []) => {
      await page.waitForTimeout(300)
      for (const f of [...await page.evaluate(bare), ...more]) wrong.push(name + ': ' + f)
      if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) }
    }
    const box = await canvas.boundingBox(), pane = canvas.locator('.vela-pc-btn:visible')
    // The pointer over the lower pane brings out its four.
    await page.mouse.move(box.x + box.width * .5, box.y + box.height * .87); await page.waitForTimeout(300)
    assert.equal(await pane.count(), 4)
    await look('pane')
    // What they are for: the pane goes up, is alone, and comes back.
    const panes = () => canvas.locator('.vela-pc-btn[data-role="maximize"]').count(), before = await panes()
    await pane.and(page.locator('[data-role="maximize"]')).click(); await page.waitForTimeout(400)
    await look('maximized')
    await canvas.locator('.vela-pc-btn.vela-pc-on:visible').first().click(); await page.waitForTimeout(400)
    assert.equal(await panes(), before)
    for (const [name, id] of [['資料視窗', 'pine-data-window'], ['物件樹', 'pine-object-tree']]) {
      await tools.getByRole('button', exact(name)).click()
      const panel = workspace.locator('#' + id)
      await panel.locator('.vela-panel-close').waitFor()
      // The pane's buttons stay under the panel, and do not cover its words.
      await page.mouse.move(box.x + box.width * .5, box.y + box.height * .87); await page.waitForTimeout(300)
      const over = await page.evaluate(id => [...document.querySelectorAll('.pine-canvas .vela-pc-btn')].filter(b => {
        if (!b.checkVisibility({visibilityProperty: true})) return false
        const r = b.getBoundingClientRect(), p = document.getElementById(id).getBoundingClientRect()
        return r.right > p.left && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.vela-pc-btn') === b
      }).length, id)
      await look(id, over ? [over + ' buttons of the pane over the panel'] : [])
      if (id === 'pine-data-window') {
        const labels = await panel.locator('.vela-dw-label').allInnerTexts()
        if (!labels.includes('日期') || labels.includes('時間')) wrong.push('a day has no time: ' + labels.slice(0, 4))
      }
      await panel.locator('.vela-panel-close').click()
    }
    await workspace.locator('.pine-studies').getByRole('button', exact('調整參數')).first().click()
    await page.locator('.vela-ind-dialog').waitFor()
    await look('settings')
    assert.deepEqual(wrong, [])
    console.log('ok: chart buttons')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
