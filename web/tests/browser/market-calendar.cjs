// 股市行事曆 (user, 2026-12-31) against TestSitePreview, whose calendar has the
// exchange's real schedules: a month with its closures and what else falls on
// its days, the picked day, the year, 盤後總覽's line, what is remembered, a
// typhoon announced while the page is open, a phone, and the notices' card.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/market-calendar.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const [, , out = ''] = process.argv
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  // Today is a day of 2026-12-31's week whatever the clock says.
  let change = d => d
  await page.route('**/api/v1/market-calendar**', async route => {
    const res = await route.fetch(), data = await res.json()
    await route.fulfill({response: res, json: change(data)})
  })
  const panel = page.getByRole('region', exact('股市行事曆'))
  const title = () => panel.locator('.calendar-tools h2').innerText()
  const goTo = async month => { // by the arrows, as a member does
    for (let i = 0; i < 90 && await title() !== month; i++) {
      const [y, m] = (await title()).match(/\d+/g).map(Number), [wy, wm] = month.match(/\d+/g).map(Number)
      await panel.getByRole('button', exact(wy * 12 + wm < y * 12 + m ? '上個月' : '下個月')).click()
    }
    assert.equal(await title(), month)
    await page.waitForFunction(() => document.querySelector('.calendar-body')?.getAttribute('aria-busy') === 'false')
  }
  const cell = date => panel.locator('.calendar-month').getByRole('button', {name: new RegExp('^' + date.replace(/[/（）]/g, '\\$&'))})
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // 盤後總覽 says how today is, and opens the calendar.
    const line = page.getByRole('button', exact('開啟股市行事曆'))
    await line.waitFor()
    assert.match(await line.innerText(), /^今天/)
    assert.match(await line.innerText(), /休市/)
    await shot('1-overview')
    await line.click()
    await panel.waitFor()
    assert.equal(await page.locator('.page-heading h1').innerText(), '股市行事曆')

    // January 2027: New Year's Day, and the watched stocks' own days.
    await goTo('2027 年 1 月')
    assert.equal(await panel.locator('.calendar-month .calendar-day').count(), 42)
    assert.match(await cell('1/1（五）').innerText(), /休市\s*元旦/)
    assert.ok((await cell('1/1（五）').getAttribute('class')).includes('k-holiday'))
    assert.ok((await cell('1/2（六）').getAttribute('class')).includes('weekend'))
    assert.match(await cell('1/11（一）').getAttribute('aria-label'), /正常交易，12 月營收公布截止/)
    assert.match(await cell('1/20（三）').getAttribute('aria-label'), /期貨結算日/)
    assert.match(await cell('1/14（四）').getAttribute('aria-label'), /法說會/)
    await cell('1/11（一）').click()
    const detail = panel.locator('.calendar-detail')
    assert.match(await detail.innerText(), /2027 年 1\/11（一）[\s\S]*正常交易[\s\S]*原訂 1\/10（日），遇休市或假日順延/)
    await shot('2-january')

    // February: settlement alone, then 春節.
    await goTo('2027 年 2 月')
    assert.ok((await cell('2/2（二）').getAttribute('class')).includes('k-settlement'))
    assert.ok((await cell('2/9（二）').getAttribute('class')).includes('k-new_year'))
    await cell('2/9（二）').click()
    assert.match(await detail.innerText(), /休市：除夕及春節（補假）[\s\S]*適逢例假日/)
    assert.equal(await detail.getByRole('link').getAttribute('href'), 'https://www.twse.com.tw/zh/trading/holiday.html')
    await shot('3-february')

    // What is hidden stays hidden after a reload.
    await goTo('2027 年 1 月')
    const box = name => panel.getByRole('group', exact('顯示哪些日子')).getByRole('checkbox', exact(name))
    await box('期貨結算日').uncheck(); await box('營收與財報期限').uncheck()
    assert.doesNotMatch(await cell('1/20（三）').getAttribute('aria-label'), /結算/)
    await page.goto(base + '/?view=calendar')
    await panel.waitFor()
    assert.equal(await box('期貨結算日').isChecked(), false)
    assert.equal(await box('自選股除權息').isChecked(), true)
    await box('期貨結算日').check(); await box('營收與財報期限').check()

    // The year: 2026 with its two typhoons.
    await panel.getByRole('button', exact('全年')).click()
    while (await title() !== '2026 年') await panel.getByRole('button', exact(Number((await title()).slice(0, 4)) > 2026 ? '前一年' : '後一年')).click()
    await panel.getByRole('heading', exact('2026 年休市一覽')).waitFor()
    assert.equal(await panel.locator('.calendar-mini').count(), 12)
    const rows = await panel.locator('.calendar-closures tbody tr').allInnerTexts()
    assert.ok(rows.some(r => /^7\/10（五）\s+巴威颱風\s+1\s+7\/13（一）$/.test(r.trim())), rows.join('\n'))
    assert.ok(rows.some(r => /^10\/23（五）～10\/26（一）\s+薔琵颱風、光復節\s+2\s+10\/27（二）$/.test(r.trim())), rows.join('\n'))
    assert.match(await panel.locator('.calendar-closures .small-note').innerText(), /^平日休市 20 天，交易日 241 天。$/)
    await shot('4-year')
    // A closure opens its month: what was due that day was put off.
    await panel.getByRole('button', {name: /^10\/23（五）/}).click()
    assert.equal(await title(), '2026 年 10 月')
    await detail.getByText('薔琵颱風').waitFor()
    assert.match(await detail.innerText(), /10\/22 20:10 公告/)
    assert.match(await detail.getByRole('link').getAttribute('href'), /^https:\/\/www\.twse\.com\.tw\/zh\/about\/news/)
    await cell('10/27（二）').click()
    assert.match(await detail.innerText(), /除息[\s\S]*現金股利 2\.5 元[\s\S]*原訂 10\/23（五）/)
    await shot('5-typhoon')

    // The years the exchange has not published are not guessed at.
    await panel.getByRole('button', exact('全年')).click()
    while (await title() !== '2028 年') await panel.getByRole('button', exact('後一年')).click()
    await panel.getByText('證交所還沒公布 2028 年的休市日').waitFor()
    assert.equal(await panel.getByRole('button', exact('後一年')).isDisabled(), true)
    assert.equal(await panel.locator('.calendar-closures').count(), 0)

    // A typhoon ahead: expected first, then announced.
    const typhoon = expected => d => {
      const day = {date: '2027-07-15', open: expected, kind: 'disaster', name: expected ? '天然災害' : '示範颱風', note: expected ? '臺北市已宣布停止上班，依規定當天休市，等證交所公告' : '臺北市停止上班，證交所公告全日休市', url: 'https://www.dgpa.gov.tw/typh/daily/nds.html', ...(expected ? {expected: true} : {announced_at: '2027-07-14T20:10:00+08:00'})}
      const next = {from: '2027-07-15', to: '2027-07-15', reopens: '2027-07-16', names: [day.name], disaster: true, ...(expected ? {expected: true} : {}), text: expected ? '7/15（四）預計因天然災害休市，等證交所公告' : '7/15（四）示範颱風休市，7/16（五）開盤'}
      return {...d, today: '2027-07-14', summary: {date: '2027-07-14', today: {date: '2027-07-14', open: true}, text: '今天正常交易', next}, ...(d.days ? {days: d.days.map(x => x.date === day.date ? day : x)} : {})}
    }
    change = typhoon(true)
    await page.goto(base + '/?view=calendar')
    await panel.getByText('7/15（四）預計因天然災害休市，等證交所公告').waitFor()
    assert.ok((await panel.locator('.calendar-now').getAttribute('class')).includes('disaster'))
    await panel.getByRole('button', exact('今天')).click()
    assert.equal(await title(), '2027 年 7 月')
    await cell('7/15（四）').click()
    assert.match(await cell('7/15（四）').innerText(), /預計\s*天然災害/)
    assert.match(await detail.innerText(), /預計休市，等證交所公告/)
    await shot('6-expected')
    change = typhoon(false)
    await page.goto(base + '/')
    await page.locator('.closure-line.disaster').waitFor()
    assert.match(await page.locator('.closure-line').innerText(), /今天正常交易\s*7\/15（四）示範颱風休市，7\/16（五）開盤/)
    await shot('7-overview-typhoon')

    // A phone: small cells and the month's days listed under them.
    change = d => d
    await page.setViewportSize({width: 390, height: 844})
    await page.goto(base + '/?view=calendar')
    await panel.waitFor()
    await goTo('2027 年 2 月')
    const agenda = panel.locator('.calendar-agenda')
    assert.match(await agenda.innerText(), /2\/2（二）\s*不交易，只辦交割\n/)
    assert.match(await agenda.innerText(), /2\/17（三）\s*期貨結算日/)
    await agenda.getByRole('button', {name: /2\/17（三）/}).click()
    assert.match(await detail.innerText(), /臺指期與股票期貨 2 月契約最後交易日/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await shot('8-phone')

    // 通知設定 has it on, and it can be turned off.
    await page.setViewportSize({width: 1440, height: 1000})
    await page.goto(base + '/')
    await page.locator('aside.sidebar').getByRole('button', {name: /^通知設定/}).first().click()
    await page.getByRole('tab', {name: /任務通知/}).click()
    const card = page.getByRole('article', exact('股市休市'))
    await card.scrollIntoViewIfNeeded()
    const on = card.getByRole('checkbox', exact('休市前通知我'))
    assert.equal(await on.isChecked(), true)
    await on.uncheck(); await card.getByText('已儲存。').waitFor()
    await on.check(); await card.getByText('已儲存。').waitFor()
    await card.screenshot(out ? {path: path.join(out, '9-notice.png')} : {})
    assert.deepEqual(errors, [])
    console.log('market calendar: ok')
  } catch (e) {
    await shot('failed')
    throw e
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
