// The site around its pages on a phone (docs/phone.md), in Chrome with real touches
// and in WebKit, the iPhone's engine. Serve the fixture first: SITE_PREVIEW=1
// PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// node tests/browser/site-phone.cjs [chromium|webkit] [dark|light] [<folder for screenshots>]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const playwright = require('playwright')
const {layoutIssues} = require('./layout-checks.cjs')

const engine = process.argv[2] || 'chromium', theme = process.argv[3] || 'dark', shots = process.argv[4], base = process.env.SITE_BASE || 'http://127.0.0.1:8081'
const exact = name => ({name, exact: true})
const upright = [[375, 548], [402, 714], [440, 796]], sideways = [[750, 330]]
// The pages that have been laid out for a phone, and have to keep to all of it.
const pages = ['overview', 'realtime', 'watch', 'market', 'research', 'heatmap', 'flow', 'marketdata', 'calendar', 'daytrade', 'disposition', 'screeners', 'pine-notify', 'notify', 'ai', 'strategies', 'backtests', 'rules', 'margin-levels', 'data', 'members', 'notify-admin', 'ai-admin', 'settings']

/** What a phone's page has to keep to, whatever is on it. */
const wrong = landscape => {
  const out = [], root = [...document.querySelectorAll('dialog[open]')].at(-1) || document.querySelector('.phone-app')
  const seen = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'
  for (const e of root.querySelectorAll('button,select,input,textarea,summary,[role=tab]')) {
    // A map's own pieces are as large as what they stand for; the list below it has them all.
    if (!seen(e) || e.closest('svg,.heat-tiles,.flow-tiles,.flow-grid-names,[inert]') || e.matches('[type=range],[type=file],.term')) continue
    const field = e.matches('input,select,textarea'), check = e.matches('[type=checkbox],[type=radio]'), r = (check ? e.closest('label,[data-tick]') || e : e).getBoundingClientRect(), what = (e.getAttribute('aria-label') || e.textContent || e.type || '').trim().slice(0, 18)
    if (r.height < (landscape ? 40 : 43.5)) out.push(`low ${Math.round(r.height)} ${e.tagName} ${what}`)
    if (r.width < 30) out.push(`narrow ${Math.round(r.width)} ${what}`)
    if (field && !check && parseFloat(getComputedStyle(e).fontSize) < 16) out.push(`small letters ${what}`)
  }
  if (document.documentElement.scrollWidth > innerWidth) out.push(`the page is wider than the phone: ${document.documentElement.scrollWidth}`)
  return [...new Set(out)]
}
const inPage = `(${layoutIssues})({theme: '${theme}', only: [...([...document.querySelectorAll('dialog[open]')].at(-1) || document.querySelector('.phone-app')).querySelectorAll('*')]})`

