// The stock page on a phone (docs/stock-phone.md), in Chrome with real touches
// and in WebKit, the iPhone's engine. Serve the fixture first: SITE_PREVIEW=1
// PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// node tests/browser/stock-phone.cjs [chromium|webkit] [dark|light] [<folder for screenshots>]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const playwright = require('playwright')
const {layoutIssues} = require('./layout-checks.cjs')

const engine = process.argv[2] || 'chromium', theme = process.argv[3] || 'dark', shots = process.argv[4], base = 'http://127.0.0.1:8081'
const exact = name => ({name, exact: true})
// iPhone SE, 15, 17 Pro and 17 Pro Max as Safari leaves them, the 17 Pro on its side
// as wide as the glass and as Safari leaves it between the corners, and the SE.
const upright = [[375, 548], [390, 664], [402, 714], [440, 796]], sideways = [[874, 340], [750, 330], [667, 325]]

/** Fingers: Chrome's are the browser's own, so that what it does with them by itself is seen too. */
async function fingers(page) {
  if (engine !== 'chromium') {
    const send = (type, points) => page.evaluate(([type, points]) => { for (const [id, x, y] of points) { const target = document.elementFromPoint(x, y) || document.body; target.dispatchEvent(new PointerEvent(type, {pointerId: id + 10, pointerType: 'touch', isPrimary: !id, clientX: x, clientY: y, bubbles: true, cancelable: true, button: 0})) } }, [type, points])
    return {down: p => send('pointerdown', p), move: p => send('pointermove', p), up: p => send('pointerup', p)}
  }
  const cdp = await page.context().newCDPSession(page), points = p => p.map(([id, x, y]) => ({id, x, y}))
  return {down: p => cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: points(p)}), move: p => cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: points(p)}), up: () => cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []})}
}
async function drag(page, touch, from, to, {hold = 0, rest = 120, steps = 8} = {}) {
  await touch.down(from.map(([x, y], id) => [id, x, y]))
  if (hold) await page.waitForTimeout(hold)
  let last
  for (let i = 1; i <= steps; i++) { last = from.map(([x, y], id) => [id, x + (to[id][0] - x) * i / steps, y + (to[id][1] - y) * i / steps]); await touch.move(last); await page.waitForTimeout(16) }
  // Held before it is let go: nothing runs on.
  if (rest) await page.waitForTimeout(rest)
  await touch.up(last); await page.waitForTimeout(150)
}
const view = page => page.evaluate(() => { const c = document.querySelector('.phone-chart'), m = document.querySelector('.phone-minute'); const d = (m || c).dataset; return {from: d.visibleFrom, to: d.visibleTo, day: c.dataset.selectedDate, bars: document.querySelectorAll('.combined-volume-plot rect[data-date]').length, held: document.querySelector('.phone-quote button[aria-label=取消選取]') != null, pinned: d.pinned || '', scroll: document.querySelector('.phone-body').scrollTop} })

/** What a phone's page has to keep to, whatever is on it. */
async function measure(page, name) {
  const wrong = await page.evaluate(() => {
    const out = [], root = document.querySelector('dialog.phone-sheet[open]') || document.querySelector('.stock-phone')
    const seen = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden'
    for (const e of root.querySelectorAll('button,select,input,summary,[role=tab]')) {
      if (!seen(e) || e.closest('.phone-plots svg')) continue
      const r = e.getBoundingClientRect(), what = (e.getAttribute('aria-label') || e.textContent || e.type || '').trim().slice(0, 16)
      const field = e.matches('input,select'), box = e.matches('input[type=checkbox]') ? e.closest('label')?.getBoundingClientRect() : r
      const least = document.querySelector('.stock-phone').dataset.mode === 'landscape' ? 40 : 43.5
      if (box && box.height < least) out.push(`low ${Math.round(box.height)} ${e.tagName} ${what}`)
      if (r.width < 30 && !e.matches('input[type=checkbox]')) out.push(`narrow ${Math.round(r.width)} ${what}`)
      if (field && !e.matches('[type=checkbox],[type=range]') && parseFloat(getComputedStyle(e).fontSize) < 16) out.push(`small letters ${what}`)
    }
    if (document.documentElement.scrollWidth > innerWidth) out.push('the page is wider than the phone')
    const body = root.querySelector('.phone-body,.phone-sheet-body'); if (body && body.scrollWidth > body.clientWidth + 1) out.push(`its middle is wider: ${body.scrollWidth} of ${body.clientWidth}`)
    return [...new Set(out)]
  })
  return wrong.map(w => `${name}: ${w}`)
}
const inPage = `(${layoutIssues})({theme: '${theme}', only: [...(document.querySelector('dialog.phone-sheet[open]') || document.querySelector('.stock-phone')).querySelectorAll('*')]})`
async function look(page, name, {sizes = upright} = {}) {
  const issues = [], before = page.viewportSize()
  for (const [width, height] of sizes) {
    await page.setViewportSize({width, height}); await page.waitForTimeout(220)
    issues.push(...await measure(page, `${name} ${width}`))
    for (const issue of await page.evaluate(inPage)) issues.push(`${name} ${width}: ${issue.kind} ${issue.where} ${issue.detail}`)
    if (shots) await page.screenshot({path: path.join(shots, `${engine}-${name}-${theme}-${width}.png`)})
  }
  await page.setViewportSize(before); await page.waitForTimeout(150)
  return issues
}

