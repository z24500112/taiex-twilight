// 資金流向 (user, 2026-12-24) on 34 industries against TestSitePreview: played
// by day and by month, stopped, stepped and sought; the bubbles, the blocks,
// the ranking and every frame at a glance; the stocks of one; on a phone and
// in both themes.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/industry-flow.cjs [screenshot dir] [days.json months.json]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const [, , out = '', realDays = '', realMonths = ''] = process.argv
const exact = name => ({name, exact: true})
const iso = (ago) => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei'}).format(new Date(Date.now() - ago * 864e5))
const names = Array.from({length: 34}, (_, i) => i === 0 ? '半導體業' : i === 1 ? '電子零組件業' : '示範產業' + i)
// Each industry's trading swings with its own beat; the first grows on the last day.
const swing = (n, i, size) => size * Math.sin(n / (3 + i % 7) + i)
const day = (n, i, scale = 1) => [Math.round(scale * (90000 / (i + 1)) * (1 + swing(n, i, .3)) * (n === 274 && i === 0 ? 1.8 : 1)), +swing(n, i + 3, 4).toFixed(3), Math.round(swing(n, i, 9000 / (i + 1))), Math.round(swing(n, i + 1, 4000 / (i + 1))), Math.round(swing(n, i + 2, 900 / (i + 1))), Math.round(swing(n, i + 5, 7000 / (i + 1))), 10, 8, 20]
const days = realDays ? JSON.parse(fs.readFileSync(realDays, 'utf8')) : {unit: 'day', industries: names, frames: Array.from({length: 275}, (_, n) => ({date: iso(275 - n), values: names.map((_, i) => day(n, i))}))}
const months = realMonths ? JSON.parse(fs.readFileSync(realMonths, 'utf8')) : {unit: 'month', industries: names, frames: Array.from({length: 65}, (_, n) => { const d = new Date(Date.UTC(2021, 7 + n, 1)); return {date: d.toISOString().slice(0, 7), days: 20, values: names.map((_, i) => day(n, i, 20))} })}
const first = days.industries[0]

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = [], stocks = [], exports = []
  let refused = false
  let live = null
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (name, fullPage = true) => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage}) } }
  await page.route('**/api/v1/industry-flow**', route => {
    const url = new URL(route.request().url()), q = url.searchParams
    if (url.pathname.endsWith('/export')) {
      exports.push(Object.fromEntries(q))
      return refused ? route.fulfill({status: 404, json: {error: '這個範圍裡沒有這一天的資金流向'}})
        : route.fulfill({contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', headers: {'Content-Disposition': "attachment; filename=\"industry-flow.xlsx\"; filename*=UTF-8''" + encodeURIComponent('暮盤_資金流向_單日.xlsx')}, body: 'PK'})
    }
    if (url.pathname.endsWith('/today')) return route.fulfill({json: {frame: live, today: iso(0)}})
    if (url.pathname.endsWith('/stocks')) {
      stocks.push(Object.fromEntries(q))
      return route.fulfill({json: {industry: q.get('industry'), live: false, watched: ['1101'], stocks: Array.from({length: 40}, (_, i) => ({symbol: String(1101 + i), name: '示範' + (i + 1), market: 'twse', amount: 9000 / (i + 1), base: 5000 / (i + 1), close: 100 + i, move: i % 3 - 1, foreign: 300 - i * 20, trust: null, dealer: 0, broker: -80 + i}))}})
    }
    return route.fulfill({json: q.get('unit') === 'month' ? months : days})
  })
  const enter = async () => {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const item = page.getByRole('button', exact('資金流向'))
    if (!await item.isVisible()) await page.getByRole('button', exact('盤中即時')).click()
    await item.click()
    await page.locator('.flow-dot').first().waitFor()
  }
  try {
    await enter()
    const panel = page.getByRole('region', exact('產業資金流向')), player = panel.getByRole('group', exact('播放')), seek = player.getByRole('slider', exact('時間軸'))
    const place = () => seek.evaluate(e => Number(e.value)), when = () => player.locator('.flow-time b').innerText()
    const pick = (group, name) => panel.getByRole('group', exact(group)).getByRole('button', exact(name)).click()
    const last = days.frames.at(-1).date

    // The newest day of sixty, five days together.
    assert.equal(await place(), 59)
    assert.ok((await when()).startsWith(last.replaceAll('-', '/')))
    assert.ok(await panel.locator('.flow-dot:visible').count() >= 30)
    const rank = panel.getByRole('complementary', exact('流入流出排行'))
    assert.equal(await rank.locator('li:visible').count(), 16)
    // The ranking runs from the most bought to the most sold, as the line above says.
    const read = async () => (await rank.locator('li:visible').evaluateAll(l => l.map(e => [e.getBoundingClientRect().top, e.querySelector('span').textContent, e.querySelector('b').textContent]).sort((a, b) => a[0] - b[0]))).map(x => [x[1], Number(x[2].replace('−', '-').replaceAll(',', ''))])
    let rows = await read()
    assert.deepEqual(rows.map(r => r[1]), [...rows].sort((a, b) => b[1] - a[1]).map(r => r[1]))
    assert.ok((await panel.locator('.flow-say').innerText()).includes(rows[0][0]))
    await shot('week')

    // A shorter range from the newest day, where the play head is past its end
    // (the page went blank, 2027-01-01), and back.
    for (const [range, at] of [['20 天', 19], ['1 年', 249], ['60 天', 59]]) {
      await pick('範圍', range)
      await page.waitForFunction(at => document.querySelector('.flow-time input')?.value === String(at), at)
      assert.deepEqual(errors, [])
    }

    // Stepping, seeking and the keys: a frame at a time, between them only while it plays.
    await player.getByRole('button', exact('上一格')).click()
    assert.equal(await place(), 58)
    await seek.focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await place(), 57)
    await page.evaluate(() => document.activeElement.blur())
    await page.keyboard.press('ArrowRight')
    assert.equal(await place(), 58)
    await page.keyboard.press('Space')
    await player.getByRole('button', {name: /暫停/}).waitFor()
    await page.waitForFunction(() => document.querySelector('.flow-time input').value === '59')
    await player.getByRole('button', {name: /播放/}).waitFor() // it stops at the end

    // From the end it starts over, and moves everything between frames.
    const spot = () => panel.locator(`.flow-dot[data-industry="${first}"]`).evaluate(e => e.getAttribute('cx') + ',' + e.getAttribute('cy'))
    await player.getByRole('button', {name: /播放/}).click()
    await page.waitForTimeout(1500)
    const a = [await place(), await spot()]
    await page.waitForTimeout(700)
    const b = [await place(), await spot()]
    assert.ok(a[0] > 1 && a[0] < 8 && b[0] > a[0], JSON.stringify([a, b]))
    assert.notEqual(a[1], b[1])
    await shot('playing', false)
    await player.getByRole('button', {name: /暫停/}).click()
    await page.waitForFunction(() => Number.isInteger(Number(document.querySelector('.flow-time input').value)))
    const paused = await place()
    await page.waitForTimeout(300)
    assert.equal(await place(), paused)
    rows = await read()
    assert.deepEqual(rows.map(r => r[1]), [...rows].sort((x, y) => y[1] - x[1]).map(r => r[1]), 'the ranking settles when it stops')
    // Four times as fast.
    await pick('速度', '很快')
    await player.getByRole('button', {name: /播放/}).click()
    await page.waitForTimeout(1000)
    assert.ok(await place() - paused > 5)
    await player.getByRole('button', {name: /暫停/}).click()
    await pick('速度', '一般')

    // Another measure, another range, one day at a time.
    await pick('看什麼', '外資')
    await page.waitForFunction(() => document.querySelector('.flow-say')?.textContent?.includes('億'))
    await pick('範圍', '20 天')
    assert.equal(await place(), 19)
    await pick('播放單位', '天（只看當天）')
    assert.equal(await place(), 19)
    await pick('看什麼', '成交占比')
    await rank.getByRole('button', exact('全部產業')).click()
    assert.ok(await rank.locator('li:visible').count() >= 30)
    await rank.getByRole('button', exact('只看前後 8 名')).click()

    // A bubble opens its stocks; a cell of the grid goes to its day.
    await panel.locator(`.flow-dot[data-industry="${first}"]`).click({force: true})
    const list = page.getByRole('region', exact(first + '的股票'))
    await list.getByRole('button', {name: /1101 示範1/}).waitFor()
    assert.deepEqual([stocks.at(-1).industry, stocks.at(-1).from, stocks.at(-1).to, stocks.at(-1).before], [first, last, last, '20'])
    assert.equal(await list.locator('tbody tr').count(), 15)
    await list.getByRole('button', exact('看全部 40 檔')).click()
    assert.equal(await list.locator('tbody tr').count(), 40)
    await shot('stocks')
    // 匯出 Excel asks for the frame shown, by what it is read by, with the open industry.
    const save = panel.getByRole('button', exact('匯出 Excel'))
    const [file] = await Promise.all([page.waitForEvent('download'), save.click()])
    assert.equal(file.suggestedFilename(), '暮盤_資金流向_單日.xlsx')
    assert.deepEqual(exports.at(-1), {unit: 'day', range: '20', measure: 'share', date: last, industry: first})
    refused = true
    await save.click()
    await panel.getByRole('alert').getByText('這個範圍裡沒有這一天的資金流向').waitFor()
    refused = false
    const grid = panel.locator('.flow-grid-cells canvas'), box = await grid.boundingBox()
    await grid.hover({position: {x: box.width * 5.5 / 20, y: 17 * 1.5}})
    assert.ok((await panel.locator('.flow-grid > p').innerText()).includes(days.industries[1]))
    await grid.click({position: {x: box.width * 5.5 / 20, y: 17 * 1.5}})
    assert.equal(await place(), 5)
    await page.getByRole('region', exact(days.industries[1] + '的股票')).getByRole('button', exact('關閉')).click()
    assert.equal(await page.locator('.flow-stocks').count(), 0)

    // The blocks: the market's area, each industry its part.
    await pick('畫面', '產業方塊圖')
    const tiles = panel.locator('.flow-tiles button:visible'), area = await tiles.evaluateAll(l => l.reduce((s, e) => s + (e.offsetWidth + 1) * (e.offsetHeight + 1), 0)), whole = await panel.locator('.flow-tiles').evaluate(e => e.clientWidth * e.clientHeight)
    assert.ok(Math.abs(area / whole - 1) < .06, area / whole)
    assert.deepEqual(await tiles.evaluateAll(l => l.filter(t => [...t.children].some(c => getComputedStyle(c).display !== 'none' && c.offsetWidth > t.clientWidth + 1)).map(t => t.title)), [])
    await shot('blocks')

    // Months.
    await pick('播放單位', '月')
    await page.waitForFunction(m => document.querySelector('.flow-time b')?.textContent === m, months.frames.at(-1).date.replace('-', '/'))
    await pick('畫面', '輪動圖')
    assert.equal(await place(), months.frames.length - 1 - 2)
    await shot('month')
    await pick('播放單位', '天（近 5 天合計）')

    // Today's live figures come in at the end, without the institutions'.
    live = {date: iso(0), live: true, time: new Date().toISOString(), values: Object.fromEntries(days.industries.map((n, i) => [n, [1000 / (i + 1), 1, null, null, null, null, 1, 0, 2]]))}
    await enter()
    await page.waitForFunction(() => document.querySelector('.flow-time b')?.textContent?.includes('盤中'))
    await pick('播放單位', '天（只看當天）')
    await pick('看什麼', '投信')
    await panel.getByText(/資料還沒有公布/).waitFor()
    live = null
    await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('twstock:flow-')).forEach(k => localStorage.removeItem(k)))

    for (const theme of ['dark', 'light']) {
      // A phone has its own frame (site-phone.cjs); this is the narrowest of the computer's.
      await page.setViewportSize({width: 700, height: 844})
      await enter()
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
      await page.waitForTimeout(600) // the theme's colours fade in
      // The player is under the picture it moves.
      const order = await page.evaluate(() => ['.flow-main', '.flow-player', '.flow-rank', '.flow-grid'].map(q => document.querySelector(q).getBoundingClientRect().top))
      assert.deepEqual(order, [...order].sort((a, b) => a - b))
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      assert.ok(wide <= 0, 'wider than the phone by ' + wide)
      await shot('phone-' + theme)
    }
    await page.setViewportSize({width: 1440, height: 1000})
    await enter()
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.waitForTimeout(600)
    await shot('light')
    assert.deepEqual(errors, [])
    console.log('industry-flow: ok')
  } catch (e) {
    await shot('failed')
    console.error(e, errors)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
