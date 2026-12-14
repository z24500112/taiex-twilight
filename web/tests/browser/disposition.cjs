// The 處置股 page against TestSitePreview: the menu entry after 市場篩選, the
// stocks under disposition (one starting next), the stocks one counted
// attention away (one on the exchange's list and in the member's
// watchlist), the next-day thresholds with their details and each level's
// record, an earlier day, opening a stock, and the mail switch.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/disposition.cjs [screenshot dir]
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
      // A narrow screen shows the sidebar as an icon rail: open it first.
      if (mobile) {
        const rail = page.locator('aside.sidebar .sidebar-toggle, aside.sidebar [aria-label*="展開"]').first()
        if (await rail.isVisible().catch(() => false)) await rail.click()
      }
      for (let i = 0; i < 5; i++) {
        const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
        if (!await group.count()) break
        await group.click().catch(() => {})
      }
      const labels = (await page.locator('aside.sidebar').getByRole('button').allInnerTexts()).map(t => t.trim())
      const at = labels.indexOf('市場篩選')
      assert.equal(labels[at + 1], '處置股', labels.join(','))
      const loaded = page.waitForResponse(r => /\/api\/v1\/disposition(\?|$)/.test(r.url()) && r.request().method() === 'GET')
      await page.locator('aside.sidebar').getByRole('button', exact('處置股')).first().click()
      const day = await (await loaded).json()
      assert.ok(day.date, JSON.stringify(day).slice(0, 300))
      assert.equal(await page.locator('main .page-heading h1').textContent(), '處置股')
      const tabs = page.getByRole('tablist', {name: '處置股分類'})
      assert.deepEqual((await tabs.getByRole('tab').allInnerTexts()).map(t => t.replace(/\d+$/, '').trim()), ['處置中', '可能進入處置', '隔日推論', '推論驗證'])
      // The versions: the default is chosen, each with its rules.
      const versions = page.getByLabel('推論版本')
      assert.equal(await versions.inputValue(), day.default_version)
      assert.equal(await versions.locator('option').count(), day.versions.length)

      // 處置中: 驗收元太 announced on the last day starts next, first.
      const active = page.getByRole('tabpanel', {name: '處置中'})
      const rows = active.locator('tbody tr')
      const names = await rows.locator('.stock-name').allInnerTexts()
      assert.deepEqual([...names].sort(), ['驗收元太', '驗收大立光', '驗收長榮'].sort(), names.join(','))
      assert.equal(names[0], '驗收元太')
      assert.match(await rows.first().innerText(), /明日開始/)
      const evergreen = rows.filter({hasText: '驗收長榮'})
      assert.match(await evergreen.innerText(), /再次處置[\s\S]*含當沖標準，處置 7 個交易日[\s\S]*全部預收款券/)
      // Its disposition before, 14 business days earlier; 元太's first.
      assert.match(await evergreen.innerText(), /距這次公告 14 個營業日；近一年 2 次/)
      assert.match(await rows.filter({hasText: '驗收元太'}).innerText(), /這次之前沒有紀錄/)
      assert.match(await rows.first().locator('.stock-code').innerText(), /^8069 · 上櫃$/)
      // 融資融券 the next day: 長榮 on 融資分配, 元太's ratio lowered, 大立光's
      // short sales stopped for its meeting.
      assert.match(await evergreen.innerText(), /融資分配/)
      assert.match(await rows.filter({hasText: '驗收元太'}).innerText(), /調降融資比率、提高融券保證金（成交量過度異常）/)
      assert.match(await rows.filter({hasText: '驗收大立光'}).innerText(), /停止融券（股東常會）/)
      await shot('active')

      // 可能進入處置: 鴻海 (第一款, the exchange's list, watchlist), 環球晶
      // (連續五日), 台泥 (十日內六日); 元太 was announced and is not one.
      await tabs.getByRole('tab', {name: /可能進入處置/}).click()
      const watch = page.getByRole('tabpanel', {name: '可能進入處置'})
      const watchNames = await watch.locator('tbody .stock-name').allInnerTexts()
      assert.deepEqual([...watchNames].sort(), ['驗收台泥', '驗收環球晶', '驗收鴻海'].sort(), watchNames.join(','))
      const hon = watch.locator('tbody tr', {hasText: '驗收鴻海'})
      assert.match(await hon.innerText(), /連續二次[\s\S]*第一款連續三日[\s\S]*再一次第一款[\s\S]*已列入/)
      assert.equal(await hon.locator('.watched-mark').count(), 1)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收環球晶'}).innerText(), /連續4日[\s\S]*再一次第一～八款任一款[\s\S]*未列入/)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收台泥'}).innerText(), /十日內5次/)
      // 鴻海 was disposed 16 business days ago: one the next day would be a
      // repeat. 台泥's was 60 days ago, 環球晶 has none.
      assert.match(await hon.innerText(), /結束後 \d+ 個交易日；近一年 1 次[\s\S]*若處置為再次處置：全部預收款券/)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收台泥'}).innerText(), /若處置為第一次處置/)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收環球晶'}).innerText(), /近期沒有處置/)
      // 融資融券: 鴻海 stops both, 環球晶 is not a margin security, 台泥 can
      // but stops later for its dividend.
      assert.match(await hon.innerText(), /停止融資\s*停止融券/)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收環球晶'}).innerText(), /非融資融券標的/)
      assert.match(await watch.locator('tbody tr', {hasText: '驗收台泥'}).innerText(), /可融資、可融券[\s\S]*停止融券（除息），[\d/]+ 為最後回補日/)
      await shot('watch')

      // 鴻海's record beside the page: its disposition, its two attention
      // days, a repeat if announced next; Escape closes it.
      await hon.getByRole('button', {name: '2317 驗收鴻海的處置紀錄'}).click()
      const drawer = page.getByRole('dialog', {name: /驗收鴻海 2317/})
      await drawer.locator('.disposition-timeline li').first().waitFor()
      assert.equal(await drawer.locator('.disposition-timeline li').count(), 1)
      assert.equal(await drawer.locator('.disposition-attention li').count(), 2)
      assert.match(await drawer.locator('.disposition-summary').innerText(), /近一年處置\s*1 次[\s\S]*若下一個交易日處置\s*再次處置[\s\S]*下一個交易日融資融券[\s\S]*停止融資/)
      await shot('history')
      await page.keyboard.press('Escape')
      assert.equal(await drawer.count(), 0)
      // The lookup: part of a name asks which stock, then shows it.
      await page.getByLabel('查個股處置紀錄').fill('驗收長')
      await page.getByRole('button', exact('查處置紀錄')).click()
      const found = page.getByRole('dialog', {name: /驗收長榮 2603/})
      await found.locator('.disposition-timeline li').nth(1).waitFor()
      assert.match(await found.locator('.disposition-timeline li').first().innerText(), /再次處置[\s\S]*距前一次公告 14 個營業日/)
      await found.getByRole('button', exact('關閉個股處置紀錄')).click()
      await page.getByLabel('查個股處置紀錄').fill('驗收')
      await page.getByRole('button', exact('查處置紀錄')).click()
      const choices = page.getByRole('dialog').locator('.disposition-choices button')
      await choices.first().waitFor()
      assert.ok(await choices.count() > 1)
      await choices.filter({hasText: '驗收台泥'}).click()
      await page.getByRole('dialog', {name: /驗收台泥 1101/}).locator('.disposition-timeline li').first().waitFor()
      await page.getByRole('dialog').getByRole('button', exact('關閉個股處置紀錄')).click()

      // 隔日推論: a level each, the record of the day before (元太 was
      // announced the next day), and each clause's threshold on demand.
      await tabs.getByRole('tab', {name: /隔日推論/}).click()
      const predict = page.getByRole('tabpanel', {name: '隔日推論'})
      assert.equal(await predict.locator('tbody .level-badge').count(), 3)
      const record = await predict.locator('.disposition-levels').innerText()
      assert.match(record, /過去 \d+ 次，隔天處置 \d+ 次/)
      const hits = day.levels.reduce((n, l) => n + l.hits, 0)
      assert.equal(hits, 1, JSON.stringify(day.levels))
      const first = predict.locator('tbody tr').first()
      assert.match(await first.innerText(), /今日收盤 [\d.]+，漲停 [\d.]+／跌停 [\d.]+/)
      await first.getByRole('button', exact('各款門檻')).click()
      const details = predict.locator('.disposition-options')
      await details.waitFor()
      assert.match(await details.innerText(), /第一款：[\s\S]*第五、六、八款/)
      const rules = predict.locator('.disposition-rules')
      assert.match(await rules.locator('summary').innerText(), new RegExp(day.default_version + '「'))
      await rules.locator('summary').click()
      assert.equal(await rules.locator('li').count(), day.versions.at(-1).rules.length)
      await shot('predict')
      await first.getByRole('button', exact('收合')).click()
      assert.equal(await details.count(), 0)

      // 推論驗證: the fixture's last day is the first published one, and its
      // next business day is not in yet.
      await tabs.getByRole('tab', {name: /推論驗證/}).click()
      const panel = page.getByRole('tabpanel', {name: '推論驗證'})
      await panel.waitFor()
      assert.match(await panel.innerText(), /已驗證 \d+／20/)
      await shot('verify')

      // An earlier day: 元太 is one away and 鴻海 not yet.
      const earlier = page.waitForResponse(r => r.url().includes('/api/v1/disposition?date='))
      await page.getByLabel('處置股日期').fill(day.history_to)
      const before = await (await earlier).json()
      assert.equal(before.date, day.history_to)
      await tabs.getByRole('tab', {name: /可能進入處置/}).click()
      assert.ok((await watch.locator('tbody .stock-name').allInnerTexts()).includes('驗收元太'))
      const latest = page.waitForResponse(r => /\/api\/v1\/disposition$/.test(r.url()))
      await page.getByRole('button', exact('回到最新')).click()
      await latest

      // The mail switch, saved to the member.
      const box = page.getByRole('checkbox', {name: /自選股有變化時寄信給我/})
      assert.equal(await box.isChecked(), true)
      const saved = page.waitForResponse(r => r.url().endsWith('/api/v1/preferences/disposition-mail') && r.request().method() === 'PUT')
      await box.click()
      assert.equal((await (await saved).json()).enabled, false)
      const again = page.waitForResponse(r => r.url().endsWith('/api/v1/preferences/disposition-mail') && r.request().method() === 'PUT')
      await box.click()
      assert.equal((await (await again).json()).enabled, true)

      // A stock opens its page.
      await page.getByRole('button', {name: /開啟 2317 驗收鴻海/}).first().click()
      await page.locator('.workbench').waitFor()
      await page.locator('.workbench-header h2', {hasText: '2317 驗收鴻海'}).waitFor()
      assert.deepEqual(errors, [])
      result[mobile ? 'mobile' : 'desktop'] = {active: names.length, watch: watchNames.length}
    } finally {
      await context.close()
    }
  }
  await browser.close()
  console.log(JSON.stringify(result))
})().catch(e => { console.error(e); process.exit(1) })
