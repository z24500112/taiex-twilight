// The layout of the 策略優化模組 on every width: nothing cut off by the box it
// is in (user, 2026-12-24: 「功能模組跑版了」, a popup cut by its panel),
// nothing past the page's edge, and no control under another. Against
// TestSitePreview (see condition-analysis.cjs):
// node tests/browser/strategy-modules-layout.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})
const widths = [[1920, 950], [1440, 900], [1100, 800], [768, 1000], [390, 844]]

/** What of root is cut off or covered. A box that scrolls may hold more than it shows: it has to scroll then. */
const faults = root => {
  const found = [], name = e => `${e.tagName.toLowerCase()}.${String(e.className?.baseVal ?? e.className).split(' ')[0]} "${(e.innerText || e.value || '').replace(/\s+/g, ' ').slice(0, 24)}"`
  const parts = [...root.querySelectorAll('button,input,select,label,p,h2,h3,h4,small,td,th,b,li,svg')].filter(e => e.getClientRects().length && e.checkVisibility({opacityProperty: false}))
  for (const e of [root, ...parts]) {
    const r = e.getBoundingClientRect()
    if (!r.width || !r.height) continue
    let scrolls = false
    // A modal dialog is above the page: no box around it cuts it.
    for (let p = e.matches('dialog:modal') ? null : e.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p), q = p.getBoundingClientRect()
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) { scrolls = true; break }
      if (/hidden|clip/.test(s.overflowX) && (r.right > q.right + 1 || r.left < q.left - 1) || /hidden|clip/.test(s.overflowY) && (r.bottom > q.bottom + 1 || r.top < q.top - 1)) { found.push('cut off: ' + name(e) + ' by ' + name(p).slice(0, 40)); break }
      if (s.position === 'fixed' || p.matches('dialog:modal')) break
    }
    if (!scrolls && (r.right > innerWidth + 1 || r.left < -1)) found.push('past the edge: ' + name(e))
  }
  // Chrome 161 leaves a fieldset with `overflow: auto` where it is (user, 2026-12-27: 「沒有卷軸 不能往下拉」).
  for (const box of [root, ...root.querySelectorAll('*')]) {
    const s = getComputedStyle(box)
    if (!/auto|scroll/.test(s.overflowY) || box.scrollHeight <= box.clientHeight + 1 || !box.getClientRects().length) continue
    const was = box.scrollTop
    box.scrollTop = was ? 0 : 40
    if (box.scrollTop === was) found.push('does not scroll: ' + name(box).slice(0, 60))
    box.scrollTop = was
  }
  // A box to tick is beside its words, and small.
  for (const box of root.querySelectorAll('label > input[type=checkbox]')) {
    const walk = document.createTreeWalker(box.parentElement, NodeFilter.SHOW_TEXT), range = document.createRange(), b = box.getBoundingClientRect()
    let text = walk.nextNode(); while (text && !text.data.trim()) text = walk.nextNode()
    if (!text || !b.width) continue
    range.selectNodeContents(text); const t = range.getClientRects()[0]
    if (b.width > 24 || t.left - b.right > 24 || t.left < b.right || Math.abs((t.top + t.height / 2) - (b.top + b.height / 2)) > 12) found.push('a box away from its words: ' + name(box.parentElement))
  }
  // A form is as wide as the screen has room for: not in a table that scrolls.
  if (root.querySelector('.table-scroll .reminder-form, .table-scroll .rule-editor')) found.push('a form in a table that scrolls')
  // Two controls of the same box never share a place.
  // What a scrolling box hides is not in anything's way.
  const seen = e => {
    let {left, right, top, bottom} = e.getBoundingClientRect()
    for (let p = e.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflow !== 'visible') { const q = p.getBoundingClientRect(); left = Math.max(left, q.left); right = Math.min(right, q.right); top = Math.max(top, q.top); bottom = Math.min(bottom, q.bottom) }
    return {left, right, top, bottom}
  }
  const controls = parts.filter(e => /BUTTON|INPUT|SELECT/.test(e.tagName)).map(e => [e, seen(e)])
  for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
    const [a, x] = controls[i], [b, y] = controls[j]
    if (a.contains(b) || b.contains(a)) continue
    if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 2 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 2) found.push(`over each other: ${name(a)} and ${name(b)}`)
  }
  return [...new Set(found)].slice(0, 8)
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
  const page = await context.newPage(), wrong = []
  page.on('pageerror', e => wrong.push('an error: ' + e.message))
  const look = async (name, selector) => {
    for (const [width, height] of widths) {
      await page.setViewportSize({width, height}); await page.waitForTimeout(120)
      const target = page.locator(selector).first()
      for (const f of await target.evaluate(faults)) wrong.push(`${name} ${width}: ${f}`)
      if (await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) > 0) wrong.push(`${name} ${width}: the page scrolls sideways`)
      if (out) { fs.mkdirSync(out, {recursive: true}); await target.screenshot({path: path.join(out, `${name}-${width}.png`)}) }
    }
    await page.setViewportSize({width: 1440, height: 900})
  }
  try {
    await page.goto(base + '/__qa/enter')
    // The switches, from both pages and the account; whole on the screen.
    for (const view of ['回測結果', '策略研究']) {
      await page.getByRole('button', exact(view)).click()
      // On top of the page, left of the manual (user, 2026-12-31), at every width.
      for (const [width, height] of widths) {
        await page.setViewportSize({width, height})
        const at = await page.getByRole('button', exact('功能模組')).boundingBox(), manual = await page.locator('.page-actions .manual-link').boundingBox()
        assert.ok(at.x + at.width <= manual.x && Math.abs(at.y - manual.y) < 2 && at.height === manual.height, `${view} ${width}: ${JSON.stringify({at, manual})}`)
      }
      await look('heading-' + (view === '回測結果' ? 'backtests' : 'strategies'), '.page-heading')
      await page.getByRole('button', exact('功能模組')).click()
      const popup = page.locator('.strategy-modules-popup')
      await popup.waitFor()
      await page.waitForFunction(() => !document.querySelector('.strategy-modules input').disabled)
      for (const [width, height] of widths) {
        await page.setViewportSize({width, height})
        const box = await popup.boundingBox()
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, `${view} ${width}: ${JSON.stringify(box)}`)
        assert.equal(await popup.evaluate(p => { const r = p.getBoundingClientRect(); return [[r.left + 8, r.top + 8], [r.right - 8, r.top + 8], [r.left + 8, r.bottom - 8], [r.right - 8, r.bottom - 8]].every(([x, y]) => p.contains(document.elementFromPoint(x, y))) }), true, `${view} ${width}: covered`)
      }
      assert.ok((await popup.getByRole('button', exact('關閉功能模組')).boundingBox()).width < 60, 'the close button takes its own size')
      await look('modules-' + (view === '回測結果' ? 'backtests' : 'strategies'), '.strategy-modules-popup')
      for (const box of await popup.getByRole('switch').all()) if (!await box.isChecked()) { await box.click(); await page.waitForFunction(() => !document.querySelector('.strategy-modules input').disabled) }
      await page.keyboard.press('Escape')
      await popup.waitFor({state: 'detached'})
      assert.equal(await page.evaluate(() => document.activeElement.textContent), '功能模組', 'the focus comes back')
    }
    await page.getByRole('button', exact('我的帳號')).click()
    await page.getByRole('tab', exact('功能模組')).click()
    await look('modules-account', '.account-drawer')
    await page.keyboard.press('Escape')
    await page.locator('.account-drawer').waitFor({state: 'detached'})

    // 規則組合, with its editor and the pairings open.
    await page.locator('.strategy-list').getByRole('button', {name: /^驗收兩套回測(?! v)/}).click()
    const combos = page.locator('.strategy-combos')
    await combos.waitFor()
    for (const set of ['均線多頭', '跌深反彈']) { await combos.locator('.combo-tools').getByRole('button', exact(set)).click(); await combos.getByText(`已從「${set}」拆出規則`).waitFor() }
    await combos.getByRole('button', exact('＋出場規則')).click()
    await combos.getByRole('button', exact('展開全部搭配')).click()
    for (const box of await combos.locator('.combo-expand-kinds input').all()) await box.check()
    await look('combos', '.strategy-combos')
    // The report of a comparison: its results, and a combination in full.
    await combos.locator('.rule-editor').getByRole('button', exact('取消')).click()
    const day = n => new Date(Date.now() + 8 * 36e5 - n * 864e5).toISOString().slice(0, 10)
    await combos.getByLabel('開始日期').fill(day(120)); await combos.getByLabel('結束日期').fill(day(1))
    await combos.getByRole('button', {name: /^回測啟用的 \d+ 個組合$/}).click()
    const go = page.getByRole('button', {name: /^仍然算到|執行$/}), sent = combos.getByText(/已送出 \d+ 個組合/)
    await Promise.race([sent.waitFor(), go.first().waitFor()])
    if (await go.count()) await go.first().click()
    await combos.locator('.combo-reports li').first().getByText(/個組合 · 已完成/).waitFor({timeout: 90000})
    await look('combo-reports', '.combo-reports')
    await combos.locator('.combo-reports').getByRole('button', exact('開啟報告')).first().click()
    const report = page.locator('.backtest-report')
    await report.locator('.condition-bar').first().waitFor()
    await look('report', '.backtest-report')
    await look('report-bar', '.report-bar')
    await report.locator('.condition-name button').first().click()
    await report.locator('.backtest-result .backtest-headline').waitFor(); await page.waitForTimeout(800)
    await look('report-picked', '.backtest-report')
    await look('report-bar-picked', '.report-bar')

    // 條件分析, and a reminder of a stock still held.
    await page.getByRole('button', exact('回測結果')).click()
    await page.locator('.research-table').getByRole('button', {name: /^驗收兩套回測 · v/}).last().click()
    await page.locator('.condition-analysis tbody tr').first().waitFor()
    await look('conditions', '.condition-analysis')
    await page.getByRole('button', exact('返回回測紀錄')).click()
    await look('backtest-list', '.backtest-records')
    await page.locator('.research-table').getByRole('button', {name: /^驗收兩套回測 · v/}).last().click()
    await page.getByRole('tab', {name: /期末持倉/}).click()
    await page.locator('.backtest-details').getByRole('button', exact('提醒我')).first().click()
    await page.locator('.reminder-form select').first().selectOption('both')
    await look('remind-held', '.backtest-details')

    // Leaving with the form open leaves nothing broken.
    // 個股提醒.
    await page.getByRole('button', exact('個股提醒')).click()
    await page.getByRole('button', exact('＋登記股票')).click()
    await page.locator('.reminder-form select').first().selectOption('both')
    await look('reminders', '.position-reminders')
    assert.deepEqual(wrong, [])
    console.log('strategy modules layout ok')
  } catch (e) {
    if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'failed.png')}) }
    throw e
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
