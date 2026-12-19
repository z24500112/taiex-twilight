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
    await editor.waitFor()

    // A new rule starts from the Bollinger breakout, with a preview of its message.
    await page.getByRole('button', exact('＋新增規則')).click()
    assert.match(await editor.innerText(), /收盤價/)
    const preview = page.getByLabel('通知預覽')
    assert.match(await preview.innerText(), /新的通知規則\n10:12 新符合 3 檔：2330 台積電、2317 鴻海、2454 聯發科/)
    await page.getByLabel('範例條件').selectOption({label: '漲幅超過 5%'})
    assert.equal(await editor.getByLabel('規則名稱').inputValue(), '漲幅超過 5%')
    await editor.getByLabel('掃描頻率').selectOption('15')
    assert.match(await editor.innerText(), /每個交易日掃描 19 次：09:00、09:15、09:30、09:45…13:30/)
    // An unknown placeholder keeps it from being saved.
    const body = editor.getByLabel('通知內容')
    await body.fill('{股價}')
    assert.equal(await editor.getByRole('button', exact('建立規則')).isDisabled(), true)
    assert.match(await editor.innerText(), /通知內容的「\{股價\}」不是可用的代入欄位/)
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
    await page.getByRole('tab', exact('這個瀏覽器與裝置')).click()
    const devices = page.getByRole('region', {name: '這個瀏覽器與裝置'})
    await devices.getByText('這個瀏覽器還沒有啟用通知。').waitFor()
    await devices.getByRole('button', exact('在這個瀏覽器啟用通知')).click()
    await devices.getByText('這個瀏覽器已啟用通知。').waitFor()
    const row = devices.locator('tbody tr').first()
    assert.match(await row.innerText(), /Chrome\s*（這個瀏覽器）/)
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/'))?.active?.scriptURL), base + '/notify-sw.js')
    // The stand-in endpoint does not exist: the server says the push failed.
    await page.locator('.toast').waitFor()
    await devices.getByRole('button', exact('傳送測試通知')).click()
    await page.waitForFunction(() => /測試通知送出 0 個裝置、失敗 1 個/.test(document.querySelector('.toast')?.textContent || ''))
    await devices.getByText(/最近 1 次送出失敗/).waitFor()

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

    // Leaving the page drops the delivery from the address.
    await page.getByRole('button', exact('快速選股')).first().click()
    assert.doesNotMatch(page.url(), /notify_delivery/)
    await page.getByRole('button', exact('通知設定')).first().click()
    await page.getByRole('tab', exact('這個瀏覽器與裝置')).click()
    await devices.getByRole('button', exact('移除')).first().click()
    await page.getByRole('dialog').getByRole('button', exact('移除')).click()
    await devices.getByText('還沒有登記的裝置。').waitFor()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({delivery, shown}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
