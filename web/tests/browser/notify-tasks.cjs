// 任務完成通知 (user, 2026-12-23) against TestSitePreview: 通知設定's 任務完成
// tab keeps each change, the fixture's finished 快速選股, 策略回測 and Pine
// 腳本通知 are told about, and each notification opens its result, from the
// link, 通知歷史 and 通知紀錄.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/notify-tasks.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const get = url => page.evaluate(async url => (await fetch('/api/v1' + url)).json(), url)
  const settled = async want => { for (let i = 0; i < 50; i++) { const now = await get('/notify/tasks'); if (JSON.stringify(now) === JSON.stringify(want)) return; await page.waitForTimeout(100) } assert.deepEqual(await get('/notify/tasks'), want) }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // What holds before a choice, then each change kept at once.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('任務完成')).click()
    const panel = page.getByRole('region', {name: '任務完成通知'})
    await panel.waitFor()
    const tasks = panel.getByRole('group', {name: '通知哪些任務'}), where = panel.getByRole('group', {name: '通知管道'})
    const wait = panel.getByLabel('執行多久以上才通知')
    const all = {kinds: ['screening', 'backtest', 'pine_notify'], channels: ['browser'], min_seconds: 30}
    await settled(all)
    for (const name of [/快速選股/, /策略回測/, /Pine 腳本通知/]) assert.equal(await tasks.getByLabel(name).isChecked(), true)
    assert.equal(await wait.inputValue(), '30')
    // The one place left cannot be taken away.
    assert.equal(await where.getByLabel('瀏覽器推播').isDisabled(), true)
    if (!(await get('/notify/subscriptions')).items.some(d => !d.disabled_at)) await panel.getByText(/瀏覽器推播 還沒有可用的瀏覽器，收不到通知/).waitFor()
    await shot('settings')
    await where.getByLabel('Telegram').check()
    await settled({...all, channels: ['browser', 'telegram']})
    await wait.selectOption({label: '每次都通知'})
    await settled({...all, channels: ['browser', 'telegram'], min_seconds: 0})
    await panel.getByText('已儲存。').waitFor()
    for (const name of [/快速選股/, /策略回測/, /Pine 腳本通知/]) await tasks.getByLabel(name).uncheck()
    await panel.getByText('目前不會通知任何任務。').or(panel.getByText('已儲存。')).first().waitFor()
    await settled({kinds: [], channels: ['browser', 'telegram'], min_seconds: 0})
    assert.equal(await wait.isDisabled(), true)
    // A change the server refuses goes back, and says so.
    await page.route('**/api/v1/notify/tasks', route => route.request().method() === 'PUT' ? route.fulfill({status: 500, json: {error: '資料庫忙碌'}}) : route.continue())
    await tasks.getByLabel(/快速選股/).click()
    await panel.getByText(/沒有儲存：/).waitFor()
    assert.equal(await tasks.getByLabel(/快速選股/).isChecked(), false)
    await page.unroute('**/api/v1/notify/tasks')
    for (const name of [/Pine 腳本通知/, /快速選股/, /策略回測/]) await tasks.getByLabel(name).check()
    await where.getByLabel('Telegram').uncheck()
    await wait.selectOption('30')
    await settled(all)
    await page.reload()
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('任務完成')).click()
    await panel.waitFor()
    assert.equal(await wait.inputValue(), '30')

    // Every task of the member that ended is told about; the peer's is not.
    const before = (await get('/notify/deliveries')).items.length
    assert.equal((await page.request.post(base + '/__qa/tasks')).status(), 204)
    const items = (await get('/notify/deliveries')).items
    const told = items.slice(0, items.length - before)
    const of = kind => told.find(d => d.task?.kind === kind)
    assert.ok(told.every(d => d.task), JSON.stringify(told))
    const screening = of('screening'), backtest = of('backtest'), pine = of('pine_notify')
    assert.match(screening.title, /^快速選股完成：/)
    assert.match(screening.body, /^\d\d\/\d\d 符合 2 檔（共 3 檔）：.*，用時 1 分 35 秒。$/)
    assert.match(backtest.title, /^策略回測(?:沒有)?完成：驗收.* 第 1 版$/)
    assert.equal(pine.title, '腳本通知完成：驗收腳本通知')
    assert.match(pine.body, /符合 75 檔（共 1,995 檔），用時 1 分 35 秒。$/)

    // A clicked notification's link goes straight to the result, and is read.
    await page.goto(base + '/?notify_delivery=' + screening.id)
    await page.getByRole('tab', {name: /選股結果|執行結果/}).or(page.locator('.screen-results, .screener-results')).first().waitFor({timeout: 15000}).catch(() => {})
    await page.waitForFunction(run => new URLSearchParams(location.search).get('screen_run') === String(run) && !location.search.includes('notify_delivery'), screening.task.run)
    await page.getByText('驗收台積').first().waitFor()
    assert.ok((await get('/notify/deliveries/' + screening.id)).read_at)
    await shot('screening')

    await page.goto(base + '/?notify_delivery=' + backtest.id)
    await page.getByText(/驗收.*回測/).first().waitFor()
    await page.waitForFunction(() => !location.search.includes('notify_delivery'))
    assert.ok((await get('/notify/deliveries/' + backtest.id)).read_at)
    await shot('backtest')

    // 通知歷史 (the top bar) opens the same.
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    const drawer = page.getByRole('dialog').or(page.locator('.notify-drawer')).first()
    await drawer.getByText('腳本通知完成：驗收腳本通知').first().waitFor()
    await shot('drawer')
    assert.match(await drawer.innerText(), /Pine 腳本通知完成 · 送達/)
    await drawer.getByText('腳本通知完成：驗收腳本通知').first().click()
    await page.getByText(/75/).first().waitFor()
    await page.getByRole('heading', {name: /腳本通知/}).first().waitFor()
    assert.equal(await page.locator('.notify-drawer').count(), 0)
    await shot('pine')

    // 通知紀錄 lists them with 看結果.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('通知紀錄')).click()
    const row = page.getByRole('region', {name: '通知紀錄'}).locator('tbody tr').filter({hasText: screening.title}).first()
    assert.match(await row.innerText(), /快速選股完成\s/)
    await shot('history')
    await row.getByRole('button', exact('看結果')).click()
    await page.getByText('驗收台積').first().waitFor()
    assert.equal(new URL(page.url()).searchParams.get('screen_run'), String(screening.task.run))

    // The other checks on this fixture start from nothing unread.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    await page.getByRole('button', exact('全部標為已讀')).click()
    await page.getByText(/全部已讀/).first().waitFor()
    await page.keyboard.press('Escape')

    // A phone: the choices stack, nothing runs off the side.
    await page.setViewportSize({width: 390, height: 844})
    await page.getByRole('tab', exact('任務完成')).click()
    await panel.waitFor()
    await shot('phone')
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert.ok(wide <= 0, 'page is wider than the phone by ' + wide)
    assert.deepEqual(errors, [])
    console.log('notify-tasks: ok')
  } catch (e) {
    await shot('failed')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