;(async () => {
  if (shots) fs.mkdirSync(shots, {recursive: true})
  const browser = await playwright[engine].launch(engine === 'chromium' ? {executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'} : {})
  const context = await browser.newContext({viewport: {width: 402, height: 714}, deviceScaleFactor: 1, isMobile: true, hasTouch: true, locale: 'zh-TW'})
  const page = await context.newPage(), errors = [], issues = []
  page.setDefaultTimeout(10000); // WebKit says this of what was still being read when the test goes to another page.
  page.on('pageerror', e => { if (!/due to access control checks/.test(e.message)) errors.push(e.message) })
  await page.goto(base + '/__qa/enter'); await page.locator('.topbar').waitFor()
  // The member's own choice of colours, as made with the switch.
  await page.locator('.topbar .theme-more').click(); await page.getByRole('menuitemradio', {name: theme === 'light' ? '明亮' : '深色'}).click()
  await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('twstock:phone')) localStorage.removeItem(k) })
  await page.goto(base + '/?symbol=2330&mode=daily')
  const chart = page.locator('.phone-plots'), nav = name => page.locator('.phone-nav').getByRole('tab', exact(name)), sheet = page.locator('dialog.phone-sheet')
  await chart.waitFor(); await page.locator('.phone-panel[data-panel=foreign_net]').waitFor(); await page.waitForTimeout(600)

  // All of it is seen without scrolling: the candles, the volume and a panel.
  for (const [width, height] of upright) {
    await page.setViewportSize({width, height}); await page.waitForTimeout(250)
    const at = await page.evaluate(() => { const b = s => document.querySelector(s).getBoundingClientRect(); return {bar: b('.phone-top').height, top: b('.chart-canvas').top, high: b('.chart-canvas').height, panel: b('.phone-panel:not(.phone-volume)').bottom, nav: b('.phone-nav').top} })
    assert.ok(at.bar <= 64 && at.top < 200 && at.high >= 190, JSON.stringify(at))
    if (height > 600) assert.ok(at.panel <= at.nav + 1, `${width}: ${JSON.stringify(at)}`)
  }
  await page.setViewportSize({width: 402, height: 714})
  issues.push(...await look(page, 'day'))

  // Fingers.
  const touch = await fingers(page), box = await page.locator('.chart-canvas').boundingBox(), y = box.y + box.height / 2
  const start = await view(page)
  assert.equal(start.bars, 63)
  await drag(page, touch, [[120, y]], [[280, y]])
  const earlier = await view(page)
  assert.ok(earlier.from < start.from && earlier.to < start.to && earlier.bars === 63 && !earlier.held, JSON.stringify(earlier))
  await page.getByRole('button', exact('回到最新')).click()
  assert.equal((await view(page)).to, start.to)
  await drag(page, touch, [[160, y], [240, y]], [[80, y], [320, y]])
  const closer = await view(page)
  assert.ok(closer.bars < 40 && closer.bars >= 10, `${closer.bars} bars`)
  await page.getByRole('button', exact('3月')).click(); await page.waitForTimeout(150)
  // As on the computer, the days around what was on screen; back to the newest.
  if (await page.getByRole('button', exact('回到最新')).count()) await page.getByRole('button', exact('回到最新')).click()
  await page.waitForTimeout(150)
  assert.deepEqual([(await view(page)).bars, (await view(page)).to], [63, start.to])
  // A tap picks the day and another lets it go; it is one tap, not two.
  await touch.down([[0, 150, y]]); await touch.up([[0, 150, y]]); await page.waitForTimeout(450)
  const picked = await view(page)
  assert.ok(picked.held && picked.day < start.to, JSON.stringify(picked))
  assert.ok(await page.locator('.phone-quote').textContent().then(t => t.includes(picked.day.replaceAll('-', '/'))))
  issues.push(...await look(page, 'held', {sizes: [[402, 714]]}))
  await touch.down([[0, 150, y]]); await touch.up([[0, 150, y]]); await page.waitForTimeout(450)
  assert.equal((await view(page)).held, false)
  // One held goes from day to day, and the chart stays.
  await drag(page, touch, [[100, y]], [[250, y]], {hold: 420})
  const moved = await view(page)
  assert.ok(moved.held && moved.day > picked.day && moved.from === start.from, JSON.stringify(moved))
  // On the volume and the panel as well.
  const low = await page.locator('.phone-panel:not(.phone-volume) svg').boundingBox()
  await touch.down([[0, 60, low.y + 20]]); await touch.up([[0, 60, low.y + 20]]); await page.waitForTimeout(450)
  assert.ok((await view(page)).day < picked.day)
  if (engine === 'chromium') {
    // Up over the chart is the page's: it scrolls, and nothing is picked.
    const day = (await view(page)).day
    await drag(page, touch, [[200, y + 80]], [[204, y - 120]], {rest: 0}); await page.waitForTimeout(400)
    const scrolled = await view(page)
    assert.ok(scrolled.scroll > 60 && scrolled.day === day && scrolled.from === start.from, JSON.stringify(scrolled))
    await page.evaluate(() => { document.querySelector('.phone-body').scrollTop = 0 })
  }

  // The pages follow the day that is held, and turn it themselves.
  const held = (await view(page)).day, slashed = d => d.replaceAll('-', '/')
  await nav('籌碼').click()
  const day = page.locator('.phone-page:not([hidden]) > .phone-days strong'), flow = page.locator('.phone-flow')
  assert.equal(await day.textContent(), slashed(held))
  await flow.waitFor()
  assert.equal(await flow.locator('tbody tr').count(), 5)
  await page.getByRole('button', exact('後一個交易日')).click()
  await page.waitForFunction(d => document.querySelector('.phone-page:not([hidden]) > .phone-days strong').textContent > d, slashed(held))
  // The fixture has the branches of the last weeks only.
  await page.getByLabel('判定日期', {exact: true}).and(page.locator('input')).fill(start.to)
  await page.waitForFunction(d => document.querySelector('.phone-page:not([hidden]) > .phone-days strong').textContent === d, slashed(start.to))
  const next = await day.textContent()
  issues.push(...await look(page, 'flow'))
  await page.getByText('計算方式').click()
  issues.push(...await look(page, 'flow-how', {sizes: [[375, 548], [402, 714]]}))
  await page.getByRole('button', {name: /^主力近 5 日/}).click(); await sheet.waitFor(); await page.waitForTimeout(400)
  issues.push(...await look(page, 'ranking', {sizes: [[402, 714]]}))
  await sheet.getByRole('button', exact('完成')).click(); await sheet.waitFor({state: 'detached'})
  for (const [name, file] of [['主力分點', 'branches'], ['籌碼分布', 'holders'], ['融資', 'margin']]) {
    await page.getByRole('tab', exact(name)).click(); await page.waitForTimeout(700)
    issues.push(...await look(page, file, {sizes: [[375, 548], [402, 714]]}))
  }
  await nav('策略').click(); await page.waitForTimeout(800)
  assert.equal(await day.textContent(), next)
  assert.ok(await page.getByRole('tab', exact('%短線方向')).count() && await page.getByLabel('研究策略').count())
  issues.push(...await look(page, 'strategy', {sizes: [[375, 548], [402, 714]]}))
  await nav('走勢').click()
  assert.equal(slashed((await view(page)).day), next)

  // 資料: each of the computer's tabs; the days are asked for only when they are one's own.
  await nav('資料').click(); await page.locator('.phone-tabs.is-long').waitFor()
  const tabs = await page.locator('.phone-tabs.is-long button').allTextContents()
  assert.deepEqual(tabs, ['估值圖表', '法人籌碼', '主力／分點', '財務營收', '行情估值', '股利事件', '更多資料', '歷史訊號', '資料缺口'])
  for (const [i, name] of tabs.entries()) {
    await page.locator('.phone-tabs.is-long button').nth(i).click(); await page.waitForTimeout(650)
    issues.push(...await look(page, 'data' + i, {sizes: [[402, 714]]}))
  }
  await page.getByRole('tab', exact('法人籌碼')).click()
  assert.equal(await page.getByLabel('資料起日').isVisible(), false)
  await page.getByLabel('資料期間').selectOption('custom')
  assert.equal(await page.getByLabel('資料起日').isVisible(), true)
  issues.push(...await measure(page, 'custom range'))

  // The panels: one at a time, remembered, or all of them.
  await nav('走勢').click()
  for (const [name, id] of [['主力', 'broker_net'], ['投信', 'trust_net'], ['自營商', 'dealer_net'], ['家數差', 'broker_branch_counts'], ['大戶', 'holders'], ['散戶', 'retail'], ['資券', 'margin_ratio'], ['帶寬', 'bandwidth'], ['KD', 'kd'], ['MACD', 'macd']]) {
    await page.locator('.phone-panels').getByRole('tab', exact(name)).click()
    await page.locator(`.phone-panel[data-panel=${id}]`).waitFor()
    assert.equal(await page.locator('.phone-panel:not(.phone-volume)').count(), 1, name)
  }
  await page.locator('.phone-panels').getByRole('tab', exact('全部展開')).click()
  assert.equal(await page.locator('.phone-panel:not(.phone-volume)').count(), 11)
  issues.push(...await measure(page, 'all panels'))
  await page.locator('.phone-panels').getByRole('tab', exact('KD')).click()

  // 圖表設定 and 更多: what else the computer's page has.
  await page.getByRole('button', exact('圖表設定')).click(); await sheet.waitFor()
  for (const what of ['移到某個月', '均線', '技術指標', '籌碼副圖的庫存與累計線', '「全部展開」的副圖']) assert.equal(await sheet.getByRole('heading', exact(what)).count(), 1, what)
  for (const what of ['五期均量百分比（主圖）', '布林軌道', '帶寬／壓縮／喇叭', '買賣家數差']) assert.equal(await sheet.getByText(what, {exact: true}).count(), 1, what)
  issues.push(...await look(page, 'settings', {sizes: [[375, 548], [402, 714]]}))
  await sheet.getByRole('button', {name: 'MA5'}).first().click()
  // The way back of the phone closes what is open, one after the other.
  await page.goBack(); await sheet.waitFor({state: 'detached'})
  assert.ok(!(await page.locator('.phone-averages').textContent()).includes('MA5 ') && await chart.isVisible())
  await page.getByRole('button', exact('更多')).click(); await sheet.waitFor()
  for (const what of ['換股票', '公司基本資料', '進階分析', '加入自選']) assert.equal(await sheet.getByRole('button', exact(what)).count(), 1, what)
  assert.ok(await sheet.getByLabel('個股 SOP 規則版本').count() && await sheet.getByLabel('研究分析日期').count())
  issues.push(...await look(page, 'more', {sizes: [[375, 548], [402, 714]]}))
  await sheet.getByLabel('研究分析日期').fill(held); await page.waitForTimeout(300)
  await sheet.getByRole('button', exact('完成')).click(); await sheet.waitFor({state: 'detached'})
  await page.locator('.phone-fixed').waitFor(); await chart.waitFor(); await page.waitForTimeout(500)
  assert.equal((await view(page)).to, held)
  issues.push(...await measure(page, 'fixed day'))
  await page.locator('.phone-fixed').getByRole('button', exact('回到最新')).click(); await page.locator('.phone-fixed').waitFor({state: 'detached'})
  // Another stock: by the name, straight from the bar.
  await page.getByRole('button', {name: /換股票$/}).click(); await sheet.waitFor(); await sheet.getByRole('button', {name: /2317/}).waitFor()
  issues.push(...await look(page, 'list', {sizes: [[375, 548], [402, 714]]}))
  await sheet.getByRole('button', {name: /2317/}).click(); await sheet.waitFor({state: 'detached'})
  await page.locator('.phone-name', {hasText: '2317'}).waitFor()
  assert.match(page.url(), /symbol=2317/)
  await page.getByRole('button', {name: /換股票$/}).click(); await sheet.getByRole('button', {name: /2330/}).click(); await sheet.waitFor({state: 'detached'})

  // The minutes: the day as a line, and candles.
  await page.getByRole('button', exact('分時')).click(); await page.locator('.phone-minute canvas').waitFor(); await page.waitForTimeout(500)
  issues.push(...await look(page, 'line', {sizes: [[375, 548], [402, 714]]}))
  const m = await page.locator('.phone-minute').boundingBox()
  await drag(page, touch, [[100, m.y + 90]], [[220, m.y + 90]])
  assert.ok((await view(page)).pinned, 'the line gives the minute under the finger')
  await page.getByRole('button', exact('取消選取')).click()
  await page.getByRole('button', exact('分K')).click(); await page.waitForTimeout(500)
  await page.getByRole('button', exact('1分')).click(); await page.waitForTimeout(900)
  issues.push(...await look(page, 'minute', {sizes: [[375, 548], [402, 714]]}))
  const now = await view(page)
  await drag(page, touch, [[120, m.y + 90]], [[300, m.y + 90]])
  assert.ok((await view(page)).from < now.from)
  await page.getByRole('button', exact('回到最新')).click(); await page.waitForTimeout(200)
  assert.equal((await view(page)).to, now.to)
  await page.locator('.phone-panels').getByRole('tab', exact('MACD')).click()
  await page.locator('.phone-panel[data-panel=macd]').waitFor()

  // On its side: the chart and nothing else, whichever page it was; and back.
  await page.getByRole('button', exact('日K')).click(); await chart.waitFor(); await page.getByRole('button', exact('半年')).click()
  await nav('籌碼').click(); await flow.or(page.locator('.side-chips')).first().waitFor()
  for (const [width, height] of sideways) {
    await page.setViewportSize({width, height}); await page.waitForTimeout(400)
    const at = await page.evaluate(() => { const r = document.querySelector('.phone-plots').getBoundingClientRect(), c = document.querySelector('.chart-canvas').getBoundingClientRect(); return {mode: document.querySelector('.stock-phone').dataset.mode, page: document.querySelector('.phone-page:not([hidden])').dataset.page, bottom: r.bottom, high: c.height, wide: c.width} })
    assert.ok(at.mode === 'landscape' && at.page === 'chart' && at.bottom <= height + 1 && at.high > height * .5 && at.wide > width * .97, JSON.stringify(at))
    issues.push(...await measure(page, 'sideways ' + width))
  }
  await page.getByLabel('副圖').selectOption('broker_net'); await page.locator('.phone-panel[data-panel=broker_net]').waitFor()
  issues.push(...await look(page, 'sideways', {sizes: sideways}))
  await page.getByRole('button', exact('分時')).click(); await page.waitForTimeout(700); issues.push(...await look(page, 'sideways-line', {sizes: sideways}))
  await page.getByRole('button', exact('分K')).click(); await page.waitForTimeout(900); issues.push(...await look(page, 'sideways-minute', {sizes: sideways}))
  await page.getByRole('button', exact('日K')).click(); await chart.waitFor()
  await page.setViewportSize({width: 402, height: 714}); await page.waitForTimeout(400)
  assert.equal(await nav('籌碼').getAttribute('aria-selected'), 'true')
  await nav('走勢').click(); await page.waitForTimeout(200)

  // A fund has no company, and no charts of what one is worth.
  await page.goto(base + '/?symbol=0050&mode=daily'); await chart.waitFor(); await page.waitForTimeout(600)
  await page.getByRole('button', exact('更多')).click(); await sheet.waitFor()
  assert.equal(await sheet.getByRole('button', exact('公司基本資料')).count(), 0)
  await sheet.getByRole('button', exact('完成')).click(); await nav('資料').click()
  assert.equal(await page.getByRole('tab', exact('估值圖表')).count(), 0)
  await nav('籌碼').click(); await page.waitForTimeout(500); issues.push(...await measure(page, 'fund'))

  // Opened from a list, the way back leads to the list; so does the button.
  await page.goto(base + '/'); await page.locator('.topbar').waitFor()
  for (const how of ['back', 'button']) {
    await page.goto(base + '/?view=daytrade'); await page.locator('.topbar').waitFor()
    await page.evaluate(() => { const rail = document.querySelector('aside.sidebar [aria-label*="展開"]'); rail?.click() }); await page.waitForTimeout(200)
    for (let i = 0; i < 5; i++) { const g = page.locator('aside.sidebar [aria-expanded="false"]').first(); if (!await g.count()) break; await g.click().catch(() => {}) }
    await page.locator('aside.sidebar').getByRole('button', exact('市場篩選')).first().click(); await page.keyboard.press('Escape'); await page.waitForTimeout(700)
    await page.locator('.stock-table tbody tr').first().locator('td').nth(1).click(); await page.locator('.stock-phone').waitFor()
    if (how === 'back') await page.goBack(); else await page.getByRole('button', exact('返回')).click()
    await page.locator('.stock-phone').waitFor({state: 'detached'}); await page.waitForTimeout(300)
    assert.ok(!/symbol=/.test(page.url()), how + ' ' + page.url())
    assert.equal(await page.locator('.topbar').isVisible(), true)
  }
  await browser.close()
  assert.deepEqual(errors, [])
  console.log(issues.length ? [...new Set(issues)].join('\n') : 'no layout issues')
  console.log(engine + ': ok')
})().catch(e => { console.error(String(e.stack || e).slice(0, 1500)); process.exit(1) })
