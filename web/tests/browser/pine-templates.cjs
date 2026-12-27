// 指標範本 in 進階分析 (user, 2026-12-25: 「我想讓不懂的人可以直接套用」): found
// by group and by word, put on the chart with one click, several beside each
// other, and copied into the member's own scripts; on every width.
// Against TestSitePreview, as strategy-modules-layout.cjs:
// node tests/browser/pine-templates.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {readFileSync} = fs

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', exact = name => ({name, exact: true})
const widths = [[1920, 950], [1440, 900], [1100, 800], [768, 1000], [390, 844]]
// The faults of strategy-modules-layout.cjs: cut off, past the edge, over each other.
const text = readFileSync(path.join(__dirname, 'strategy-modules-layout.cjs'), 'utf8')
const faults = eval(text.slice(text.indexOf('const faults = ') + 15, text.indexOf('\n;(async')).trim())

;(async () => {
  const browser = await chromium.launch({headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})).newPage(), wrong = []
  page.on('pageerror', e => wrong.push('an error: ' + e.message))
  const shot = async (name, target = page) => { if (out) { fs.mkdirSync(out, {recursive: true}); await target.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.stock-header-actions').getByRole('button', exact('進階分析')).click()
    const workspace = page.locator('dialog.pine-workspace')
    await workspace.locator('.pine-canvas canvas').first().waitFor({timeout: 60000})
    await workspace.locator('.pine-data-status').waitFor({state: 'detached', timeout: 60000}).catch(() => {})
    const openTemplates = () => workspace.locator('.pine-chart-actions').getByRole('button', exact('指標範本')).click()
    const dialog = page.locator('.pine-library-dialog'), items = dialog.locator('.pine-template-list > li')
    await openTemplates()
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('tab', exact('指標範本')).getAttribute('aria-selected'), 'true')
    const total = await items.count()
    assert.equal(total, 89)
    assert.match(await items.first().innerText(), /新手推薦/, 'the ones to start with come first')
    for (const [width, height] of widths) {
      await page.setViewportSize({width, height}); await page.waitForTimeout(150)
      for (const f of await dialog.evaluate(faults)) wrong.push(`templates ${width}: ${f}`)
      await shot('templates-' + width)
    }
    await page.setViewportSize({width: 1440, height: 900})
    // With the wheel down to the last one, in each of the three lists (user, 2026-12-27:
    // 「指標範本燈箱 沒有卷軸 不能往下拉」); the two others have too few to scroll here.
    for (const tab of ['指標範本', '我的腳本', '他人分享']) {
      await dialog.getByRole('tab', exact(tab)).click(); await page.waitForTimeout(400)
      await dialog.locator('.pine-library-list').evaluate(list => {
        for (let i = 0; i < 40; i++) { const p = document.createElement('p'); p.className = 'pine-library-empty'; p.textContent = '第 ' + i + ' 行'; list.append(p) }
      })
      const box = await dialog.locator('.pine-library-scroll').boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 900)
      await page.waitForTimeout(300)
      const last = await dialog.locator('.pine-library-list > :last-child').boundingBox()
      if (!(last.y >= box.y && last.y + last.height <= box.y + box.height + 1)) wrong.push(tab + ': the wheel does not reach the end')
      const bar = await dialog.locator('.pine-library-scroll').evaluate(e => e.offsetWidth - e.clientWidth)
      if (!bar) wrong.push(tab + ': no scroll bar')
      await shot('list-end-' + tab)
      await dialog.locator('.pine-library-list').evaluate(list => { for (let i = 0; i < 40; i++) list.lastElementChild.remove() })
    }
    await dialog.getByRole('tab', exact('指標範本')).click()
    // A group, and a word in it.
    await dialog.getByRole('group', exact('範本分類')).getByRole('button', {name: /^策略回測/}).click()
    assert.equal(await items.count(), 13)
    await dialog.getByRole('group', exact('範本分類')).getByRole('button', {name: /^全部/}).click()
    await dialog.getByLabel('搜尋範本').fill('KD')
    assert.ok((await items.allInnerTexts()).some(t => t.startsWith('KD 指標')))
    await dialog.getByLabel('搜尋範本').fill('本站獨有')
    assert.equal(await items.count(), 31)
    assert.ok((await items.locator('.pine-template-head').allInnerTexts()).every(t => t.includes('本站獨有')))
    await shot('templates-own')
    await dialog.getByLabel('搜尋範本').fill('沒有這個')
    await dialog.getByText('沒有符合「沒有這個」的範本').waitFor()
    await dialog.getByLabel('搜尋範本').fill('')
    // The source is there to read.
    await dialog.getByRole('button', exact('檢視 MACD 的原始碼')).click()
    await dialog.getByLabel('MACD 的原始碼', {exact: true}).getByText('indicator("MACD")').waitFor()
    await shot('templates-source')
    await dialog.getByRole('button', exact('檢視 MACD 的原始碼')).click()
    // A table is read whatever else is on the chart (user, 2026-12-25: 「表格每次都會很不清楚」):
    // the board looks the same alone and behind lines, trades and zones added after it.
    const board = async () => {
      const box = await workspace.locator('.pine-canvas').boundingBox()
      await page.mouse.move(5, 5); await page.waitForTimeout(700)
      return page.screenshot({clip: {x: box.x + box.width - 235, y: box.y + 14, width: 155, height: 205}})
    }
    await dialog.getByRole('button', exact('套用 多空儀表板 到圖表')).click()
    await workspace.locator('.pine-studies > div').first().waitFor({timeout: 60000})
    const alone = await board()
    if (out) fs.writeFileSync(path.join(out, 'board-alone.png'), alone)
    for (const [i, name] of ['均線組合', '支撐壓力區間', '均線交叉策略'].entries()) {
      await openTemplates()
      await dialog.getByRole('button', exact(`套用 ${name} 到圖表`)).click()
      await workspace.locator('.pine-studies > div').nth(i + 1).waitFor({timeout: 60000})
    }
    const crowded = await board()
    if (out) fs.writeFileSync(path.join(out, 'board-crowded.png'), crowded)
    assert.ok(alone.equals(crowded), 'the table is in front of everything')
    while (await workspace.locator('.pine-studies > div').count()) { await workspace.locator('.pine-studies').getByRole('button', {name: /^移除/}).first().click(); await page.waitForTimeout(150) }
    await openTemplates()
    // One click each; the second beside the first.
    const studies = workspace.locator('.pine-studies > div')
    for (const [i, name] of ['均線組合', '多空儀表板', 'KD 指標', '支撐壓力區間', '成交量分布', '均線交叉策略'].entries()) {
      if (i) await openTemplates()
      await dialog.getByRole('button', exact(`套用 ${name} 到圖表`)).click()
      await dialog.waitFor({state: 'detached'})
      await studies.nth(i).waitFor({timeout: 60000})
      assert.match(await studies.nth(i).innerText(), new RegExp(name))
    }
    assert.equal(await workspace.locator('.pine-error').count(), 0)
    await page.waitForTimeout(800)
    await shot('chart-with-templates')
    // A copy of its own opens in the editor.
    await openTemplates()
    await dialog.getByRole('button', exact('複製 布林通道 到我的腳本庫')).click()
    await dialog.waitFor({state: 'detached'})
    assert.equal(await workspace.getByLabel('腳本名稱').inputValue(), '布林通道')
    await workspace.locator('.pine-chart-actions').getByRole('button', exact('我的腳本庫')).click()
    await dialog.getByRole('button', exact('套用 布林通道 到圖表')).first().waitFor()
    assert.equal(await dialog.getByRole('tab', exact('我的腳本')).getAttribute('aria-selected'), 'true')
    await shot('own-scripts')
    assert.deepEqual(wrong, [])
    console.log('ok: ' + total + ' templates')
  } catch (e) { await shot('failed'); console.error(wrong); throw e }
  finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
