// 回放測試 of a notification rule (user, 2026-12-23) against TestSitePreview,
// on made-up answers of the server: a stock found by name, the days it would
// have told, a day played to where it tells, each condition as it stood, the
// message it would send, and a changed rule asking for another run. The
// server's own judging is TestNotifyReplay's.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/rule-replay.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const clock = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')
const dates = Array.from({length: 60}, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10))
const daily = dates.map((date, i) => { const close = 100 + 12 * Math.sin(i / 7), open = close - 1.5 * Math.cos(i); return {date, open, close, high: Math.max(open, close) + 1.4, low: Math.min(open, close) - 1.2, change: i ? close - 100 - 12 * Math.sin((i - 1) / 7) : 0, volume: 3e6} })
const minutes = Array.from({length: 265}, (_, i) => { const close = 98 + i * 0.02 + Math.sin(i / 9); return {time: clock(540 + i), open: close - 0.1, high: close + 0.2, low: close - 0.2, close, volume: 5000} })
// 站上月線: over the average of 100 from 10:35 on.
const scansOf = body => {
  const list = []
  for (let m = 540; m <= 810; m += body.interval_minutes) {
    const seen = minutes.slice(0, m - 540), last = seen.at(-1)
    if (!last) { list.push({time: clock(m), open: null, high: null, low: null, close: null, volume: null, change_rate: null, status: 'unknown', conditions: {op: '', result: null, reason: '還沒有成交'}}); continue }
    const up = m >= 635, busy = m >= 600
    list.push({time: clock(m), open: seen[0].open, high: Math.max(...seen.map(x => x.high)), low: Math.min(...seen.map(x => x.low)), close: last.close, volume: seen.length * 5000, change_rate: last.close / 99 - 1, status: up && busy ? 'matched' : 'unmatched',
      conditions: {op: 'and', result: up && busy, children: [{op: 'cross_up', result: up, left: last.close, right: 100}, {op: 'gte', result: busy, left: busy ? 1.24 : 0.62, right: 1}, {op: 'gte', result: true, left: 4200, right: 1000}]}})
  }
  return list
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = [], asked = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (name, part) => { if (out) { fs.mkdirSync(out, {recursive: true}); await (part || page).screenshot({path: path.join(out, name + '.png')}) } }
  await page.route('**/api/v1/instruments?*', route => route.fulfill({json: {items: [{symbol: '2330', name: '台積電'}, {symbol: '2331', name: '精英'}], total: 2}}))
  await page.route('**/api/v1/notify/rules/replay', route => {
    const body = route.request().postDataJSON(); asked.push(body)
    const days = dates.slice(-body.days).map((date, i) => ({date, source: i === 1 ? 'none' : 'sampled', scans: 20, matched: 0, fired: i % 7 === 5 ? scansOf(body).find(s => s.status === 'matched') : null}))
    return route.fulfill({json: {symbol: '2330', name: '台積電', market: 'twse', in_scope: body.days !== 5, days, daily, scans_a_day: 55}})
  })
  await page.route('**/api/v1/notify/rules/replay/day', route => { const body = route.request().postDataJSON(); return route.fulfill({json: {symbol: '2330', name: '台積電', in_scope: true, date: body.date, source: 'sampled', scans: scansOf(body), minutes, reference: 99}}) })
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('button', {name: /^範本規則/}).click()
    await page.locator('[data-template="ma20_up"]').getByRole('button', exact('先調整')).click()
    const replay = page.getByRole('region', {name: '回放測試'})
    await replay.scrollIntoViewIfNeeded()

    // Without a stock it says so; a name finds one.
    await replay.getByRole('button', exact('開始測試')).click()
    await replay.getByRole('alert').getByText('請先填一檔股票的代號或名稱').waitFor()
    await replay.getByLabel('回放的股票').fill('台積')
    await replay.getByRole('button', exact('2330 台積電')).click()
    assert.equal(await replay.getByLabel('回放的股票').inputValue(), '2330 台積電')
    await replay.getByRole('button', exact('開始測試')).click()
    await replay.getByText('最近 19 個交易日，有 3 天會發通知。').waitFor()
    // The rule as it stands in the editor, not saved.
    assert.deepEqual([asked[0].symbol, asked[0].days, asked[0].interval_minutes, asked[0].start_time, asked[0].definition.condition.children.length], ['2330', 20, 5, '09:00', 3])
    assert.equal((await page.evaluate(async () => (await (await fetch('/api/v1/notify/rules')).json()).items.length)), 0)
    const days = replay.getByRole('group', {name: '選擇回放的日期'}).getByRole('button')
    assert.equal(await days.count(), 20)
    assert.equal(await days.filter({hasText: '10:35 通知'}).count(), 3)
    assert.equal(await days.filter({hasText: '沒有分鐘資料'}).isDisabled(), true)

    // It opens at the last day that told, where it told, with what it would send.
    const day = replay.locator('.replay-day')
    await day.getByText('全部符合，這時發出通知').waitFor()
    assert.match(await day.locator('.replay-now').innerText(), /10:35/)
    assert.match(await day.getByLabel('這時收到的通知').innerText(), /^站上月線\n10:35 新符合 1 檔：2330 台積電/)
    assert.deepEqual(await day.locator('.replay-checks li').evaluateAll(l => l.map(x => x.dataset.result)), ['true', 'true', 'true'])
    assert.match(await day.locator('.replay-checks li').first().innerText(), /收盤價 向上交叉 簡單移動平均線 SMA\(20\)[\s\S]*收盤價 [\d.]+，簡單移動平均線 SMA\(20\) 100/)
    await shot('fired', replay)

    // One scan back it does not hold yet, one on it has been told already.
    await day.getByRole('button', exact('上一次掃描')).click()
    await day.getByText('還不符合，不通知').waitFor()
    assert.deepEqual(await day.locator('.replay-checks li').evaluateAll(l => l.map(x => x.dataset.result)), ['false', 'true', 'true'])
    await day.getByRole('button', exact('跳到通知的時刻')).click()
    await day.getByRole('button', exact('下一次掃描')).click()
    await day.getByText('同一天已通知過，不再通知').waitFor()
    await day.getByRole('button', exact('回到開盤')).click()
    await day.getByText('還沒有成交').first().waitFor()

    // It plays, and stops where it tells.
    await day.getByLabel('播放速度').selectOption({label: '快'})
    await day.getByRole('button', exact('播放')).click()
    await day.getByRole('button', exact('暫停')).waitFor()
    await day.getByText('全部符合，這時發出通知').waitFor()
    await day.getByRole('button', exact('播放')).waitFor()
    assert.match(await day.locator('.replay-now').innerText(), /10:35/)

    // A day that did not tell starts at its open.
    await days.filter({hasText: '不通知'}).first().click()
    await page.waitForFunction(() => document.querySelector('.replay-days [aria-pressed="true"]')?.textContent.includes('不通知'))

    // A changed rule: the result is of the one before.
    await page.getByRole('region', {name: '通知規則設定'}).getByLabel('掃描頻率').selectOption('15')
    await replay.getByText('規則改過了，下面還是改之前的結果。').waitFor()
    await replay.getByLabel('回放天數').selectOption('5')
    await replay.getByRole('button', exact('用新設定重新測試')).click()
    await replay.getByText('這檔不在規則的市場範圍（或自選股）內').waitFor()
    assert.deepEqual([asked.at(-1).interval_minutes, asked.at(-1).days], [15, 5])

    // A rule that cannot be saved cannot be tested either.
    await page.getByRole('region', {name: '通知規則設定'}).getByLabel('規則名稱').fill('')
    await replay.getByText('先把規則修好才能測試：請填寫規則名稱').waitFor()
    assert.equal(await replay.getByRole('button', exact('重新測試')).isDisabled(), true)
    await page.getByRole('region', {name: '通知規則設定'}).getByLabel('規則名稱').fill('站上月線')

    await page.setViewportSize({width: 390, height: 844})
    // Nothing of the test runs off the side of a phone.
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.rule-replay *')].filter(e => !e.closest('.replay-days') && !e.closest('.echart') && !e.classList.contains('sr-only') && e.getBoundingClientRect().right > innerWidth + 1).map(e => e.className || e.tagName)), [])
    await replay.scrollIntoViewIfNeeded()
    await shot('phone', replay)
    assert.deepEqual(errors, [])
    console.log('rule-replay: ok')
  } catch (e) {
    await shot('failed')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
