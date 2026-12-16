// The 當沖 page and the stock page's 籌碼 tab against TestSitePreview: the
// menu group of its own, the long and short lists with their rules, an
// earlier day, opening a stock; then the 籌碼 tab's 分點／券商 lists, the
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
      await shot('daytrade-long')
      await tabs.getByRole('tab', {name: /^做空/}).click()
      const shortPanel = page.getByRole('tabpanel', {name: '做空名單'})
      await shortPanel.waitFor()
      assert.equal(await shortPanel.locator('tbody tr').count(), list.short.length)
      await shot('daytrade-short')
      // An earlier day reads that day's list.
      const earlier = page.waitForResponse(r => /\/api\/v1\/daytrade\?date=/.test(r.url()))
      const previous = new Date(list.date + 'T12:00:00'); previous.setDate(previous.getDate() - (previous.getDay() === 1 ? 3 : 1))
      await page.getByLabel('當沖名單資料日').fill(previous.toISOString().slice(0, 10))
      const before = await (await earlier).json()
      assert.equal(before.date, previous.toISOString().slice(0, 10))
      await page.getByRole('button', exact('回到最新')).click()
      result[mobile ? 'mobile' : 'desktop'] = {date: list.date, eligible: list.eligible, long: list.long.length, short: list.short.length}

      // The stock page's 籌碼 tab.
      await page.goto(base + '/?symbol=2330&mode=daily')
      await page.locator('.workbench').waitFor()
      if (mobile) await page.getByRole('button', exact('策略／籌碼')).click()
      const side = page.getByRole('tablist', {name: '右側資訊'})
      assert.deepEqual((await side.getByRole('tab').allInnerTexts()).map(t => t.trim()), ['策略', '籌碼', '籌碼分布', '融資'])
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
