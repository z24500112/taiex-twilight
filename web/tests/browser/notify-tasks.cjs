// 任務通知 (user, 2026-12-23) against TestSitePreview: 通知設定's 任務通知
// tab keeps each change of each kind of task, the fixture's finished 快速選股, 策略回測 and Pine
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
  // The result is where the member looks: right under the top bar.
  const shown = async selector => {
    await page.waitForFunction(selector => { const box = document.querySelector(selector)?.getBoundingClientRect(); return box && box.top >= 0 && box.top < 200 }, selector, {timeout: 15000})
    const top = await page.locator(selector).evaluate(el => [el.getBoundingClientRect().top, document.querySelector('.topbar').getBoundingClientRect().bottom])
    assert.ok(top[0] >= top[1] - 1, 'under the top bar: ' + top)
  }
  // The choice of a kind as the server keeps it.
  const kept = async (kind, want) => { let now; for (let i = 0; i < 50; i++) { now = (await get('/notify/tasks')).tasks[kind]; if (JSON.stringify(now) === JSON.stringify({...want, flow_measure: 'inst', flow_days: 3})) return; await page.waitForTimeout(100) } assert.deepEqual(now, {...want, flow_measure: 'inst', flow_days: 3}) }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // What holds before a choice, then each change kept at once.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('任務通知')).click()
    const panel = page.getByRole('region', {name: '任務通知'})
    await panel.waitFor()
    const card = name => panel.getByRole('article', exact(name))
    const plain = {start: false, end: true, channels: ['browser'], min_seconds: 30, watch_only: false}
    for (const [kind, name] of [['screening', '快速選股'], ['backtest', '策略回測'], ['pine_notify', 'Pine 腳本通知']]) {
      await kept(kind, plain)
      assert.equal(await card(name).getByLabel('開始時通知').isChecked(), false)
      assert.equal(await card(name).getByLabel('完成或中斷時通知').isChecked(), true)
      assert.equal(await card(name).getByRole('combobox').inputValue(), '30')
      // The one place left cannot be taken away.
      assert.equal(await card(name).getByLabel('瀏覽器推播').isDisabled(), true)
    }
    // 處置股推論 is asked for.
    const watch = card('處置股推論')
    await kept('disposition', {...plain, end: false})
    await watch.getByText('未開啟').waitFor()
    assert.equal(await watch.getByRole('group').count(), 0)
    if (!(await get('/notify/subscriptions')).items.some(d => !d.disabled_at)) await card('策略回測').getByText(/瀏覽器推播 還沒有可用的瀏覽器，收不到通知/).waitFor()
    await shot('settings')
    await card('策略回測').getByLabel('開始時通知').check()
    await card('策略回測').getByLabel('Telegram').check()
    await card('策略回測').getByRole('combobox').selectOption({label: '每次都通知'})
    await kept('backtest', {...plain, start: true, channels: ['browser', 'telegram'], min_seconds: 0})
    await card('策略回測').getByText('已儲存。').waitFor()
    await kept('screening', plain) // each on its own
    await watch.getByLabel('推論出來就通知').check()
    await watch.getByRole('combobox').selectOption({label: '只有我的自選股'})
    await kept('disposition', {...plain, watch_only: true})
    await shot('settings-chosen')
    await watch.getByLabel('推論出來就通知').uncheck()
    await watch.getByText('未開啟').waitFor()
    // A change the server refuses goes back, and says so.
    await page.route('**/api/v1/notify/tasks/*', route => route.request().method() === 'PUT' ? route.fulfill({status: 500, json: {error: '資料庫忙碌'}}) : route.continue())
    await card('快速選股').getByLabel('開始時通知').click()
    await card('快速選股').getByText(/沒有儲存：/).waitFor()
    assert.equal(await card('快速選股').getByLabel('開始時通知').isChecked(), false)
    await page.unroute('**/api/v1/notify/tasks/*')
    await card('策略回測').getByLabel('開始時通知').uncheck()
    await card('策略回測').getByLabel('Telegram').uncheck()
    await card('策略回測').getByRole('combobox').selectOption('30')
    await kept('backtest', plain)
    await page.reload()
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('任務通知')).click()
    await card('策略回測').waitFor()
    assert.equal(await card('策略回測').getByRole('combobox').inputValue(), '30')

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
    await shown('.screening-result')
    assert.ok((await get('/notify/deliveries/' + screening.id)).read_at)
    await shot('screening')

    await page.goto(base + '/?notify_delivery=' + backtest.id)
    await page.getByText(/驗收.*回測/).first().waitFor()
    await page.waitForFunction(() => !location.search.includes('notify_delivery'))
    await shown('.backtest-result')
    assert.ok((await get('/notify/deliveries/' + backtest.id)).read_at)
    await shot('backtest')

    // 通知歷史 (the top bar) opens the same.
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    const drawer = page.getByRole('dialog').or(page.locator('.notify-drawer')).first()
    await drawer.getByText('腳本通知完成：驗收腳本通知').first().waitFor()
    await shot('drawer')
    assert.match(await drawer.innerText(), /Pine 腳本通知完成 · (?:送達|沒有送出)/)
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
    const [file] = await Promise.all([page.waitForEvent('download'), row.getByRole('link', exact('下載 Excel')).click()])
    assert.match(file.suggestedFilename(), /^screening-.*-matched\.xlsx$/)
    await row.getByRole('button', exact('看結果')).click()
    await page.getByText('驗收台積').first().waitFor()
    await shown('.screening-result')
    // 通知歷史 from the result's own page: the same again.
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    await page.locator('.notify-drawer').getByText(screening.title).first().click()
    await shown('.screening-result')
    // The menu opens the page at its top, as before.
    await page.getByRole('button', exact('快速選股')).first().click()
    await page.locator('.screener-editor').waitFor()
    await page.waitForTimeout(800)
    assert.equal(await page.evaluate(() => scrollY), 0)
    assert.equal(new URL(page.url()).searchParams.get('screen_run'), String(screening.task.run))

    // The other checks on this fixture start from nothing unread.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    await page.getByRole('button', exact('全部標為已讀')).click()
    await page.getByText(/全部已讀/).first().waitFor()
    await page.keyboard.press('Escape')

    // A phone: the choices stack, nothing runs off the side.
    await page.setViewportSize({width: 390, height: 844})
    await page.getByRole('tab', exact('任務通知')).click()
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