;(async () => {
  if (shots) fs.mkdirSync(shots, {recursive: true})
  const browser = await playwright[engine].launch(engine === 'chromium' ? {executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'} : {})
  const context = await browser.newContext({viewport: {width: 402, height: 714}, deviceScaleFactor: 1, isMobile: true, hasTouch: true, locale: 'zh-TW'})
  const page = await context.newPage(), errors = [], issues = []
  const mind = p => { p.setDefaultTimeout(10000); p.on('pageerror', e => { if (!/due to access control checks/.test(e.message)) errors.push(e.message) }) }
  mind(page)
  // Tables as cards have no columns: what sorts them is a row above.
  const lists = true
  const look = async (name, p = page, sizes = upright) => {
    for (const [width, height] of sizes) {
      if (p.viewportSize().width !== width) { await p.setViewportSize({width, height}); await p.waitForTimeout(260) }
      issues.push(...(await p.evaluate(wrong, width > height)).map(w => `${name} ${width}: ${w}`))
      // 資金流向's date behind the bubbles is meant to be faint, a tile of 熱力圖 has the colour of its change, and a legend for a screen reader is a dot.
      for (const issue of await p.evaluate(inPage)) if (!/flow-date|heat-tile|> legend/.test(issue.where) && !(issue.kind === 'column' && lists)) issues.push(`${name} ${width}: ${issue.kind} ${issue.where} ${issue.detail}`)
      if (shots) await p.screenshot({path: path.join(shots, `${engine}-${name}-${theme}-${width}.png`)})
    }
    if (p.viewportSize().width !== 402) { await p.setViewportSize({width: 402, height: 714}); await p.waitForTimeout(200) }
  }
  const title = (p = page) => p.locator('.phone-title h1').textContent(), on = (view, p = page) => p.locator(`.phone-app[data-view="${view}"]`).waitFor()
  const five = name => page.locator('.phone-nav').getByRole('button', {name}), sheet = page.locator('dialog.phone-sheet[open]')
  const open = async (view, p = page) => { await p.locator('.phone-nav button').last().click(); await p.locator(`.phone-group button[data-view="${view}"]`).click(); await on(view, p) }
  const settle = (p = page) => p.waitForFunction(() => !document.querySelector('main .loading-row,main .spinner:not(.tiny)'), null, {timeout: 8000}).catch(() => {}).then(() => p.waitForTimeout(350))

  await page.goto(base + '/__qa/enter'); await on('overview')
  // No computer's frame; one bar above, and the page right below it.
  assert.equal(await page.locator('.sidebar,.topbar,.page-heading').count(), 0)
  // The member's own choice of colours, from the menu.
  await page.locator('.phone-nav button').last().click()
  await sheet.getByRole('button', exact(theme === 'light' ? '明亮' : '深色')).click()
  await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
  await page.waitForTimeout(400)
  await look('menu', page, [[375, 548], [402, 714]])
  // All of the computer's pages are in it.
  const all = await sheet.locator('.phone-group button[data-view]').evaluateAll(buttons => buttons.map(b => b.dataset.view))
  assert.deepEqual(pages.filter(view => !all.includes(view)), [])
  // The way back closes what was opened last, and only that.
  await page.goBack(); await sheet.waitFor({state: 'detached'}); await on('overview')
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('twstock:phone')) localStorage.removeItem(k) })

  // The five, and the way back through the pages that were seen.
  for (const [name, view, heading] of [['看盤', 'realtime', '即時看盤'], ['自選', 'watch', '自選股'], ['選股', 'screeners', '快速選股'], ['總覽', 'overview', '盤後總覽']]) {
    await five(name).click(); await on(view)
    assert.equal(await title(), heading)
    assert.equal(await five(name).getAttribute('aria-current'), 'page')
  }
  for (const view of ['screeners', 'watch', 'realtime', 'overview']) { await page.goBack(); await on(view) }
  // 即時看盤 begins with the two indices, each leading to its chart, and back.
  await five('看盤').click(); await on('realtime')
  assert.equal(await page.locator('.phone-indices button').count(), 2)
  await page.getByRole('button', {name: '櫃買指數，查看圖表'}).click(); await page.locator('.market-overlay').waitFor()
  assert.match(await page.locator('.market-overlay .phone-index-name').textContent(), /櫃買/)
  // It has its place in the history a few milliseconds after it is seen; a script can be faster.
  await page.waitForFunction(() => history.state?.layer === 2)
  await page.goBack(); await page.locator('.market-overlay').waitFor({state: 'detached'}); await on('realtime')
  await page.goBack(); await on('overview')

  // What it is about, the day and the rules are behind the page's name.
  await page.locator('.phone-title').click()
  assert.ok(await sheet.locator('.phone-about').isVisible())
  await sheet.getByLabel('分析日期').waitFor(); await sheet.getByLabel('規則版本').waitFor()
  await look('about', page, [[375, 548]])
  await page.goBack(); await sheet.waitFor({state: 'detached'})

  // A list of stocks: cards, its filters behind one button, and the table.
  await open('market'); await settle()
  const cards = page.locator('.stock-card')
  assert.ok(await cards.count() >= 5)
  assert.equal(await page.locator('.stock-table').count(), 0)
  await page.getByRole('button', {name: /^篩選/}).click()
  await look('filters', page, [[375, 548], [402, 714]])
  await sheet.getByLabel('市場', {exact: true}).selectOption('tpex'); await sheet.getByLabel('排序欄位').selectOption('close:desc')
  await sheet.getByRole('button', exact('完成')).click(); await settle()
  assert.equal(await page.locator('.phone-find button.has-filters b').textContent(), '2')
  const prices = await cards.locator('.stock-card-price b').evaluateAll(all => all.map(e => Number(e.textContent.replaceAll(',', ''))))
  assert.ok(prices.length && prices.every((v, i) => !i || v <= prices[i - 1]), prices.join())
  for (const note of await cards.locator('.stock-card-name small').allTextContents()) assert.match(note, /上櫃/)
  await page.getByRole('button', {name: /^篩選/}).click(); await sheet.getByRole('button', exact('清除全部篩選')).click(); await page.goBack(); await sheet.waitFor({state: 'detached'})
  await page.getByRole('button', exact('改用表格')).click()
  await page.locator('.stock-table tbody tr').first().waitFor()
  // Its first column stays while the others go by.
  const first = await page.evaluate(async () => { const box = document.querySelector('.phone-market .table-scroll'), cell = box.querySelector('tbody td'), at = cell.getBoundingClientRect().left; box.scrollLeft = 300; await new Promise(r => requestAnimationFrame(r)); return [at, cell.getBoundingClientRect().left, box.scrollLeft] })
  assert.ok(Math.abs(first[0] - first[1]) < 1 && first[2] > 100, first.join())
  await look('table', page, [[402, 714]])
  await page.reload(); await on('overview'); await open('market')
  await page.locator('.stock-table').waitFor()
  await page.getByRole('button', exact('改用卡片')).click(); await cards.first().waitFor()
  // A stock from it, and back to the same place of the list.
  await page.evaluate(() => scrollTo(0, 400)); await page.waitForTimeout(150)
  const place = await page.evaluate(() => scrollY)
  await cards.nth(3).locator('.stock-card-open').click(); await page.locator('.stock-phone').waitFor()
  await page.goBack(); await page.locator('.stock-phone').waitFor({state: 'detached'}); await on('market')
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - place) < 3)
  // The site's own dialogs: up from the bottom, and the way back closes them.
  await cards.nth(1).locator('.stock-card-star').click()
  const dialog = page.locator('dialog[open]'); await dialog.waitFor(); await page.waitForTimeout(500)
  const low = await dialog.evaluate(e => [Math.round(e.getBoundingClientRect().bottom), innerHeight, Math.round(e.getBoundingClientRect().width), innerWidth])
  assert.ok(low[0] === low[1] && low[2] === low[3], low.join())
  await look('groups', page, [[375, 548]])
  await page.goBack(); await dialog.waitFor({state: 'detached'}); await on('market')
  await page.goBack(); await on('overview')

  // The map: an industry opens, and the way back closes it.
  await open('heatmap'); await settle()
  await page.locator('.heat-rank li button').first().click(); await page.locator('.heat-bar nav').waitFor()
  await page.goBack(); await page.locator('.heat-bar nav').waitFor({state: 'detached'}); await on('heatmap')

  // The index: a finger goes through the days, and one held picks one.
  await open('marketdata'); await settle()
  await page.getByRole('button', exact('日K')).click(); await settle()
  const chart = page.locator('.market-chart'), days = () => chart.evaluate(e => [e.dataset.visibleFrom, e.dataset.visibleTo, Number(e.dataset.visibleCount)])
  await chart.scrollIntoViewIfNeeded()
  const box = await chart.boundingBox(), y = box.y + 90, before = await days()
  if (engine === 'chromium') {
    const cdp = await context.newCDPSession(page), touch = (type, points) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints: points.map(([x, y], id) => ({id, x, y}))})
    const drag = async (from, to, hold = 0) => { await touch('touchStart', from); if (hold) await page.waitForTimeout(hold); for (let i = 1; i <= 8; i++) { await touch('touchMove', from.map(([x, y], n) => [x + (to[n][0] - x) * i / 8, y])); await page.waitForTimeout(16) } await page.waitForTimeout(120); await touch('touchEnd', []); await page.waitForTimeout(200) }
    await drag([[100, y]], [[260, y]])
    const earlier = await days()
    assert.ok(earlier[0] < before[0] && earlier[1] < before[1] && earlier[2] === before[2], JSON.stringify([before, earlier]))
    await drag([[140, y], [220, y]], [[70, y], [300, y]])
    assert.ok((await days())[2] < before[2])
    await drag([[120, y]], [[200, y]], 420)
    await page.getByRole('button', exact('取消選取')).click()
    await page.getByRole('button', exact('回到最新')).click()
    assert.equal((await days())[1], before[1])
  }
  await page.locator('.phone-index-name').click()
  await sheet.getByRole('button', {name: /加權/}).click(); await sheet.waitFor({state: 'detached'})
  assert.match(await page.locator('.phone-index-name').textContent(), /加權/)
  await page.goBack(); await on('heatmap'); await page.goBack(); await on('overview')

  // 快速選股: one part of the editor at a time, the run in reach, and its stocks.
  await five('選股').click(); await on('screeners'); await settle()
  const part = n => page.locator(`.screener-step-toggle[aria-controls=screener-step-${n}-body]`)
  assert.deepEqual(await page.locator('.screener-step-toggle').evaluateAll(all => all.map(e => e.getAttribute('aria-expanded'))), ['false', 'false', 'true', 'false'])
  await part(2).click()
  assert.deepEqual(await page.locator('.screener-step-toggle').evaluateAll(all => all.map(e => e.getAttribute('aria-expanded'))), ['false', 'true', 'false', 'false'])
  await look('scope', page, [[375, 548], [402, 714]])
  await part(3).click(); await look('conditions', page, [[375, 548], [402, 714]])
  const bar = await page.evaluate(() => [document.querySelector('.screener-runbar').getBoundingClientRect().bottom, document.querySelector('.phone-nav').getBoundingClientRect().top])
  assert.ok(bar[0] <= bar[1] + 1, bar.join())
  await page.locator('.phone-shelf').click(); await look('templates', page, [[375, 548]])
  await sheet.locator('.shared-open').click(); await page.locator('dialog.shared-dialog[open]').waitFor(); await look('shared', page, [[402, 714]])
  await page.goBack(); await page.locator('dialog.shared-dialog[open]').waitFor({state: 'detached'}); await sheet.waitFor()
  await sheet.locator('.phone-shelf-list button:not([aria-haspopup])').nth(1).click(); await sheet.waitFor({state: 'detached'})
  assert.notEqual(await page.locator('.phone-shelf b').textContent(), '我的選股條件')
  await page.getByRole('button', exact('開始選股')).click()
  await page.locator('.screening-result .screening-state.done').waitFor({timeout: 60000})
  await page.locator('.screening-table .screening-stock button').first().waitFor(); await page.waitForTimeout(400)
  await look('result', page, [[375, 548], [402, 714]])
  await page.getByRole('button', exact('排序與匯出')).click(); await look('sort', page, [[402, 714]])
  await page.goBack(); await sheet.waitFor({state: 'detached'}); await on('screeners')

  // 策略研究: the parts one at a time too; a backtest's report, and back to the list and no further.
  await open('strategies'); await settle()
  assert.equal(await page.locator('.strategy-section.open').count(), 1)
  await page.getByRole('button', {name: /進出場條件/}).click()
  assert.equal(await page.locator('.strategy-section.open').count(), 1)
  await look('sets', page, [[375, 548], [402, 714]])
  await open('backtests'); await settle()
  const list = page.locator('.research-table')
  assert.equal(await list.getAttribute('data-cards'), '')
  assert.equal(await list.evaluate(t => getComputedStyle(t.tBodies[0].rows[0]).display), 'grid')
  await page.getByRole('button', exact('改用表格')).click()
  assert.equal(await list.evaluate(t => getComputedStyle(t.tBodies[0].rows[0]).display), 'table-row')
  await page.getByRole('button', exact('改用卡片')).click()
  await page.locator('[data-report]').nth(2).click(); await page.locator('.backtest-headline').waitFor(); await settle()
  // What it came to is above what it was made of.
  assert.ok(await page.evaluate(() => document.querySelector('.backtest-headline').getBoundingClientRect().top < document.querySelector('.backtest-version').getBoundingClientRect().top))
  await look('report', page, [[375, 548], [402, 714]])
  await page.locator('.backtest-trips').scrollIntoViewIfNeeded(); await look('trips', page, [[402, 714]])
  await page.goBack(); await list.waitFor(); await on('backtests')
  await page.goBack(); await on('strategies')
  await page.goBack(); await on('screeners'); await page.goBack(); await on('overview')

  // 進階分析: the chart has the page, the code is asked for, and back leads to the stock.
  await page.goto(base + '/?symbol=2330&mode=daily')
  await page.getByRole('button', exact('更多')).click(); await sheet.getByRole('button', exact('進階分析')).click()
  const pine = page.locator('dialog.pine-workspace'); await pine.locator('canvas').first().waitFor({timeout: 20000}); await page.waitForTimeout(1200)
  const fills = await page.evaluate(() => [document.querySelector('.pine-chart').getBoundingClientRect().height, innerHeight, document.querySelector('.pine-phone-nav').getBoundingClientRect().bottom])
  assert.ok(fills[0] > fills[1] * .7 && fills[2] === fills[1], fills.join())
  assert.equal(await pine.locator('.pine-editor').isVisible(), false)
  // The drawing tools are by name in a sheet, not a column of icons beside the chart; two taps make a line.
  assert.equal(await pine.locator('.vela-dtb').isVisible().catch(() => false), false)
  const draw = pine.locator('.pine-phone-nav').getByRole('button', exact('畫圖'))
  await draw.click(); await look('draw', page, [[375, 548], [402, 714]])
  assert.ok(await sheet.locator('.pine-phone-draw-tools button').count() > 60)
  await sheet.getByRole('button', exact('趨勢線')).first().click(); await sheet.waitFor({state: 'detached'})
  await pine.locator('.pine-phone-held').getByText('趨勢線').waitFor()
  const plot = await pine.locator('.pine-chart').boundingBox()
  for (const [x, y] of [[70, 280], [250, 150]]) { await page.touchscreen.tap(plot.x + x, plot.y + y); await page.waitForTimeout(350) }
  await pine.locator('.pine-phone-held').waitFor({state: 'detached'})
  await draw.click(); await sheet.getByRole('button', exact('清除全部圖形（1）')).click(); await sheet.getByRole('button', exact('清除全部圖形')).waitFor()
  await sheet.getByRole('button', exact('復原')).click(); await sheet.getByRole('button', exact('清除全部圖形（1）')).waitFor()
  await page.goBack(); await sheet.waitFor({state: 'detached'}); assert.ok(await pine.isVisible())
  await pine.getByRole('button', exact('編輯器')).click(); await pine.getByLabel('Pine Script 原始碼').waitFor()
  await pine.getByRole('button', exact('套用到圖表')).click(); await pine.locator('.pine-editor').waitFor({state: 'hidden', timeout: 20000})
  await pine.getByRole('button', exact('參數（1）')).click(); await sheet.getByRole('button', exact('調整參數')).waitFor()
  await page.goBack(); await sheet.waitFor({state: 'detached'}); assert.ok(await pine.isVisible())
  await pine.getByRole('button', exact('工具')).click(); await sheet.getByLabel('圖表類型').waitFor(); await sheet.getByRole('button', exact('回放')).click()
  await pine.locator('.pine-replay').waitFor(); assert.equal(await sheet.count(), 0)
  await pine.getByRole('button', exact('返回個股')).click(); await pine.waitFor({state: 'detached'})
  await page.locator('.stock-phone').waitFor()
  await page.goto(base + '/'); await on('overview')

  // Every page, on every phone: four at once.
  const queue = [...pages]
  const others = await Promise.all([1, 2, 3].map(async () => { const p = await context.newPage(); mind(p); await p.goto(base + '/'); await on('overview', p); return p }))
  await Promise.all([page, ...others].map(async p => {
    while (queue.length) {
      const view = queue.shift()
      if (view !== 'overview' || await p.locator('.phone-app[data-view=overview]').count() === 0) await open(view, p)
      await settle(p); await p.evaluate(() => scrollTo(0, 0))
      const top = await p.evaluate(() => { const first = document.querySelector('main').firstElementChild; return [document.querySelector('.phone-bar').getBoundingClientRect().bottom, first.getBoundingClientRect().top] })
      assert.ok(top[0] <= 54 && top[1] <= 70, `${view}: ${top}`)
      await look(view, p, [...upright, ...sideways])
    }
  }))

  // Before signing in: what signs in is on the first screen.
  const fresh = await browser.newContext({viewport: {width: 375, height: 548}, isMobile: true, hasTouch: true, locale: 'zh-TW'}), login = await fresh.newPage()
  await login.goto(base + '/'); const enter = login.getByRole('button', exact('登入')); await enter.waitFor()
  const at = await enter.boundingBox()
  assert.ok(at.y + at.height <= 548, `登入 at ${at.y}`)

  // A computer's window drawn narrow: what is being written stays, and the next page is a phone's.
  const wide = await browser.newContext({viewport: {width: 1280, height: 800}, locale: 'zh-TW'}), desk = await wide.newPage(); mind(desk)
  await desk.goto(base + '/__qa/enter'); await desk.locator('.topbar').waitFor()
  await desk.locator('.sidebar').getByRole('button', {name: /^策略研究/}).click()
  const written = desk.getByLabel('策略名稱').first(); await written.fill('還沒有保存的名稱')
  await desk.setViewportSize({width: 402, height: 714}); await desk.waitForTimeout(300)
  assert.equal(await desk.locator('.phone-app').count(), 0)
  assert.equal(await written.inputValue(), '還沒有保存的名稱')
  await desk.locator('.sidebar').getByRole('button', {name: /^盤後總覽/}).click(); await on('overview', desk)
  await desk.setViewportSize({width: 1280, height: 800}); await desk.waitForTimeout(200)
  await desk.locator('.phone-nav button').nth(1).click(); await desk.locator('.topbar').waitFor()

  await browser.close()
  console.log(JSON.stringify({engine, theme, errors, issues}, null, 1))
  assert.deepEqual(errors, []); assert.deepEqual(issues, [])
  console.log('site-phone: ok')
})().catch(e => { console.error(String(e.stack || e).slice(0, 1500)); process.exit(1) })
