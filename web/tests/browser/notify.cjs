// 通知設定 against TestSitePreview: a rule from a preset, the message preview,
// this browser registered for push, a test push, the service worker showing a
// push and opening its delivery when clicked, and the delivery's record.
// The browser's push subscription is a stand-in (no push service is asked);
// the server's push to it fails, which the page reports.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/notify.cjs
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const base = 'http://127.0.0.1:8081'
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  await context.grantPermissions(['notifications'], {origin: base})
  // A browser subscription whose keys are real P-256 / 16-byte values.
  const ecdh = crypto.createECDH('prime256v1')
  const p256dh = ecdh.generateKeys().toString('base64url'), auth = crypto.randomBytes(16).toString('base64url')
  await context.addInitScript(({p256dh, auth}) => {
    if (!('PushManager' in self)) return
    let current = null
    const make = options => ({endpoint: 'https://push.invalid/qa-browser', options, toJSON: () => ({endpoint: 'https://push.invalid/qa-browser', keys: {p256dh, auth}}),
      unsubscribe: async () => { current = null; return true }})
    PushManager.prototype.subscribe = async function (options) { current = make(options); return current }
    PushManager.prototype.getSubscription = async function () { return current }
  }, {p256dh, auth})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const toast = () => page.locator('.toast').innerText()
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('通知設定')).first().click()
    const editor = page.getByRole('region', {name: '通知規則設定'})

    // A member without a rule starts at the ready ones (notify-templates.cjs).
    const ready = page.getByRole('region', {name: '範本規則'})
    await ready.or(editor).first().waitFor()

    // A new rule starts from the Bollinger breakout, with a preview of its message.
    await page.getByRole('button', exact('＋新增規則')).click()
    assert.match(await editor.innerText(), /收盤價/)
    const preview = page.getByLabel('通知預覽')
    assert.match(await preview.innerText(), /新的通知規則\n10:12 新符合 3 檔：2330 台積電、2317 鴻海、2454 聯發科/)
    await page.getByRole('button', {name: /^範本規則/}).click()
    await ready.locator('[data-template="jump5"]').getByRole('button', exact('先調整')).click()
    assert.equal(await editor.getByLabel('規則名稱').inputValue(), '急漲超過 5%')
    await editor.getByLabel('規則名稱').fill('漲幅超過 5%')
    await editor.getByLabel('掃描頻率').selectOption('15')
    assert.match(await editor.innerText(), /每個交易日掃描 19 次：09:00、09:15、09:30、09:45…13:30/)
    // An unknown placeholder keeps it from being saved.
    const body = editor.getByLabel('通知內容')
    await body.fill('{股價}')
    // Said in red under the field and above the buttons; saving leads to it.
    await editor.locator('.save-problem').getByText('通知內容的「{股價}」不是可用的代入欄位').waitFor()
    assert.equal(await body.getAttribute('aria-invalid'), 'true')
    const saved = (await page.evaluate(async () => (await (await fetch('/api/v1/notify/rules')).json()).items.length))
    await editor.getByRole('button', exact('建立規則')).click()
    await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA')
    assert.equal(await page.evaluate(async () => (await (await fetch('/api/v1/notify/rules')).json()).items.length), saved)
    await editor.locator('.field-problem').getByRole('button', exact('拿掉大括號')).click()
    assert.equal(await body.inputValue(), '股價')
    assert.equal(await editor.locator('.save-problem').count(), 0)
    await body.fill('')
    await page.getByLabel('插入到內容').getByRole('button', exact('{時間}')).click()
    await body.type(' 急漲：')
    await page.getByLabel('插入到內容').getByRole('button', exact('{名單}')).click()
    assert.equal(await body.inputValue(), '{時間} 急漲：{名單}')
    assert.match(await preview.innerText(), /10:12 急漲：2330 台積電、2317 鴻海、2454 聯發科/)
    await editor.getByRole('button', exact('建立並啟用')).click()
    await page.locator('.toast').waitFor()
    assert.match(await toast(), /已儲存並啟用/)
    assert.match(await page.locator('.strategy-list').innerText(), /漲幅超過 5%\n已啟用 · 每 15 分/)
    assert.match(await page.locator('.strategy-list').innerText(), /已啟用 \d／5 條/)

    // This browser takes the pushes.
    await page.getByRole('tab', exact('通知方式')).click()
    const devices = page.getByRole('region', {name: '瀏覽器推播'})
    await devices.getByText('這個瀏覽器還沒有啟用通知。').waitFor()
    await devices.getByRole('button', exact('在這個瀏覽器啟用通知')).click()
    await devices.getByText('這個瀏覽器已啟用通知。').waitFor()
    const row = devices.locator('li[data-device]').first()
    assert.match(await row.innerText(), /Chrome\s*（這個瀏覽器）/)
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/'))?.active?.scriptURL), base + '/notify-sw.js')
    // 通知測試 sits under the browser it tests (no tab of its own): the
    // stand-in endpoint does not exist, so the push service step fails and
    // says why; the steps after it wait for it.
    await page.waitForFunction(() => /按下方「開始測試」/.test(document.querySelector('.toast')?.textContent || ''))
    assert.equal(await page.getByRole('tab', exact('通知測試')).count(), 0)
    const check = devices.getByRole('region', {name: '通知測試'})
    const steps = () => check.locator('ol.notify-test-steps > .notify-test-step').evaluateAll(ls => ls.map(l => l.dataset.state))
    const stepState = (n, state) => page.waitForFunction(([n, state]) => document.querySelectorAll('ol.notify-test-steps > .notify-test-step')[n]?.dataset.state === state, [n, state])
    await stepState(2, 'ok')
    assert.deepEqual(await steps(), ['ok', 'ok', 'ok', 'todo', 'todo', 'todo'])
    await check.getByRole('button', exact('開始測試')).click()
    await stepState(3, 'fail')
    assert.deepEqual(await steps(), ['ok', 'ok', 'ok', 'fail', 'todo', 'todo'])
    assert.match(await check.locator('ol.notify-test-steps > .notify-test-step').nth(3).innerText(), /推播服務沒有收下：/)
    await devices.getByText(/最近 1 次失敗/).waitFor()

    // The service worker shows a push and, clicked, opens its delivery.
    const delivery = await page.evaluate(async () => (await (await fetch('/api/v1/notify/deliveries')).json()).items[0].id)
    const worker = context.serviceWorkers().find(w => w.url().endsWith('/notify-sw.js')) || await context.waitForEvent('serviceworker')
    const shown = await worker.evaluate(async id => {
      try { self.dispatchEvent(new PushEvent('push', {data: JSON.stringify({title: '漲幅超過 5%', body: '10:00 急漲：2330 台積電', url: '/?notify_delivery=' + id, tag: 'notify-rule-1'})})) } catch {}
      for (let i = 0; i < 50; i++) {
        const found = await self.registration.getNotifications()
        if (found.length) return found.map(n => ({title: n.title, body: n.body, tag: n.tag, url: n.data.url}))
        await new Promise(r => setTimeout(r, 100))
      }
      return []
    }, delivery)
    assert.deepEqual(shown, [{title: '漲幅超過 5%', body: '10:00 急漲：2330 台積電', tag: 'notify-rule-1', url: '/?notify_delivery=' + delivery}])
    await page.getByRole('tab', exact('通知規則')).click()
    await worker.evaluate(async () => {
      const [n] = await self.registration.getNotifications()
      try { self.dispatchEvent(new NotificationEvent('notificationclick', {notification: n})) } catch {}
    })
    const history = page.getByRole('region', {name: '通知紀錄'})
    await history.getByLabel('通知內容').waitFor()
    assert.equal(await page.getByRole('tab', exact('通知紀錄')).getAttribute('aria-selected'), 'true')
    assert.match(page.url(), new RegExp('notify_delivery=' + delivery))
    assert.match(await history.getByLabel('通知內容').innerText(), /^測試通知\n+通知設定已可推播到這個瀏覽器/)
    assert.match(await history.locator('tbody tr').first().innerText(), /測試通知[\s\S]*0／1/)

    // 通知測試 to the end: the push service takes it (stood in for here), the
    // service worker says it arrived, and the member tells whether Windows showed it.
    const mine = await page.evaluate(async () => (await (await fetch('/api/v1/notify/subscriptions')).json()).items[0].id)
    const fake = 900000 + delivery
    await page.route('**/api/v1/notify/test', route => route.fulfill({json: {id: fake, rule_id: null, rule_name: '測試通知', date: '', data_at: null,
      title: '測試通知', body: '', count: 0, sent: 1, failed: 0, created_at: new Date().toISOString(), results: [{subscription: mine, label: 'Chrome', ok: true, status: 201}]}}))
    const arrive = () => worker.evaluate(id => {
      try { self.dispatchEvent(new PushEvent('push', {data: JSON.stringify({title: '測試通知', body: '通知設定已可推播', url: '/?notify_delivery=' + id, tag: 'notify-test', delivery: id})})) } catch {}
    }, fake)
    await page.getByRole('tab', exact('通知方式')).click()
    await stepState(2, 'ok')
    await check.getByRole('button', exact('開始測試')).click()
    await stepState(4, 'wait')
    await arrive()
    await check.getByRole('group', {name: 'Windows 是否顯示通知'}).waitFor()
    assert.deepEqual(await steps(), ['ok', 'ok', 'ok', 'ok', 'ok', 'todo'])
    await check.getByRole('button', exact('沒看到')).click()
    assert.equal((await steps())[5], 'fail')
    assert.match(await check.locator('ol.notify-test-steps > .notify-test-step').nth(5).innerText(), /Windows 設定 › 系統 › 通知/)
    await check.getByRole('button', exact('重新測試')).click()
    await stepState(4, 'wait')
    await arrive()
    await check.getByRole('button', exact('有看到')).click()
    assert.deepEqual(await steps(), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'])
    await check.getByText(/^通知正常/).waitFor()
    await page.unroute('**/api/v1/notify/test')

    // The top bar's speaker opens 通知歷史 on the right; a push opens its list.
    const bell = page.locator('.topbar').getByRole('button', {name: /^通知歷史/})
    await bell.click()
    const drawer = page.getByRole('dialog', {name: '通知歷史'})
    await drawer.waitFor()
    assert.equal(await bell.getAttribute('aria-expanded'), 'true')
    const pushes = drawer.getByRole('list', {name: '最近的通知'}).locator('li')
    await pushes.first().waitFor()
    assert.match(await pushes.first().innerText(), /測試通知[\s\S]*送達 0／1 個裝置/)
    // 通知歷史 counts what has not been read (user, 2026-12-21): the push
    // opened from its notification above is read already.
    assert.match(await drawer.locator('.notify-drawer-summary').innerText(), /全部已讀/)
    assert.equal(await drawer.getByRole('button', exact('全部標為已讀')).isDisabled(), true)
    await page.keyboard.press('Escape')
    await drawer.waitFor({state: 'detached'})
    // A new push is unread until 全部標為已讀; the top bar's count follows.
    await check.getByRole('button', exact('重新測試')).click()
    await stepState(3, 'fail')
    await bell.click()
    await drawer.waitFor()
    await drawer.locator('.notify-drawer-summary', {hasText: '1 則未讀'}).waitFor()
    assert.equal(await pushes.first().getAttribute('class'), 'unread')
    assert.equal(await pushes.first().getByRole('img', exact('未讀')).count(), 1)
    await page.waitForFunction(() => /1 則未讀/.test(document.querySelector('.notify-bell')?.getAttribute('aria-label') || ''), null, {timeout: 70000})
    assert.equal(await page.locator('.notify-bell-count').innerText(), '1')
    await drawer.getByRole('button', exact('全部標為已讀')).click()
    await drawer.locator('.notify-drawer-summary', {hasText: '全部已讀'}).waitFor()
    assert.equal(await pushes.first().getAttribute('class'), null)
    await page.waitForFunction(() => !document.querySelector('.notify-bell-count'))
    assert.equal(await bell.getAttribute('aria-label'), '通知歷史')
    await page.keyboard.press('Escape')
    await drawer.waitFor({state: 'detached'})
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('notify-bell')), true)
    await page.getByRole('button', exact('快速選股')).first().click()
    await bell.click()
    // The push opened from its notification, now behind the newer one.
    await pushes.nth(1).getByRole('button').click()
    await drawer.waitFor({state: 'detached'})
    await history.getByLabel('通知內容').waitFor()
    assert.equal(await page.getByRole('tab', exact('通知紀錄')).getAttribute('aria-selected'), 'true')
    assert.match(page.url(), new RegExp('notify_delivery=' + delivery))

    // Leaving the page drops the delivery from the address.
    await page.getByRole('button', exact('快速選股')).first().click()
    assert.doesNotMatch(page.url(), /notify_delivery/)
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('通知方式')).click()
    await devices.getByRole('button', exact('移除')).first().click()
    await page.getByRole('dialog').getByRole('button', exact('移除')).click()
    await devices.getByText('還沒有登記的裝置。').waitFor()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({delivery, shown}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
