// 自動選股通知 (user, 2026-12-23) against TestSitePreview: the 選股範本's
// switch under 日期, what it says of the day, and the two notifications of a
// day, each leading to its page; on a phone and in the light theme as well.
// Serve the fixture as for notify-tasks.cjs, then
// node tests/browser/screening-auto.cjs [screenshot dir]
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
  const shot = async (name, fullPage = false) => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage}) } }
  const get = url => page.evaluate(async url => (await fetch('/api/v1' + url)).json(), url)
  const evening = async (query = '') => assert.equal((await page.request.post(base + '/__qa/auto' + query, {timeout: 60000})).status(), 204)
  const shown = selector => page.waitForFunction(selector => { const box = document.querySelector(selector)?.getBoundingClientRect(); return box && box.top >= 0 && box.top < 200 }, selector, {timeout: 15000})
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('快速選股')).first().click()
    const auto = page.getByRole('region', {name: '自動選股通知'}), editor = page.locator('.screener-editor'), list = page.locator('.strategy-list').first()
    // Nothing to turn on until the conditions are a template.
    await page.getByRole('button', exact('＋新增選股範本')).click()
    await auto.getByText(/先按上方「保存範本」/).waitFor()
    assert.equal(await auto.getByRole('switch').count(), 0)
    // Any other day is not its business.
    await editor.getByLabel('日期模式').selectOption('single')
    assert.equal(await auto.count(), 0)
    await editor.getByLabel('日期模式').selectOption('latest')
    await editor.getByLabel('範本名稱').fill('驗收自動選股')
    await editor.getByRole('button', exact('保存範本')).click()
    const toggle = auto.getByRole('switch')
    await toggle.waitFor()
    await auto.getByText(/等這些資料到齊：日行情/).waitFor()
    assert.equal(await toggle.isChecked(), false)
    await shot('off')

    await toggle.click()
    await auto.getByText('已開啟，設定已儲存。').waitFor()
    assert.equal(await toggle.isChecked(), true)
    await list.getByRole('button', {name: /驗收自動選股.*自動/}).waitFor()
    const id = (await get('/screeners')).items.find(s => s.name === '驗收自動選股').id
    const where = auto.getByRole('group', {name: '自動選股通知送到哪裡'})
    // The one place left cannot be taken away; one more can be added.
    assert.equal(await where.getByLabel('瀏覽器推播').isDisabled(), true)
    await auto.getByText(/瀏覽器推播不能附檔案/).waitFor()
    await where.getByLabel('Telegram').check()
    await page.waitForFunction(async id => (await (await fetch(`/api/v1/screeners/${id}/auto`)).json()).channels.includes('telegram'), id)
    // A change of the template not saved yet, and another day in the editor.
    await editor.getByLabel('範本名稱').fill('驗收自動選股二')
    await auto.getByText(/自動選股用的是已保存的內容/).waitFor()
    await editor.getByLabel('範本名稱').fill('驗收自動選股')
    await auto.getByText(/自動選股用的是已保存的內容/).waitFor({state: 'detached'})
    await editor.getByLabel('日期模式').selectOption('recent')
    await auto.getByText(/已開啟自動選股，每天會用「最新正式資料日」執行/).waitFor()
    await editor.getByLabel('日期模式').selectOption('latest')
    await shot('on')
    // A refusal says so and changes nothing.
    await page.route('**/auto', route => route.request().method() === 'PUT' ? route.fulfill({status: 409, json: {error: '最多 5 個範本自動選股，請先關閉不用的'}}) : route.continue())
    await toggle.click()
    await auto.getByText(/沒有儲存：最多 5 個範本/).waitFor()
    assert.equal(await toggle.isChecked(), true)
    await page.unroute('**/auto')

    // The evening: told when it starts and when it is done.
    const before = (await get('/notify/deliveries')).items.length
    await evening()
    let told = (await get('/notify/deliveries')).items
    told = told.slice(0, told.length - before).filter(d => /驗收自動選股/.test(d.title))
    assert.deepEqual(told.map(d => d.title), ['選股完成：驗收自動選股', '開始選股：驗收自動選股'])
    assert.match(told[1].body, /^\d\d\/\d\d 的資料已更新完畢（日行情.*），共 \d+ 檔。$/)
    assert.match(told[0].body, /^\d\d\/\d\d 符合 \d+ 檔（共 \d+ 檔）/)
    await page.reload()
    await page.getByRole('button', exact('快速選股')).first().click()
    await list.getByRole('button', {name: /驗收自動選股.*自動/}).click()
    await auto.getByText(/已自動選股，符合 \d+ 檔。/).waitFor()
    await auto.getByRole('button', exact('看結果')).click()
    await shown('.screening-result')
    await page.locator('.screening-history').getByText('自動選股', {exact: true}).first().waitFor()

    // 通知歷史 says what each opens, and goes there.
    await page.locator('.topbar').getByRole('button', {name: /通知歷史/}).click()
    const drawer = page.locator('.notify-drawer')
    const started = drawer.locator('li').filter({hasText: '開始選股：驗收自動選股'}).first()
    assert.match(await started.innerText(), /自動選股開始/)
    assert.match(await started.innerText(), /看進度 ›/)
    await shot('drawer')
    await drawer.locator('li').filter({hasText: '選股完成：驗收自動選股'}).first().getByRole('button').click()
    await shown('.screening-result')
    await page.getByText(/選股結果 #/).first().waitFor()
    await shot('result')

    // The morning after without the data: why, and the template to look at.
    await page.request.post(base + '/__qa/auto?late=1&missing=1')
    const skipped = (await get('/notify/deliveries')).items.find(d => d.title === '沒有自動選股：驗收自動選股')
    assert.match(skipped.body, /到隔天 08:30 還沒有到齊，所以沒有執行：日行情 0／\d+ 檔/)
    await page.goto(base + '/?notify_delivery=' + skipped.id)
    await page.waitForFunction(() => document.querySelector('.screener-name input')?.value === '驗收自動選股')
    await auto.getByText(/沒有執行：資料到隔天 08:30 還沒有到齊/).waitFor()
    await shot('skipped')

    // 任務通知 lists it and leads to it.
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('任務通知')).click()
    const card = page.getByRole('article', exact('自動選股'))
    await card.getByText('驗收自動選股').waitFor()
    await card.locator('li').filter({hasText: '驗收自動選股'}).getByRole('button', exact('設定')).click()
    await page.waitForFunction(() => document.querySelector('.screener-name input')?.value === '驗收自動選股')

    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
      await page.setViewportSize({width: 390, height: 844})
      await auto.scrollIntoViewIfNeeded()
      await shot('phone-' + theme)
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      assert.ok(wide <= 0, 'page is wider than the phone by ' + wide)
      await page.setViewportSize({width: 1440, height: 1000})
      await auto.scrollIntoViewIfNeeded()
      await shot('desk-' + theme)
    }
    await toggle.click()
    await auto.getByText('已關閉。').waitFor()
    assert.equal(await list.getByRole('button', {name: /驗收自動選股.*自動/}).count(), 0)
    assert.deepEqual(errors, [])
    console.log('screening-auto: ok')
  } catch (e) {
    await shot('failed', true)
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
