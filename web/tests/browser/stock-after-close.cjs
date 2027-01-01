// A stock page after the close, until the day's official prices are in, against
// TestSitePreview: node tests/browser/stock-after-close.cjs [screenshot dir]
// Every view reads today from the live feed and takes the official day over by
// itself; a stock without a trade today, and the session itself, stay as they were.
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const day = at => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei'}).format(at)
const today = day(new Date())
const shown = date => date.replaceAll('-', '/')

// The market as the page is told of it: state.session, whether the official day
// is in, and whether the stock traded today.
async function open(browser, state, size = {width: 1440, height: 900}) {
  const context = await browser.newContext({viewport: size, hasTouch: size.width < 700})
  const page = await context.newPage()
  const seen = {errors: [], candles: new Set(), daily: new Set(), before: ''}
  page.on('pageerror', e => seen.errors.push(e.message))
  await page.goto(base + '/__qa/enter')
  await page.locator('.topbar').waitFor()
  const history = await (await context.request.get(`${base}/api/v1/prices/2330?history=all&end=${today}`)).json()
  const official = history.items.filter(row => row.date < today)
  seen.before = official.at(-1).date
  const close = Number(official.at(-1).close) + 5
  const row = {...official.at(-1), date: today, close, change: 5}
  await page.route('**/api/v1/market-session', route => route.fulfill({json: {...state.session, date: today}}))
  await page.route('**/api/v1/overview?*', async route => {
    const response = await route.fetch(), body = await response.json()
    body.stats.last_date = state.official ? today : seen.before
    await route.fulfill({response, json: body})
  })
  await page.route('**/api/v1/prices/2330?*', async route => {
    seen.daily.add(new URL(route.request().url()).searchParams.get('end'))
    await route.fulfill({json: {...history, items: state.official ? [...official, row] : official}})
  })
  await page.route('**/api/v1/realtime/quotes?symbols=2330', route => route.fulfill({json: {items: state.traded === false ? [] : [{
    symbol: '2330', trading_date: today, source_time: today + 'T13:30:00+08:00', fetched_at: today + 'T13:30:01+08:00', market: 'twse',
    open: close - 3, high: close + 1, low: close - 4, close, change: 5, change_rate: 0.5, total_volume: 21000000, total_amount: 1e9}]}}))
  await page.route('**/api/v1/realtime/candles/2330?*', route => {
    seen.candles.add(new URL(route.request().url()).searchParams.get('date'))
    return route.continue()
  })
  return {context, page, seen, close}
}

const picked = page => page.getByLabel('研究分析日期')
const status = page => page.locator('.workbench .analysis-date-status')

async function shot(page, name) {
  if (!out) return
  fs.mkdirSync(out, {recursive: true})
  await page.screenshot({path: path.join(out, name + '.png')})
}

async function afterClose(browser) {
  const state = {session: {open: false, closed: true}}
  const {context, page, seen, close} = await open(browser, state)
  try {
    await page.goto(base + '/?symbol=2330')
    await page.locator('.workbench .quote-date').waitFor()
    // It opens on daily candles, as after every close, now with today's.
    assert.equal(await page.locator('.chart-mode .selected').innerText(), '日 K')
    await page.waitForFunction(date => document.querySelector('[aria-label="研究分析日期"]')?.value === date, today)
    await page.locator('.source-note', {hasText: '當日日 K 為即時快照暫存'}).waitFor()
    assert.equal(await page.locator('.quote-date').innerText(), `行情日期 ${shown(today)} · 即時`)
    assert.match(await page.locator('.workbench-quote').innerText(), new RegExp('^' + close.toFixed(2)))
    assert.match(await status(page).innerText(), new RegExp(`${shown(today)} 的即時資料.*${shown(seen.before)}`))
    // The Excel rules stay on the last day they judged.
    await page.waitForFunction(date => document.querySelector('.strategy-date input')?.value === date, seen.before)
    await shot(page, 'after-close-daily')
    // The day's figures stay inside their card.
    assert.ok(await page.locator('.source-note', {hasText: '當日日 K 為即時快照暫存'}).evaluate(() => [...document.querySelectorAll('.workbench-center strong')].every(el => { const card = el.closest('section,article,div[class]'); return !card || el.getBoundingClientRect().right <= document.querySelector('.workbench-center').getBoundingClientRect().right })))

    await page.getByRole('button', exact('進階分析')).click()
    await page.locator('#pine-data-window').waitFor({state: 'attached'})
    await page.waitForFunction(() => document.querySelectorAll('.pine-workspace canvas, .vela-chart canvas, canvas').length > 0)
    await page.waitForTimeout(2500)
    await shot(page, 'after-close-advanced')
    await page.keyboard.press('Escape')
    await page.locator('#pine-data-window').waitFor({state: 'detached'})

    await page.getByRole('button', exact('分時／分鐘 K')).click()
    await page.locator('.quote-strip').waitFor()
    assert.deepEqual([...seen.candles].filter(date => date !== today), [])
    assert.ok(seen.candles.has(today))
    await shot(page, 'after-close-minutes')
    await page.getByRole('button', exact('日 K')).click()

    // The official day comes in: the page takes it over without a reload.
    await page.evaluate(() => { window.__kept = true })
    state.official = true
    await page.locator('.source-note', {hasText: '正式盤後日行情'}).waitFor({timeout: 45000})
    await page.waitForFunction(date => document.querySelector('.workbench .analysis-date-status')?.textContent.includes('市場最新行情已匯入至 ' + date), shown(today), {timeout: 45000})
    assert.equal(await page.locator('.quote-date').innerText(), '行情日期 ' + shown(today))
    assert.equal(await picked(page).inputValue(), today)
    await page.waitForFunction(date => document.querySelector('.strategy-date input')?.value === date, today)
    assert.equal(await page.evaluate(() => window.__kept), true)
    await shot(page, 'official-daily')
    assert.deepEqual(seen.errors, [])
  } finally { await context.close() }
}

async function unchanged(browser, state, name) {
  const {context, page, seen} = await open(browser, state)
  try {
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.source-note', {hasText: '正式盤後日行情'}).waitFor()
    await page.waitForTimeout(1500)
    assert.equal(await picked(page).inputValue(), seen.before, name)
    assert.equal(await page.locator('.quote-date').innerText(), '行情日期 ' + shown(seen.before), name)
    assert.deepEqual(seen.errors, [], name)
  } finally { await context.close() }
}

async function widths(browser, width) {
  const {context, page, seen} = await open(browser, {session: {open: false, closed: true}}, {width, height: 844})
  try {
    await page.goto(base + '/?symbol=2330')
    await page.waitForFunction(date => document.querySelector('.workbench .analysis-date-status')?.textContent.includes(date), shown(today))
    const box = await status(page).evaluate(el => ({right: el.getBoundingClientRect().right, inner: el.scrollWidth - el.clientWidth, page: document.documentElement.scrollWidth - innerWidth}))
    assert.ok(box.right <= width + 1 && box.inner <= 1 && box.page <= 1, width + ' ' + JSON.stringify(box))
    await shot(page, 'after-close-' + width)
    assert.deepEqual(seen.errors, [])
  } finally { await context.close() }
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  try {
    await Promise.all([
      afterClose(browser),
      unchanged(browser, {session: {open: false, closed: true}, traded: false}, 'no trade today'),
      unchanged(browser, {session: {open: true, closed: false}}, 'in the session'),
      unchanged(browser, {session: {open: false, closed: false}}, 'before the session'),
    ])
    await Promise.all([700, 768, 1024, 1440, 1920].map(width => widths(browser, width)))
    console.log('PASS')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
