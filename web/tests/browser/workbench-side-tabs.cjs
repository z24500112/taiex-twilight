// The stock page's side tabs (策略／籌碼分布／融資) and the holder table's
// share count switch (籌碼K線／本站) against TestSitePreview:
// node tests/browser/workbench-side-tabs.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const lots = v => v == null ? '—' : Math.round(v).toLocaleString('zh-TW')
const signed = v => {
  if (v == null) return '—'
  const n = Math.round(v)
  return (n > 0 ? '+' : n < 0 ? '-' : '') + Math.abs(n).toLocaleString('zh-TW')
}

async function shot(page, name) {
  if (!out) return
  fs.mkdirSync(out, {recursive: true})
  await page.locator('.workbench-side').screenshot({path: path.join(out, name + '.png')})
}

async function verify(browser, mobile) {
  const context = await browser.newContext({viewport: mobile ? {width: 390, height: 844} : {width: 1440, height: 900}, hasTouch: mobile})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const api = base + '/api/v1'
    const {csrf} = await (await context.request.get(api + '/auth/me')).json()
    let draft = ''
    if (!mobile) {
      const {defaults} = await (await context.request.get(api + '/rule-fields')).json()
      const saved = await context.request.post(api + '/strategies', {headers: {'X-CSRF-Token': csrf}, data: {definition: {...defaults, type: 'short'}, name: '側欄分頁驗收'}})
      assert.equal(saved.status(), 200, await saved.text())
      draft = String((await saved.json()).id)
    }
    await page.evaluate(() => { localStorage.removeItem('twstock:workbench-side-tab'); localStorage.removeItem('twstock:workbench-holder-basis') })
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.workbench').waitFor()
    if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
    const tabs = page.getByRole('tablist', {name: '右側資訊'})
    assert.deepEqual(await tabs.getByRole('tab').allInnerTexts(), ['策略', '籌碼分布', '融資'])
    assert.equal(await tabs.getByRole('tab', exact('策略')).getAttribute('aria-selected'), 'true')
    const judged = page.getByLabel('判定日期')
    await judged.waitFor()
    await page.waitForFunction(() => document.querySelector('.strategy-date input')?.value)
    if (draft) await page.getByLabel('研究策略').selectOption(draft)

    // 籌碼分布 follows the K-line's date and agrees with the API.
    const check = async () => {
      const day = await page.evaluate(() => document.querySelector('.strategy-date input').value)
      await page.waitForFunction(d => document.querySelector('.side-chips-head strong')?.textContent === d.replaceAll('-', '/'), day)
      const item = (await (await context.request.get(`${api}/indicators/2330/ownership?start=${day}&end=${day}`)).json()).items[0]
      const rows = await page.locator('.holder-table tbody tr').evaluateAll(trs => trs.map(tr => [...tr.children].map(c => c.textContent)))
      assert.deepEqual(rows.map(r => r[0].replace('估', '')), ['董監', '外資', '投信', '自營商', '融資', '融券', '其他'])
      for (const [i, c] of item.categories.entries()) {
        assert.equal(rows[i][2], lots(c.balance_lots), c.id + ' balance on ' + day)
        assert.equal(rows[i][1], signed(c.change_lots), c.id + ' change on ' + day)
      }
      // The fixture's funds report is of the last quarter's end.
      const now = new Date(), quarterEnd = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 0)).toISOString().slice(0, 10)
      assert.ok(item.categories.find(c => c.id === 'trust').balance_lots != null, 'trust estimate on ' + day)
      assert.equal(item.trust_base_quarter, day >= quarterEnd ? quarterEnd : '', 'the funds\' report applies from its quarter\'s end')
      assert.equal(await page.locator('.side-chips-notes').textContent().then(t => t.includes('季報基金持股為基準')), day >= quarterEnd)
      return day
    }
    await tabs.getByRole('tab', exact('籌碼分布')).click()
    assert.equal(await page.getByRole('tabpanel', {name: '籌碼分布'}).isVisible(), true)
    assert.equal(await judged.isVisible(), false)
    const first = await check()
    await shot(page, (mobile ? 'mobile' : 'desktop') + '-holders')
    // 籌碼K線／本站: the same day against the app's share count, then back.
    const bases = page.getByRole('tablist', {name: '籌碼分布算法'})
    assert.deepEqual(await bases.getByRole('tab').allInnerTexts(), ['籌碼K線', '本站'])
    assert.equal(await bases.getByRole('tab', exact('本站')).getAttribute('aria-selected'), 'true')
    const shown = (await (await context.request.get(`${api}/indicators/2330/ownership?start=${first}&end=${first}`)).json()).items[0]
    assert.equal(await page.locator('.side-chips-head span').textContent(), '總張數 ' + lots(shown.issued / 1000))
    await bases.getByRole('tab', exact('籌碼K線')).click()
    assert.equal(await bases.getByRole('tab', exact('籌碼K線')).getAttribute('aria-selected'), 'true')
    assert.notEqual(shown.app.issued, shown.issued, 'the fixture tells the two share counts apart')
    assert.equal(shown.app.issued % 100000, 0, 'the app rounds to 100 lots')
    assert.ok(shown.app.shares_date < shown.shares_date, 'the app takes the week before')
    assert.equal(await page.locator('.side-chips-head span').textContent(), '總張數 ' + lots(shown.app.issued / 1000))
    const appRows = await page.locator('.holder-table tbody tr').evaluateAll(trs => trs.map(tr => [...tr.children].map(c => c.textContent)))
    for (const [i, c] of shown.app.categories.entries()) {
      assert.equal(appRows[i][2], lots(c.balance_lots), 'app ' + c.id + ' balance')
      assert.equal(appRows[i][3], c.ratio == null ? '—' : (c.ratio * 100).toFixed(2) + '%', 'app ' + c.id + ' ratio')
    }
    assert.ok(await page.locator('.side-chips-notes').textContent().then(t => t.includes('最新一週的前一週')))
    await shot(page, (mobile ? 'mobile' : 'desktop') + '-holders-app')
    await bases.getByRole('tab', exact('籌碼K線')).focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await bases.getByRole('tab', exact('本站')).getAttribute('aria-selected'), 'true')
    assert.equal(await page.locator('.side-chips-head span').textContent(), '總張數 ' + lots(shown.issued / 1000))
    // Another candle: the table moves to its date.
    const plot = page.getByTestId('candle-plot')
    if (mobile) {
      await page.getByRole('button', exact('策略／籌碼')).click()
      await plot.scrollIntoViewIfNeeded()
    }
    const box = await plot.boundingBox()
    await plot.click({position: {x: box.width * 0.35, y: box.height * 0.5}})
    if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
    await page.waitForFunction(d => document.querySelector('.strategy-date input')?.value !== d, first)
    const second = await check()
    assert.notEqual(second, first)

    // 融資: the day's detail and the formula.
    await tabs.getByRole('tab', exact('融資')).click()
    await page.locator('.margin-table').waitFor()
    const item = (await (await context.request.get(`${api}/indicators/2330/ownership?start=${second}&end=${second}`)).json()).items[0]
    const flow = item.margin_buy - item.margin_cash_repayment - item.margin_sell
    assert.equal(flow, item.margin - item.margin_yesterday)
    assert.equal(await page.locator('.margin-formula strong').textContent(), `${lots(item.margin_buy)} − ${lots(item.margin_cash_repayment)} − ${lots(item.margin_sell)} ＝ ${signed(flow)}`)
    const margin = await page.locator('.margin-table tr').evaluateAll(trs => trs.map(tr => [tr.children[0].textContent, tr.children[1].textContent]))
    assert.equal(margin[0][0], '融資餘額')
    assert.match(margin[0][1], new RegExp('^' + lots(item.margin) + ' 張占股本 ' + (item.margin * 1000 / item.issued * 100).toFixed(2) + '% · 使用率 ' + (item.margin / item.margin_limit * 100).toFixed(2) + '%$'))
    assert.equal(margin[1][1], signed(flow) + ' 張')
    assert.equal(await page.locator('.side-chips .notice').count(), 0)
    await shot(page, (mobile ? 'mobile' : 'desktop') + '-margin')

    // Arrow keys move between the tabs; 策略 keeps its draft.
    await tabs.getByRole('tab', exact('融資')).focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await tabs.getByRole('tab', exact('策略')).getAttribute('aria-selected'), 'true')
    if (draft) assert.equal(await page.getByLabel('研究策略').inputValue(), draft)
    await page.keyboard.press('ArrowLeft')
    assert.equal(await tabs.getByRole('tab', exact('融資')).getAttribute('aria-selected'), 'true')

    // The tab chosen last opens after a reload.
    await page.reload()
    await page.locator('.workbench').waitFor()
    if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
    assert.equal(await tabs.getByRole('tab', exact('融資')).getAttribute('aria-selected'), 'true')
    await page.locator('.margin-table').waitFor()
    const fits = await page.evaluate(() => { const s = document.querySelector('.workbench-side'); return s.scrollWidth <= s.clientWidth + 1 })
    assert.ok(fits, 'the side column does not scroll sideways')
    assert.deepEqual(errors, [])
    return {first, second}
  } finally {
    await context.close()
  }
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  try {
    const report = {desktop: await verify(browser, false), mobile: await verify(browser, true)}
    console.log(JSON.stringify(report))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
