// The stock page's side tabs (策略／籌碼分布／融資) and the holder table's
// share count switch (籌碼K線／本站) against TestSitePreview:
// node tests/browser/workbench-side-tabs.cjs [screenshot dir]
// It also checks the daily K-line's 資券占股本比例 panel, the swing highs'
// labels and the administrators' own 融資比例設定 page.
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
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
  const context = await browser.newContext({viewport: mobile ? {width: 700, height: 844} : {width: 1440, height: 900}, hasTouch: mobile})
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
    await page.evaluate(() => { for (const k of ['twstock:workbench-side-tab', 'twstock:workbench-holder-basis', 'twstock:sop-direction-tab']) localStorage.removeItem(k) })
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.workbench').waitFor()
    if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
    const tabs = page.getByRole('tablist', {name: '右側資訊'})
    assert.deepEqual(await tabs.getByRole('tab').allInnerTexts(), ['策略', '籌碼', '籌碼分布', '融資', '估值'])
    assert.equal(await tabs.getByRole('tab', exact('策略')).getAttribute('aria-selected'), 'true')
    const judged = page.getByLabel('判定日期')
    await judged.waitFor()
    await page.waitForFunction(() => document.querySelector('.strategy-date input')?.value)
    if (draft) await page.getByLabel('研究策略').selectOption(draft)

    // 短線方向／%短線方向 under the Excel rules' verdict: the market list's two
    // columns for the K-line's day. The preview has no broker branch detail,
    // so 短線方向 (interval lots) has no verdict while %短線方向 has one.
    const directions = page.getByRole('tablist', {name: '短線方向算法'})
    assert.deepEqual(await directions.getByRole('tab').allInnerTexts(), ['短線方向', '%短線方向'])
    assert.equal(await directions.getByRole('tab', exact('短線方向')).getAttribute('aria-selected'), 'true')
    const sopDay = await page.evaluate(() => document.querySelector('.strategy-date input').value)
    const signal = (await (await context.request.get(`${api}/signals/2330?date=${sopDay}&exact=true`)).json()).items[0]
    const listed = (await (await context.request.get(`${api}/instruments?date=${sopDay}&q=2330`)).json()).items.find(i => i.symbol === '2330')
    assert.ok(signal, 'the preview analyses 2330 on ' + sopDay)
    assert.deepEqual(signal.percent_direction, listed.percent_direction)
    assert.equal(listed.direction, signal.direction)
    assert.equal(signal.direction, 'insufficient')
    assert.notEqual(signal.percent_direction.direction, 'insufficient')
    const verdictNames = {bullish: '偏多', bearish: '偏空', neutral: '無方向', insufficient: '資料不足'}
    const panel = page.locator('#sop-direction-panel')
    const sopCells = () => panel.locator('.indicator-grid > div strong').allInnerTexts()
    const sopNotice = () => page.locator('.sop-direction + .notice').textContent()
    await page.waitForFunction(t => document.querySelector('.sop-direction-verdict .badge')?.textContent === t, verdictNames[signal.direction])
    assert.deepEqual(await sopCells(), ['—', '—', '—', '—'])
    assert.match(await sopNotice(), /主1區間淨張數/)
    assert.equal(await panel.locator('.conditions > div').count(), 0)
    await directions.getByRole('tab', exact('%短線方向')).click()
    assert.equal(await directions.getByRole('tab', exact('%短線方向')).getAttribute('aria-selected'), 'true')
    assert.equal(await page.locator('.sop-direction-verdict').textContent(), '判定' + verdictNames[signal.percent_direction.direction])
    assert.deepEqual(await sopCells(), [1, 5, 10, 20].map(n => (signal.metrics['m' + n] * 100).toFixed(2) + '%'))
    const sopConditions = await panel.locator('.conditions > div').evaluateAll(ds => ds.map(d => [d.firstChild.textContent, d.textContent.slice(d.firstChild.textContent.length)]))
    const sopNames = {A: '主1 > 主5 > 主10 > 主20', B: '主買天或投買天為正', C: '投信比例達門檻，或等於零', D: '主1 < 主5 < 主10 < 主20'}
    assert.deepEqual(sopConditions, Object.entries(signal.percent_direction.conditions).map(([k, v]) => [v ? '✓' : '—', sopNames[k]]))
    const percentNotice = await page.locator('.sop-direction + .notice').count() ? await sopNotice() : ''
    assert.doesNotMatch(percentNotice, /區間淨張數/)
    assert.equal(await page.evaluate(() => localStorage.getItem('twstock:sop-direction-tab')), 'percent')
    await shot(page, (mobile ? 'mobile' : 'desktop') + '-percent-direction')
    await directions.getByRole('tab', exact('%短線方向')).focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await directions.getByRole('tab', exact('短線方向')).getAttribute('aria-selected'), 'true')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '短線方向')

    // 籌碼分布 follows the K-line's date and agrees with the API.
    const check = async () => {
      const day = await page.evaluate(() => document.querySelector('.strategy-date input').value)
      await page.waitForFunction(d => document.querySelector('.side-chips-head strong')?.textContent === d.replaceAll('-', '/'), day)
      const item = (await (await context.request.get(`${api}/indicators/2330/ownership?start=${day}&end=${day}`)).json()).items[0]
      // The day's table loads after its date shows.
      await page.locator('.holder-table tbody tr').first().waitFor()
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
      assert.equal(await page.locator('.side-chips-notes').textContent().then(t => t.includes('季底的基金持股為基準')), day >= quarterEnd)
      // The issuer's portfolio counts 310 lots of 2330 where the report's
      // amount gives 300: shown beside the table's estimate.
      if (day >= quarterEnd) assert.match(await page.locator('.holder-trust-issuer').textContent(), /和上方相差 \+10 張/)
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
    assert.equal(margin[1][1], signed(flow) + ' 張')
    // 融資比例指標: against the exchanges' issued shares (10,000,000 in the
    // preview), graded by the large caps' levels, with the average high and
    // the move over 20 trading days.
    const ratio = await (await context.request.get(`${api}/indicators/2330/margin-ratio?start=${second}&end=${second}`)).json()
    const r = ratio.items[0]
    const pct = v => v.toFixed(2) + '%'
    const gauge = page.locator('.margin-gauge')
    assert.equal(ratio.tier_name, '大型股')
    assert.equal(pct(r.margin_ratio), pct(item.margin / 100))
    await page.waitForFunction(t => document.querySelector('.margin-gauge-value strong')?.textContent === t, pct(r.margin_ratio))
    const balance = await page.locator('.margin-table tr').first().locator('td').textContent()
    assert.match(balance, new RegExp('^' + lots(item.margin) + ' 張占股本 ' + pct(r.margin_ratio) + ' · 使用率 ' + (item.margin / item.margin_limit * 100).toFixed(2) + '%$'))
    assert.equal(await gauge.locator('.margin-gauge-short').textContent(), '融券 ' + pct(r.short_ratio))
    assert.equal(await gauge.locator('.badge').textContent(), {normal: '正常', danger: '危險', extreme: '極度危險'}[r.level])
    assert.ok(r.average_high != null, 'the preview has counted highs')
    assert.equal(await gauge.locator('.margin-gauge-average span').nth(1).textContent(), `${pct(r.average_high)}（近 ${r.average_count} 次，${r.average_from.replaceAll('-', '/')} 起）`)
    const move = Math.round(r.margin_ratio * 100) - Math.round(r.baseline_ratio * 100)
    const trend = gauge.locator('.margin-gauge-trend').last()
    assert.equal(await trend.locator('strong').textContent(), move < 0 ? '下降，相對安全' : move > 0 ? '上升，需留意' : '持平')
    const trendText = await trend.textContent()
    assert.ok(trendText.includes(`與 ${r.baseline_date.replaceAll('-', '/')} 比較`) && trendText.includes(`${pct(r.baseline_ratio)} → ${pct(r.margin_ratio)}`), trendText)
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

async function openPage(page, label) {
  // Expand the sidebar's closed groups one at a time: each opens in place.
  for (let i = 0; i < 5; i++) {
    const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
    if (!await group.count()) break
    await group.click()
  }
  await page.locator('aside.sidebar').getByRole('button', exact(label)).first().click()
}

async function verifyMarginChart(browser) {
  const context = await browser.newContext({viewport: {width: 1440, height: 900}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const api = base + '/api/v1'
  const panel = page.locator('.technical-subpanel[data-panel="margin_ratio"]')
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.goto(base + '/?symbol=2330&mode=daily')
    await panel.waitFor()
    assert.deepEqual(await panel.locator('path[data-line]').evaluateAll(ps => ps.map(p => p.dataset.line)), ['marginRatio', 'shortRatio', 'marginAverageHigh'])
    await page.locator('.margin-high-labels text').first().waitFor()
    // Each label is a counted swing high with its day's ratios.
    const from = await panel.getAttribute('data-visible-from'), to = await panel.getAttribute('data-visible-to')
    const data = await (await context.request.get(`${api}/indicators/2330/margin-ratio?start=${from}&end=${to}`)).json()
    const labels = await page.locator('.margin-high-labels text').evaluateAll(ts => ts.map(t => [t.dataset.date, t.textContent]))
    assert.ok(labels.length > 0)
    for (const [date, text] of labels) {
      const h = data.highs.find(h => h.date === date)
      assert.ok(h?.counted, date)
      assert.equal(text, `資 ${h.margin_ratio.toFixed(2)}%｜券 ${h.short_ratio.toFixed(2)}%`)
    }
    const title = () => panel.locator('.technical-panel-title').textContent()
    assert.match(await title(), /大型股門檻：危險 6%、極度危險 12% · 平均高點：左右各 5 根的確定高點中融資 6% 以上的最近 12 次/)
    // The 散戶 lines have a panel of their own, right below 大戶持股比例: the
    // holders of 100, 200 and 400 lots or fewer over all shares, weekly.
    assert.doesNotMatch(await title(), /散戶/)
    assert.equal(await panel.locator('[data-retail-scale]').count(), 0)
    const holders = page.locator('.technical-subpanel[data-panel="holders"]'), retail = page.locator('.technical-subpanel[data-panel="retail"]')
    assert.match(await holders.locator('.technical-panel-title b').innerText(), /^大戶持股比例（週）/)
    assert.deepEqual(await holders.locator('path[data-line]').evaluateAll(ps => ps.map(p => p.dataset.line)), ['holder400', 'holder1000'])
    assert.match(await retail.locator('.technical-panel-title b').innerText(), /^散戶持股比例（週）/)
    assert.deepEqual(await retail.locator('path[data-line]').evaluateAll(ps => ps.map(p => p.dataset.line)), ['retail100', 'retail200', 'retail400'])
    assert.ok(await holders.evaluate(h => h.nextElementSibling?.dataset.panel === 'retail'), 'the retail panel follows the large holders')
    assert.ok(await page.getByRole('checkbox', exact('散戶持股比例')).isChecked())
    const weeks = (await (await context.request.get(`${api}/indicators/2330/holders?start=${from}&end=${to}`)).json()).items
    const week = weeks.findLast(w => w.retail_ratio != null && w.date <= to)
    assert.ok(week && week.retail_ratio > 0.3 && week.retail_ratio < 0.5, JSON.stringify(week))
    // Every share is held by 400 lots or fewer, or by more than 400 lots.
    assert.ok(week.retail_ratio < week.retail200_ratio && week.retail200_ratio < week.retail400_ratio && Math.abs(week.retail400_ratio + week.ratio400 - 1) < 0.03, JSON.stringify(week))
    const number = v => v.toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2})
    const legend = (await retail.locator('.technical-panel-title > span').innerText()).replace(/\s+/g, ' ')
    for (const [name, ratio] of [['散戶100張以下%', week.retail_ratio], ['散戶200張以下%', week.retail200_ratio], ['散戶400張以下%', week.retail400_ratio]])
      assert.ok(legend.includes(`${name} ${number(ratio * 100)}`), legend)
    for (const line of ['retail100', 'retail200', 'retail400']) assert.ok((await retail.locator(`path[data-line="${line}"]`).getAttribute('d')).length > 20, line)
    assert.ok(await retail.locator('svg circle').count() > 9, 'a dot for each week')
    // Like 大戶持股比例, each week's change is written on the lines, in percentage points.
    const change = v => { const m = Math.round((Math.abs(v) + Number.EPSILON) * 100) / 100; return `${m === 0 ? '' : v > 0 ? '+' : '−'}${m.toFixed(2)}%` }
    const retailLabels = await retail.locator('text.holder-change-label').evaluateAll(ts => ts.map(t => [t.dataset.series, t.getAttribute('aria-label'), t.lastChild.textContent]))
    assert.ok(retailLabels.length > 0 && new Set(retailLabels.map(l => l[0])).size >= 2, JSON.stringify(retailLabels))
    for (const [series, label, text] of retailLabels) {
      const toDate = label.match(/至 (\d{4}-\d{2}-\d{2})/)?.[1], w = weeks.find(w => w.date === toDate)
      const key = {retail100: 'retail_change', retail200: 'retail200_change', retail400: 'retail400_change'}[series]
      assert.ok(key && w?.[key] != null, label)
      assert.equal(text, change(w[key]), label)
      assert.match(label, new RegExp(`^${series.slice(6)}張以下 `))
    }
    assert.ok(await holders.locator('text.holder-change-label').count() > 0, 'the large holders keep their labels')
    assert.equal(await holders.locator('text.holder-change-label[data-series^="retail"]').count(), 0)
    assert.match(await retail.locator('.technical-panel-title').textContent(), new RegExp(`統計日 ${week.date} · 100張以下 [\\d,]+戶／週增減 .* · 200張以下 [\\d,]+戶／週增減 .* · 400張以下 [\\d,]+戶／週增減 `))
    assert.doesNotMatch(await holders.locator('.technical-panel-title').textContent(), /張以下/)
    // Each panel has its own scale: the retail one spans its lines.
    const axis = (await retail.locator('svg > g > text').allTextContents()).map(Number).filter(Number.isFinite)
    assert.ok(Math.max(...axis) >= week.retail400_ratio * 100 - 2 && Math.min(...axis) <= week.retail_ratio * 100 + 2, axis.join(','))
    await shot(page, 'desktop-margin-chart')

    // Administrators set the large caps' levels; the chart and the side tab follow.
    await page.goto(base + '/')
    await page.locator('.topbar').waitFor()
    await openPage(page, '融資比例設定')
    const settings = page.locator('.margin-settings')
    await settings.getByLabel('大型股危險').waitFor()
    assert.equal(await page.locator('main .page-heading h1').textContent(), '融資比例設定')
    assert.equal(await page.locator('.topbar .breadcrumbs').textContent(), '參數設定 / 融資比例設定')
    assert.deepEqual(await settings.locator('tbody th').evaluateAll(ths => ths.map(th => th.firstChild.textContent)), ['大型股', '中型股', '中小型股', '小型股'])
    await settings.getByLabel('大型股危險').fill('3')
    await settings.getByLabel('大型股極度危險').fill('5')
    await settings.getByRole('button', exact('儲存設定')).click()
    await page.locator('.toast', {hasText: '融資比例設定已儲存'}).waitFor()
    const saved = await (await context.request.get(`${api}/admin/margin-ratio-levels`)).json()
    assert.deepEqual([saved.tiers[0].danger, saved.tiers[0].extreme, saved.tiers[0].floor], [3, 5, 6])
    if (out) await settings.screenshot({path: path.join(out, 'desktop-margin-settings.png')})
    await page.goto(base + '/?symbol=2330&mode=daily')
    await panel.waitFor()
    await page.waitForFunction(() => /危險 3%、極度危險 5%/.test(document.querySelector('.technical-subpanel[data-panel="margin_ratio"] .technical-panel-title')?.textContent || ''))
    assert.equal(await panel.locator('svg text', {hasText: '極度危險 5%'}).count(), 1)
    // Danger must stay below extreme.
    await page.goto(base + '/')
    await page.locator('.topbar').waitFor()
    await openPage(page, '融資比例設定')
    await settings.getByLabel('大型股危險').fill('9')
    await settings.getByRole('button', exact('儲存設定')).click()
    await settings.locator('.notice.error').waitFor()
    await settings.getByRole('button', exact('全部恢復預設')).click()
    await settings.getByRole('button', exact('儲存設定')).click()
    await page.locator('.toast', {hasText: '融資比例設定已儲存'}).waitFor()
    const restored = await (await context.request.get(`${api}/admin/margin-ratio-levels`)).json()
    assert.ok(restored.tiers.every(t => t.danger === 6 && t.extreme === 12 && t.floor === 6))
    assert.deepEqual(errors, [])
    return {labels: labels.length}
  } finally {
    await context.close()
  }
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  try {
    const report = {desktop: await verify(browser, false), mobile: await verify(browser, true), chart: await verifyMarginChart(browser)}
    console.log(JSON.stringify(report))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
