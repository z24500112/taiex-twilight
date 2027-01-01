// The stock page's 籌碼分布 data view and the watchlist groups: the holder
// table's rows, the weekly holder data, the page widths, picking groups for a
// stock, adding a list in a batch and deleting a group. Against
// TestSitePreview: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/ownership-groups.cjs [screenshot dir]
// A phone has a page of its own (stock-phone.cjs): 700 is the computer's at its narrowest.
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}})
  const errors = [], report = {}
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png')})
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    // A group left by an earlier run would change the counts below.
    const {csrf} = await (await page.request.get(base + '/api/v1/auth/me')).json()
    for (const group of (await (await page.request.get(base + '/api/v1/watchlist-groups')).json()).items)
      if (group.name === '波段驗收') await page.request.delete(`${base}/api/v1/watchlist-groups/${group.id}`, {headers: {'X-CSRF-Token': csrf}})
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.getByTestId('candle-plot').waitFor()

    // 籌碼分布 among the stock's data: the holder rows in the app's order.
    const pick = page.getByLabel('個股資料集')
    const view = page.locator('.ownership-view')
    await pick.selectOption('ownership')
    await page.waitForFunction(() => document.querySelector('.ownership-view tbody tr'))
    assert.deepEqual(await view.locator('tbody th').allInnerTexts(), ['董監', '外資', '投信', '自營商', '融資', '融券', '其他'])
    await view.scrollIntoViewIfNeeded()
    await shot('ownership-desktop')
    // The weekly holder table: its people and its total shares.
    await pick.selectOption('TaiwanStockHoldingSharesPer')
    await page.waitForFunction(() => document.querySelector('.data-summary-cards')?.textContent.includes('戶'))
    assert.match(await page.locator('.stock-data-section').innerText(), /集保總股數/)
    assert.equal(await page.getByLabel('資料期間').inputValue(), '52w')
    // Neither the page nor the centre column scrolls sideways.
    for (const width of [1440, 700]) {
      await page.setViewportSize({width, height: 1000})
      await pick.selectOption('ownership')
      await view.waitFor()
      await view.scrollIntoViewIfNeeded()
      const size = await page.evaluate(() => ({body: document.documentElement.scrollWidth, width: innerWidth,
        center: document.querySelector('.workbench-center').clientWidth, scroll: document.querySelector('.workbench-center').scrollWidth}))
      assert.ok(size.body <= width && size.scroll <= size.center + 1, JSON.stringify(size))
      report[width] = size
      await shot('ownership-' + width)
    }

    // Groups for one stock: nothing ticked adds nothing; a new group and the default one.
    await page.setViewportSize({width: 1440, height: 1000})
    await page.getByRole('button', exact('加入自選')).click()
    let dialog = page.getByRole('dialog', {name: '自選群組選擇'})
    await dialog.waitFor()
    // The groups the stock is already in start ticked; with none ticked nothing can be added.
    await dialog.locator('.watch-group-choices input[type=checkbox]').first().waitFor()
    for (const box of await dialog.getByRole('checkbox', {checked: true}).all()) await box.uncheck()
    assert.ok(await dialog.getByRole('button', {name: '加入已選群組'}).isDisabled())
    await dialog.getByLabel('建立群組').fill('波段驗收')
    await dialog.getByRole('button', exact('建立群組')).click()
    await dialog.getByRole('checkbox', {name: /波段驗收/}).check()
    await dialog.getByRole('checkbox', {name: /預設群組/}).check()
    await dialog.getByRole('button', {name: '加入已選群組'}).click()
    await dialog.waitFor({state: 'detached'})
    // Opened again it lists the groups the stock is in, fits a phone, and removes from one.
    await page.getByRole('button', exact('加入自選')).click()
    dialog = page.getByRole('dialog', {name: '自選群組選擇'})
    await dialog.getByText('已加入「波段驗收」').waitFor()
    await page.setViewportSize({width: 700, height: 844})
    await shot('watch-group-mobile')
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'the dialog fits a phone')
    await dialog.getByRole('button', exact('從此組移除')).last().click()
    await dialog.getByText('已加入「波段驗收」').waitFor({state: 'detached'})
    await dialog.getByRole('button', exact('關閉')).click()

    // A batch into the group, then the group deleted: its stocks stay in the default group.
    await page.setViewportSize({width: 1440, height: 1000})
    await page.goto(base + '/')
    await page.locator('.topbar').waitFor()
    for (let i = 0; i < 5; i++) {
      const closed = page.locator('aside.sidebar [aria-expanded="false"]').first()
      if (!await closed.count()) break
      await closed.click()
    }
    await page.locator('aside.sidebar').getByRole('button', exact('自選股')).click()
    await page.getByRole('button', exact('批次加入')).click()
    const batch = page.getByRole('dialog', {name: '批次加入自選股'})
    await batch.getByRole('checkbox', {name: /波段驗收/}).check()
    await batch.getByLabel('股票清單').fill('2330\n0050')
    await batch.getByRole('button', exact('預覽比對結果')).click()
    await batch.getByRole('button', {name: '確認加入 2 檔'}).click()
    await batch.getByRole('status').waitFor()
    assert.match(await batch.getByRole('status').innerText(), /新增 2 檔/)
    await batch.getByRole('button', exact('關閉')).click()
    await page.getByRole('button', {name: /波段驗收 · 2/}).click()
    await page.waitForFunction(() => document.querySelectorAll('.stock-table tbody tr').length === 2)
    await page.getByText('管理自選群組', {exact: true}).click()
    const group = page.locator('.watch-group-row').filter({has: page.getByLabel('群組名稱 波段驗收', {exact: true})})
    await group.getByRole('button', exact('刪除')).click()
    await page.getByRole('dialog', {name: '刪除「波段驗收」群組？'}).getByRole('button', exact('刪除')).click()
    await page.locator('.watch-group-tabs').getByRole('button', {name: /波段驗收/}).waitFor({state: 'detached'})
    await page.locator('.watch-group-tabs').getByRole('button', {name: /^預設群組 · \d+/}).waitFor()
    report.groups = 'create, several groups, remove, batch, delete passed'
    assert.deepEqual(errors, [])
    console.log(JSON.stringify(report))
  } catch (e) {
    await shot('ownership-groups-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
