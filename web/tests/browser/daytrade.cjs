// The 當沖 page and the stock page's 籌碼 tab against TestSitePreview: the
// menu group of its own, the long and short lists with their rules, an
// earlier day, 布林位階, 布林帶寬, 欄位設定, sorting by a column and the export, opening a stock and its
// 布林帶寬（下軌）; then the 籌碼 tab's 分點／券商 lists, the
// period, the share-count choice, the 籌碼分佈 link and the 集保庫存 dialog.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/daytrade.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const result = {}
  for (const mobile of [false, true]) {
    const context = await browser.newContext(mobile ? {viewport: {width: 390, height: 844}, hasTouch: true} : {viewport: {width: 1440, height: 1000}})
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const shot = async name => {
      if (!out) return
      fs.mkdirSync(out, {recursive: true})
      await page.screenshot({path: path.join(out, (mobile ? 'mobile-' : 'desktop-') + name + '.png'), fullPage: true})
    }
    try {
      await page.goto(base + '/__qa/enter')
      await page.locator('.topbar').waitFor()
      if (mobile) {
        const rail = page.locator('aside.sidebar .sidebar-toggle, aside.sidebar [aria-label*="展開"]').first()
        if (await rail.isVisible().catch(() => false)) await rail.click()
      }
      for (let i = 0; i < 6; i++) {
        const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
        if (!await group.count()) break
        await group.click().catch(() => {})
      }
      // 當沖 is a group of its own, after 盤中即時.
      const groups = (await page.locator('aside.sidebar .sidebar-group').evaluateAll(n => n.map(g => g.getAttribute('aria-label'))))
      assert.deepEqual(groups.slice(0, 3), ['盤中即時', '當沖', '盤後研究'], groups.join(','))
      const loaded = page.waitForResponse(r => /\/api\/v1\/daytrade(\?|$)/.test(r.url()) && r.request().method() === 'GET')
      await page.locator('aside.sidebar').getByRole('button', exact('隔日當沖名單')).first().click()
      const list = await (await loaded).json()
      assert.ok(list.date && list.eligible > 0, JSON.stringify(list).slice(0, 300))
      assert.equal(await page.locator('main .page-heading h1').textContent(), '隔日當沖名單')
      const tabs = page.getByRole('tablist', {name: '當沖方向'})
      assert.deepEqual((await tabs.getByRole('tab').allInnerTexts()).map(t => t.replace(/\d+$/, '').trim()), ['做多', '做空'])
      const panel = page.getByRole('tabpanel', {name: '做多名單'})
      await panel.waitFor()
      assert.match(await panel.locator('.panel-header p').textContent(), /月線斜率 ≥ 1%、MACD 訊號線 > 0、OSC > 0/)
      const rows = panel.locator('tbody tr')
      assert.equal(await rows.count(), list.long.length)
      if (list.long.length) {
        assert.equal((await rows.first().locator('.stock-code').textContent()).split(' ')[0], list.long[0].symbol)
        const turnovers = list.long.map(r => r.turnover3)
        assert.deepEqual(turnovers, [...turnovers].sort((a, b) => b - a))
      }
      // 布林位階, sorting by a column (the header on a desktop, the menu on a
      // phone; 排名 stays the list's own) and the export of the list shown,
      // on whichever list has rows.
      const columns = async (panel, items, side) => {
        const rows = panel.locator('tbody tr')
        const order = async () => (await rows.locator('.stock-code').allTextContents()).map(t => t.split(' ')[0])
        assert.ok((await panel.locator('thead th').allTextContents()).some(t => t.startsWith('布林位階')))
        const band = (await rows.first().locator('td[data-label="布林位階"]').textContent()).match(/^[+-]?[\d,.]+/)
        assert.ok(band && items[0].boll_position != null, JSON.stringify(items[0]))
        assert.ok(Math.abs(Number(band[0].replace(/,/g, '')) - items[0].boll_position) < .006, band[0] + ' ' + items[0].boll_position)
        // 布林帶寬（下軌） in percent, colored by its level; the international one is off by default.
        const heads = await panel.locator('thead th').allTextContents()
        assert.ok(heads.some(t => t.startsWith('布林帶寬（下軌）')) && !heads.some(t => t.startsWith('布林帶寬（國際）')), heads.join(','))
        const width = rows.first().locator('td[data-label="布林帶寬（下軌）"] span').first()
        assert.ok(items[0].bandwidth_lower > 0 && items[0].bandwidth > 0, JSON.stringify(items[0]))
        assert.ok(Math.abs(Number((await width.textContent()).replace('%', '')) - items[0].bandwidth_lower * 100) < .006, await width.textContent())
        const percent = items[0].bandwidth_lower * 100, level = percent <= 5 ? 'tight' : percent < 10 ? 'narrow' : percent < 20 ? 'wide' : 'extreme'
        assert.match(await width.getAttribute('class'), new RegExp('bandwidth-' + level))
        // On a phone every label fits its card row, and no value sits under its label.
        if (mobile) for (const c of await rows.first().locator('td[data-label]').evaluateAll(tds => tds.map(td => {
          const before = getComputedStyle(td, '::before')
          return {label: td.dataset.label, cell: td.getBoundingClientRect().height, before: parseFloat(before.height), width: parseFloat(before.width), pad: parseFloat(getComputedStyle(td).paddingLeft)}
        }))) assert.ok(c.before <= c.cell && c.pad > c.width, JSON.stringify(c))
        const byBand = dir => items.map((r, i) => ({s: r.symbol, v: r.boll_position, i}))
          .sort((a, b) => a.v == null || b.v == null ? (a.v == null) - (b.v == null) || a.i - b.i : (dir === 'desc' ? b.v - a.v : a.v - b.v) || a.i - b.i).map(r => r.s)
        assert.equal(await panel.locator('th[aria-sort="descending"]').textContent(), '近 3 日平均週轉率▼')
        if (mobile) await page.getByLabel('當沖名單排序').selectOption('boll_position')
        else await panel.getByRole('button', exact('布林位階')).click()
        assert.deepEqual(await order(), byBand('desc'))
        assert.match(await panel.locator('.daytrade-sorted').textContent(), /「布林位階」由大到小/)
        const top = byBand('desc')[0]
        assert.equal(await rows.first().locator('.daytrade-rank').textContent(), String(items.findIndex(r => r.symbol === top) + 1))
        if (mobile) await page.getByRole('button', exact('切換排序方向')).click()
        else {
          assert.equal(await panel.locator('th[aria-sort="descending"]').textContent(), '布林位階▼')
          await panel.getByRole('button', exact('布林位階')).click()
        }
        assert.deepEqual(await order(), byBand('asc'))
        // 股票 sorts by code, smallest first.
        if (!mobile) {
          await panel.getByRole('button', exact('股票')).click()
          assert.deepEqual(await order(), items.map(r => r.symbol).sort())
          await panel.getByRole('button', exact('布林位階')).click()
          await panel.getByRole('button', exact('布林位階')).click()
        }
        await shot('daytrade-sorted')
        // One export for the page (user, 2026-12-21), in the order shown:
        // Excel holds both lists, a sheet each (checked in daytrade_test.go);
        // CSV and JSON ask which list, starting on the tab shown.
        const exporter = page.getByRole('group', {name: '匯出當沖名單'})
        assert.equal(await panel.getByRole('group', {name: '匯出當沖名單'}).count(), 0, '匯出在頁面上方，不在各分頁裡')
        const [xlsx] = await Promise.all([page.waitForEvent('download'), exporter.getByRole('button', exact('Excel')).click()])
        assert.equal(xlsx.suggestedFilename(), `daytrade-${list.date}.xlsx`)
        assert.equal(await page.getByRole('dialog').count(), 0, 'Excel 不用選')
        const listName = side === 'long' ? '做多名單' : '做空名單'
        await exporter.getByRole('button', exact('JSON')).click()
        const askJSON = page.getByRole('dialog', {name: '匯出 JSON'})
        await askJSON.waitFor()
        assert.deepEqual(await askJSON.locator('.choice-option b').allTextContents(), ['做多名單', '做空名單'])
        assert.equal(await page.evaluate(() => document.activeElement?.querySelector('b')?.textContent), listName)
        const [json] = await Promise.all([page.waitForEvent('download'), askJSON.locator('.choice-option', {hasText: listName}).click()])
        assert.equal(json.suggestedFilename(), `daytrade-${list.date}-${side}.json`)
        await askJSON.waitFor({state: 'detached'})
        const exported = JSON.parse(fs.readFileSync(await json.path(), 'utf8'))
        assert.deepEqual(exported.items.map(r => r.symbol), byBand('asc'))
        assert.ok(exported.columns.some(c => c.label === '布林位階'))
        // Cancelling downloads nothing.
        await exporter.getByRole('button', exact('CSV')).click()
        const askCSV = page.getByRole('dialog', {name: '匯出 CSV'})
        await askCSV.waitFor()
        await askCSV.getByRole('button', exact('取消')).click()
        await askCSV.waitFor({state: 'detached'})
        await exporter.getByRole('button', exact('CSV')).click()
        await askCSV.waitFor()
        const [csv] = await Promise.all([page.waitForEvent('download'), askCSV.locator('.choice-option', {hasText: listName}).click()])
        assert.equal(csv.suggestedFilename(), `daytrade-${list.date}-${side}.csv`)
        assert.match(fs.readFileSync(await csv.path(), 'utf8'), /^\uFEFF方向,排名,代號/)
        await panel.getByRole('button', exact('恢復名單順序')).click()
        assert.deepEqual(await order(), items.map(r => r.symbol))
        assert.equal(await panel.locator('.daytrade-sorted').count(), 0)
        // 欄位設定: the international 布林帶寬 turns on, a column hides, and both
        // save to the account; 恢復預設 brings the page's own columns back.
        const saved = () => page.waitForResponse(r => r.url().endsWith('/api/v1/preferences/table-columns/daytrade') && r.request().method() === 'PUT')
        await panel.getByRole('button', exact('欄位設定')).click()
        const dialog = page.getByRole('dialog', {name: '表格欄位'})
        await dialog.waitFor()
        assert.deepEqual((await dialog.locator('li.is-fixed').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim()), ['排名 固定在第一欄', '股票 固定在第二欄'])
        const box = name => dialog.getByRole('checkbox', exact(name))
        assert.equal(await box('布林帶寬（國際）').isChecked(), false)
        let put = saved(); await box('布林帶寬（國際）').check(); assert.equal((await put).status(), 200)
        put = saved(); await box('成交張數').uncheck(); assert.equal((await put).status(), 200)
        await shot('daytrade-columns')
        await dialog.getByRole('button', exact('完成')).click()
        const shownHeads = await panel.locator('thead th').allTextContents()
        assert.ok(shownHeads.some(t => t.startsWith('布林帶寬（國際）')) && !shownHeads.some(t => t.startsWith('成交張數')), shownHeads.join(','))
        const international = await rows.first().locator('td[data-label="布林帶寬（國際）"]').textContent()
        assert.ok(Math.abs(Number(international.replace('%', '')) - items[0].bandwidth * 100) < .006, international)
        await panel.getByRole('button', exact('欄位設定')).click()
        put = saved(); await dialog.getByRole('button', exact('恢復預設')).click(); assert.equal((await put).status(), 200)
        await dialog.getByRole('button', exact('完成')).click()
        const back = await panel.locator('thead th').allTextContents()
        assert.ok(back.some(t => t.startsWith('成交張數')) && !back.some(t => t.startsWith('布林帶寬（國際）')), back.join(','))
      }
      assert.ok(list.long.length > 1 || list.short.length > 1, 'a list with rows to sort')
      if (list.long.length > 1) await columns(panel, list.long, 'long')
      await shot('daytrade-long')
      await tabs.getByRole('tab', {name: /^做空/}).click()
      const shortPanel = page.getByRole('tabpanel', {name: '做空名單'})
      await shortPanel.waitFor()
      assert.equal(await shortPanel.locator('tbody tr').count(), list.short.length)
      if (list.long.length <= 1) await columns(shortPanel, list.short, 'short')
      await shot('daytrade-short')
      // An earlier day reads that day's list.
      const earlier = page.waitForResponse(r => /\/api\/v1\/daytrade\?date=/.test(r.url()))
      const previous = new Date(list.date + 'T12:00:00'); previous.setDate(previous.getDate() - (previous.getDay() === 1 ? 3 : 1))
      await page.getByLabel('當沖名單資料日').fill(previous.toISOString().slice(0, 10))
      const before = await (await earlier).json()
      assert.equal(before.date, previous.toISOString().slice(0, 10))
      await page.getByRole('button', exact('回到最新')).click()
      result[mobile ? 'mobile' : 'desktop'] = {date: list.date, eligible: list.eligible, long: list.long.length, short: list.short.length}

      // 盤中價 (user, 2026-12-21): on the day the list is for, once the market
      // opens, each stock's last trade every five seconds, after 股票. The day
      // is made today and the quotes made up; one stock has not traded.
      const todayTW = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Taipei'}).format(new Date())
      const items = [...list.long, ...list.short]
      const quoteOf = (r, i) => i === 0 ? {symbol: r.symbol, close: 0, change_rate: null, source_time: todayTW + 'T01:30:05Z'}
        : {symbol: r.symbol, close: 100 + i, change_rate: i % 2 ? 1.5 * i : -0.75 * i, source_time: todayTW + 'T02:15:0' + (i % 10) + 'Z'}
      let quoteReads = 0
      await page.route(/\/api\/v1\/daytrade(\?|$)/, async route => {
        const response = await route.fetch(), body = await response.json()
        await route.fulfill({response, json: {...body, next: todayTW}})
      })
      await page.route(/\/api\/v1\/realtime\/quotes\?/, route => { quoteReads++; route.fulfill({json: {date: todayTW, items: items.map(quoteOf), change_rate_unit: 'percentage_points'}}) })
      // Read the list again (an earlier day, then back) with the routes on.
      const again = page.waitForResponse(r => /\/api\/v1\/daytrade\?date=/.test(r.url()))
      await page.getByLabel('當沖名單資料日').fill(previous.toISOString().slice(0, 10))
      await again
      const latest = page.waitForResponse(r => /\/api\/v1\/daytrade(\?|$)/.test(r.url()) && !/date=\d/.test(r.url()))
      await page.getByRole('button', exact('回到最新')).click()
      await latest
      const livePanel = page.getByRole('tabpanel', {name: '做多名單'})
      const liveSide = list.long.length ? livePanel : page.getByRole('tabpanel', {name: '做空名單'})
      if (!list.long.length) await tabs.getByRole('tab', {name: /^做空/}).click()
      await liveSide.locator('td[data-label="盤中價"]').first().waitFor()
      assert.match(await page.locator('.daytrade-live-note').textContent(), /^盤中價每 5 秒更新・報價時間 10:15:0\d$/)
      const liveItems = list.long.length ? list.long : list.short
      const liveCell = r => liveSide.locator('tbody tr').filter({has: page.locator('.stock-code', {hasText: r.symbol})}).locator('td[data-label="盤中價"]')
      for (const [i, r] of liveItems.entries()) {
        const q = quoteOf(r, items.indexOf(r)), text = (await liveCell(r).innerText()).replace(/\s+/g, ' ')
        if (!q.close) assert.equal(text, '尚無成交')
        else assert.equal(text, `${q.close.toFixed(2)} ${q.change_rate > 0 ? '+' : ''}${q.change_rate.toFixed(2)}%`, `${i} ${r.symbol}`)
      }
      if (!mobile) {
        const heads = await liveSide.locator('thead th').allTextContents()
        assert.equal(heads[2].replace(/[↕▲▼]/g, ''), '盤中價', heads.join(','))
        // Sorted by the day's change, largest first; no trade goes last.
        await liveSide.getByRole('button', exact('盤中價')).click()
        const changes = (await liveSide.locator('tbody tr .stock-code').allTextContents()).map(t => t.split(' ')[0])
        const expected = liveItems.map(r => ({s: r.symbol, q: quoteOf(r, items.indexOf(r))}))
          .sort((a, b) => (a.q.close ? 0 : 1) - (b.q.close ? 0 : 1) || (b.q.change_rate ?? 0) - (a.q.change_rate ?? 0)).map(x => x.s)
        assert.deepEqual(changes, expected)
        // 盤中價 is not in the file: sorted by it, the export keeps the
        // list's own order and says so.
        const liveExporter = page.getByRole('group', {name: '匯出當沖名單'})
        const [liveXlsx] = await Promise.all([page.waitForEvent('download'), liveExporter.getByRole('button', exact('Excel')).click()])
        assert.equal(liveXlsx.suggestedFilename(), `daytrade-${list.date}.xlsx`)
        await liveExporter.getByRole('button', exact('CSV')).click()
        const askLive = page.getByRole('dialog', {name: '匯出 CSV'})
        await askLive.waitFor()
        assert.match(await askLive.innerText(), /檔案不含盤中價，順序依近 3 日平均週轉率/)
        await askLive.getByRole('button', exact('取消')).click()
        await askLive.waitFor({state: 'detached'})
        assert.equal(await liveExporter.getByRole('alert').count(), 0)
      }
      // The quotes come again five seconds on.
      const reads = quoteReads
      await page.waitForTimeout(5500)
      assert.ok(quoteReads > reads, `${quoteReads} reads after ${reads}`)
      await shot('daytrade-live')
      await page.unroute(/\/api\/v1\/realtime\/quotes\?/)
      await page.unroute(/\/api\/v1\/daytrade(\?|$)/)

      // The stock page's 籌碼 tab.
      await page.goto(base + '/?symbol=2330&mode=daily')
      await page.locator('.workbench').waitFor()
      // The stock page's 所選交易日行情 shows 布林帶寬（下軌） in its color.
      const quote = page.locator('.candle-quote-grid [data-field="bandwidth_lower"]')
      await quote.waitFor()
      assert.equal(await quote.locator('dt').textContent(), '布林帶寬（下軌）')
      const shownWidth = await quote.locator('dd > span').first()
      const text = await shownWidth.textContent()
      if (text !== '—') assert.match(await shownWidth.getAttribute('class'), /bandwidth-(tight|narrow|wide|extreme)/)
      result[(mobile ? 'mobile' : 'desktop') + 'Quote'] = text
      if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
      const side = page.getByRole('tablist', {name: '右側資訊'})
      assert.deepEqual((await side.getByRole('tab').allInnerTexts()).map(t => t.trim()), ['策略', '籌碼', '籌碼分布', '融資', '估值'])
      const chips = page.waitForResponse(r => /\/broker-chips\?/.test(r.url()))
      await side.getByRole('tab', exact('籌碼')).click()
      const day = await (await chips).json()
      assert.equal(day.status, 'complete', JSON.stringify(day).slice(0, 300))
      const tab = page.locator('.broker-chips')
      await tab.locator('.broker-chips-table').waitFor()
      assert.equal(await tab.locator('.broker-direction strong').textContent(), day.direction)
      assert.equal(await tab.locator('.broker-chips-table tbody tr').count(), day.buyers.length)
      assert.equal(await tab.locator('.broker-chips-table tbody th').first().textContent(), day.buyers[0].name)
      await shot('chips-branch')
      // 券商 over five days: the lists re-rank, the summary stays.
      const firm = page.waitForResponse(r => /\/broker-chips\?.*group=firm/.test(r.url()) && /period=5/.test(r.url()))
      await page.getByRole('tablist', {name: '分點或券商'}).getByRole('tab', exact('券商')).click()
      await page.getByLabel('籌碼期間').selectOption('5')
      const week = await (await firm).json()
      assert.equal(week.group, 'firm')
      await page.waitForTimeout(300)
      assert.ok(week.buyers.every(b => !b.name.includes('-')), week.buyers.map(b => b.name).join(','))
      await page.getByRole('tablist', {name: '買賣方排行'}).getByRole('tab', exact('賣方 Top15')).click()
      assert.equal(await tab.locator('.broker-chips-table tbody tr').count(), week.sellers.length)
      await shot('chips-firm-sellers')
      await page.getByRole('button', exact('集保庫存')).click()
      await page.locator('.depository-dialog').waitFor()
      await page.waitForTimeout(800)
      await shot('chips-depository')
      await page.locator('.depository-dialog').getByRole('button', exact('關閉')).click()
      await page.getByRole('button', exact('籌碼分佈')).click()
      assert.equal(await side.getByRole('tab', exact('籌碼分布')).getAttribute('aria-selected'), 'true')
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
  await browser.close()
  console.log(JSON.stringify(result))
})().catch(e => { console.error(e); process.exit(1) })
