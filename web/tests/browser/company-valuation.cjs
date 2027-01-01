// The stock page's 公司基本資料, 估值 and 估值圖表 (user, 2026-12-22) against
// TestSitePreview, whose companies are made up (company_preview_test.go):
// a lightbox left of 進階分析, a fifth side tab with numbers only and
// assumptions the reader can change, and a lower tab with the charts. Funds
// have none of the three.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/company-valuation.cjs [screenshot dir]
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const errors = []
  const open = async (size, theme) => {
    const context = await browser.newContext({viewport: size, deviceScaleFactor: 1})
    const page = await context.newPage()
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()) })
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    // The account keeps the theme, so it is picked as a member would.
    await page.locator('.topbar .theme-more').click()
    await page.getByRole('menu', {name: '樣式'}).getByRole('menuitemradio', {name: {dark: '深色', light: '明亮'}[theme]}).click()
    await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
    await page.waitForTimeout(300)
    return page
  }
  const stock = async (page, symbol, query = '') => {
    await page.goto(`${base}/?symbol=${symbol}&mode=daily${query}`)
    await page.locator('.workbench').waitFor()
    await page.waitForFunction(() => /\d/.test(document.querySelector('.workbench-quote')?.textContent || ''))
    await page.waitForTimeout(500)
  }
  const shot = async (page, name, target) => { if (out) { fs.mkdirSync(out, {recursive: true}); await (target || page).screenshot({path: path.join(out, name + '.png')}) } }
  // The whole of the lower tab, which scrolls inside the page.
  const tall = async (page, name, target) => {
    if (!out) return
    const size = page.viewportSize()
    await page.setViewportSize({width: size.width, height: 4200}); await page.waitForTimeout(500)
    await shot(page, name, target)
    await page.setViewportSize(size); await page.waitForTimeout(300)
  }
  // Nothing sticks out of its column, and no tab breaks into two lines.
  const fits = async (page, selector, why) => {
    const bad = await page.locator(selector).first().evaluate(root => {
      const edge = root.getBoundingClientRect(), out = []
      for (const e of root.querySelectorAll('*')) {
        if (e.closest('.table-scroll, .echart, [hidden]') || !e.getClientRects().length) continue
        const r = e.getBoundingClientRect()
        if (r.right > edge.right + 1.5 || r.left < edge.left - 1.5) out.push(e.tagName + '.' + e.className + ':' + (e.textContent || '').slice(0, 30))
      }
      return out.slice(0, 5)
    })
    assert.deepEqual(bad, [], why)
  }
  try {
    for (const theme of ['dark', 'light']) {
      const page = await open({width: 1440, height: 1000}, theme)
      await stock(page, '2330')
      // 公司基本資料｜進階分析｜加入自選.
      const buttons = await page.locator('.stock-header-actions button').allInnerTexts()
      assert.deepEqual(buttons, ['公司基本資料', '進階分析', '加入自選'])
      const trigger = page.getByRole('button', exact('公司基本資料'))
      await trigger.click()
      const dialog = page.getByRole('dialog', {name: /公司基本資料$/})
      await dialog.locator('.company-facts').waitFor()
      const text = await dialog.innerText()
      for (const part of ['主要經營業務', '依客戶之訂單', '驗收甲', '驗收丙（資深副總經理暨財務長）', '1987/02/21', '新台幣 10元', '10,000 張', '半導體業', '產業鏈位置', '示範封裝', '資料日期']) assert.ok(text.includes(part), '基本資料要有 ' + part)
      const link = dialog.getByRole('link')
      assert.equal(await link.getAttribute('href'), 'https://company.invalid/tw'); assert.match(await link.getAttribute('rel'), /noopener/)
      await fits(page, '.company-surface', '基本資料不能超出燈箱')
      await shot(page, `profile-${theme}`)
      await page.keyboard.press('Escape')
      await dialog.waitFor({state: 'detached'})
      assert.ok(await page.locator('.workbench').isVisible(), '按 Esc 只關燈箱')
      assert.ok(await trigger.evaluate(e => e === document.activeElement), '焦點回到按鈕')
      await trigger.click(); await dialog.locator('.company-facts').waitFor()
      await page.mouse.click(8, 500)
      await dialog.waitFor({state: 'detached'})

      // The fifth side tab, one line each.
      const tabs = page.getByRole('tablist', exact('右側資訊')).getByRole('tab')
      assert.deepEqual(await tabs.allInnerTexts(), ['策略', '籌碼', '籌碼分布', '融資', '估值'])
      assert.deepEqual(await tabs.evaluateAll(l => l.filter(e => e.getBoundingClientRect().height > 40 || e.scrollWidth > e.clientWidth).map(e => e.textContent)), [], '分頁不能換行或塞不下')
      await tabs.filter({hasText: '估值'}).click()
      const side = page.locator('#side-panel-value')
      await side.locator('.value-range dd').first().waitFor()
      assert.equal(await side.locator('canvas, svg').count(), 0, '右側只放數字')
      const prices = () => side.locator('.value-range dd').allInnerTexts()
      const before = await prices(), [low, mid, high] = before.map(v => Number(v.replaceAll(',', '')))
      assert.ok(low <= mid && mid <= high && low > 0, before.join())
      const sideText = await side.innerText()
      for (const part of ['法人預估', '目標價中位數', '本站推算', '不是個人化的投資建議', '不能用來預測漲跌']) assert.ok(sideText.includes(part), '估值要有 ' + part)
      assert.ok(!/買進|賣出/.test(sideText), '不能出現買賣字樣')
      assert.match(await side.getByRole('link').first().getAttribute('href'), /^https:\/\/news\.cnyes\.com\/news\/id\/\d+$/)
      await fits(page, '#side-panel-value', '估值不能超出右側欄')
      await shot(page, `side-${theme}`, page.locator('.workbench-side'))

      // The reader's own assumptions, and back.
      await side.getByRole('button', {name: /^自行調整假設/}).click()
      const eps = side.getByLabel('未來四季每股盈餘'), own = await eps.inputValue()
      await eps.fill(String(Number(own) * 2))
      assert.notDeepEqual(await prices(), before)
      assert.match(await side.locator('.value-range-head').innerText(), /自訂假設/)
      await side.getByLabel('保守本益比').fill('999')
      assert.match(await side.getByRole('alert').innerText(), /由小到大/)
      await shot(page, `adjust-${theme}`, page.locator('.workbench-side'))
      await side.getByRole('button', exact('還原')).click()
      assert.deepEqual(await prices(), before); assert.equal(await eps.inputValue(), own)

      // The charts are the first lower tab; 法人籌碼 stays the one opened.
      const lower = page.locator('.workbench-content-tabs button')
      assert.equal((await lower.allInnerTexts())[0], '估值圖表')
      assert.equal(await lower.filter({hasText: '法人籌碼'}).getAttribute('class'), 'active')
      await side.getByRole('button', exact('看估值圖表')).click()
      const board = page.locator('.value-board')
      await board.waitFor()
      assert.equal(await lower.first().getAttribute('class'), 'active')
      await page.waitForTimeout(600)
      const names = await board.locator('.echart').evaluateAll(l => l.map(e => e.getAttribute('aria-label')))
      assert.deepEqual(names, ['本益比河流圖', '每股盈餘單期走勢', '年度每股盈餘與現金股利', '毛利率、營業利益率、淨利率與權益報酬率', '月營收年增率', '法人預估每股盈餘的調整', '法人目標價的調整'])
      await fits(page, '.value-board', '圖表不能超出版面')
      await tall(page, `charts-${theme}`, board)
      const river = board.locator('.echart').first(), box = await river.boundingBox()
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5)
      await page.waitForTimeout(300)
      await shot(page, `river-tip-${theme}`, river)
      await board.getByRole('tab', exact('股價淨值比')).click()
      await board.getByRole('img', exact('股價淨值比河流圖')).waitFor()
      await page.waitForTimeout(300)
      await shot(page, `river-pb-${theme}`, board.locator('.value-figure').first())
      await board.getByRole('tab', exact('本益比')).click()
      await board.getByText('看數字').click()
      assert.ok(await board.locator('.value-tables tbody tr').count() > 20)
      assert.match(new URL(page.url()).search, /tab=estimate/)
      await page.context().close()
    }

    // The other kinds of companies.
    const page = await open({width: 1440, height: 1000}, 'dark')
    await page.evaluate(() => localStorage.setItem('twstock:workbench-side-tab', 'value'))
    const side = page.locator('#side-panel-value')
    const kinds = {'2882': [/金融業/, /沒有營業利益/, /沒有 FactSet 調查/], '2603': [/目前沒有獲利/, /本益比沒有意義/, /沒有連續三年/], '1101': [/穩定配息/, /本站推算/], '3008': [/還不能推算/]}
    for (const [symbol, parts] of Object.entries(kinds)) {
      await stock(page, symbol, '&tab=estimate')
      await side.locator('.value-range').waitFor()
      const text = await side.innerText()
      for (const part of parts) assert.match(text, part, symbol)
      await fits(page, '#side-panel-value', symbol + ' 的估值不能超出右側欄')
      await shot(page, `side-${symbol}`, page.locator('.workbench-side'))
      await page.locator('.value-board').waitFor(); await page.waitForTimeout(400)
      await tall(page, `charts-${symbol}`, page.locator('.value-board'))
      if (symbol === '1101') assert.match(await page.locator('.value-notes').innerText(), /業外/)
    }
    // A fund: no button, no tab, and the link to the charts opens its own tab.
    await stock(page, '0050', '&tab=estimate')
    assert.deepEqual(await page.locator('.stock-header-actions button').allInnerTexts(), ['進階分析', '加入自選'])
    assert.deepEqual(await page.getByRole('tablist', exact('右側資訊')).getByRole('tab').allInnerTexts(), ['策略', '籌碼', '籌碼分布', '融資'])
    assert.equal(await page.locator('#side-tab-strategy').getAttribute('aria-selected'), 'true')
    assert.equal((await page.locator('.workbench-content-tabs button').allInnerTexts())[0], '法人籌碼')
    assert.equal(await page.locator('.workbench-content-tabs button.active').innerText(), '法人籌碼')
    await page.context().close()

    // A phone.
    const phone = await open({width: 700, height: 844}, 'dark')
    await stock(phone, '2330', '&tab=estimate')
    await phone.locator('.value-board').waitFor(); await phone.waitForTimeout(600)
    await fits(phone, '.value-board', '手機的圖表不能超出畫面')
    await tall(phone, 'phone-charts', phone.locator('.value-board'))
    await phone.getByRole('button', exact('公司基本資料')).click()
    await phone.locator('.company-facts').waitFor()
    await fits(phone, '.company-surface', '手機的燈箱不能超出畫面')
    await shot(phone, 'phone-profile')
    await phone.keyboard.press('Escape')
    await phone.getByRole('button', exact('策略／籌碼')).click()
    await phone.getByRole('tab', exact('估值')).click()
    await phone.locator('.value-range dd').first().waitFor()
    await fits(phone, '#side-panel-value', '手機的估值不能超出畫面')
    await shot(phone, 'phone-side')
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '手機不能左右捲動')
    assert.deepEqual(errors, [])
    console.log('公司基本資料、估值與估值圖表：全部通過')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
