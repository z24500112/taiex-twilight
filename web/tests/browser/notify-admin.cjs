// 通知管理 (user, 2026-12-26) against TestSitePreview, whose members are bound
// in every state (layout_preview_test.go): the cards and filters, a member's
// bindings, stopping one and taking it back, the member's own page saying so,
// a test, and the records with their filters. Serve the fixture first:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$'
// ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/notify-admin.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const dialog = page.getByRole('dialog')
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    // The menu's groups are closed at first; each click may open another.
    const menu = async label => {
      for (let i = 0; i < 6; i++) {
        const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
        if (!await group.count()) break
        await group.click().catch(() => {})
      }
      await page.locator('aside.sidebar').getByRole('button', exact(label)).first().click()
    }
    const discord = await (await page.request.get(base + '/__qa/discord')).text()
    // The administrator's own webhook, to stop and to test; one a run before left goes first.
    await menu('通知設定')
    await page.getByRole('tab', exact('通知方式')).click()
    await page.getByRole('tablist', {name: '通知方式'}).getByRole('tab', exact('Discord')).click()
    const own = page.getByRole('region', {name: 'Discord'})
    await own.waitFor(); await page.waitForTimeout(400)
    for (let n = await own.locator('li[data-channel]').count(); n > 0; n--) {
      await own.locator('li[data-channel]').first().getByRole('button', exact('移除')).click()
      await dialog.getByRole('button', exact('移除')).click()
      await page.waitForFunction(n => document.querySelectorAll('li[data-channel]').length === n - 1, n)
    }
    await own.getByLabel('Webhook 網址').fill(discord + '/api/webhooks/123456789012345678/' + 'H'.repeat(68))
    await own.getByRole('button', exact('加入 Discord 頻道')).click()
    await own.locator('li[data-channel]').waitFor()

    // 通知管理 stands under 會員管理: three tabs, a card for each way.
    await menu('通知管理')
    const tabs = page.getByRole('tablist', {name: '通知管理'})
    await tabs.waitFor()
    assert.deepEqual(await tabs.getByRole('tab').allInnerTexts(), ['綁定狀態', '通知紀錄', '網站機器人'])
    const cards = page.getByRole('group', {name: '通知方式'}), members = page.locator('tr[data-member]')
    await members.first().waitFor()
    assert.match(await cards.getByRole('button', {name: /Telegram/}).innerText(), /1 位會員，共 2 個[\s\S]*1 個可用、1 個系統停用/)
    assert.match(await cards.getByRole('button', {name: /瀏覽器推播/}).innerText(), /1 個可用、1 個最近失敗/)
    const all = await members.count()
    await cards.getByRole('button', {name: /Telegram/}).click()
    await page.waitForFunction(() => document.querySelectorAll('tr[data-member]').length === 1)
    assert.equal(await members.getAttribute('data-member'), 'peer_trader')
    await cards.getByRole('button', {name: /Telegram/}).click()
    await page.waitForFunction(n => document.querySelectorAll('tr[data-member]').length === n, all)
    await page.getByLabel('顯示').selectOption('none')
    await page.waitForFunction(() => document.querySelector('tr[data-member="preview_peer"]') && !document.querySelector('tr[data-member="peer_trader"]'))
    assert.match(await members.first().innerText(), /未綁定/)
    await page.getByLabel('顯示').selectOption('')
    await page.waitForFunction(n => document.querySelectorAll('tr[data-member]').length === n, all)
    await page.getByLabel('搜尋會員').fill('同好')
    await page.waitForFunction(() => document.querySelectorAll('tr[data-member]').length === 1)

    // The member's five bindings, each with its state and why.
    await members.getByRole('button', exact('查看')).click()
    const rows = page.locator('li[data-binding]')
    await rows.nth(4).waitFor()
    assert.deepEqual(await rows.evaluateAll(all => all.map(r => r.dataset.state)), ['ok', 'failing', 'ok', 'off', 'stopped'])
    assert.match(await rows.nth(3).innerText(), /原因：這個聊天室封鎖了機器人/)
    assert.equal(await rows.nth(4).getByRole('button', exact('送測試訊息')).isDisabled(), true)
    await shot('bindings')

    // Stopping the administrator's own webhook, which its own page then says.
    await page.getByLabel('搜尋會員').fill('')
    await page.waitForFunction(n => document.querySelectorAll('tr[data-member]').length === n, all)
    const mine = page.locator('tr[data-member]', {has: page.locator('td:nth-child(4) .badge')}).filter({hasNotText: 'peer_trader'})
    await mine.getByRole('button', exact('查看')).click()
    const hook = page.locator('li[data-binding^="discord"]')
    await hook.getByRole('button', exact('停用')).click()
    await dialog.filter({hasText: /本人也不能自行恢復/}).getByRole('button', exact('停用')).click()
    await page.waitForFunction(() => document.querySelector('li[data-binding^="discord"]')?.dataset.state === 'stopped')
    await menu('通知設定')
    await page.getByRole('tab', exact('通知方式')).click()
    await page.getByRole('tablist', {name: '通知方式'}).getByRole('tab', exact('Discord')).click()
    await own.getByText('管理員停用了這裡的通知，要恢復請聯絡管理員。').waitFor()
    assert.equal(await own.getByRole('button', exact('送測試訊息')).isDisabled(), true)

    // Taken back and tested: it says what came of it, and the record is there.
    await menu('通知管理')
    await mine.getByRole('button', exact('查看')).click()
    await hook.getByRole('button', exact('恢復')).click()
    await page.waitForFunction(() => document.querySelector('li[data-binding^="discord"]')?.dataset.state === 'new')
    await hook.getByRole('button', exact('送測試訊息')).click()
    await dialog.filter({hasText: /會真的收到一則測試通知/}).getByRole('button', exact('送出')).click()
    await hook.getByText('測試訊息已送出，請向會員確認有沒有收到。').waitFor()
    await page.getByRole('button', exact('看這位會員的通知紀錄')).click()
    const records = page.locator('tr[data-record]')
    const asked = label => page.getByRole('region', {name: '全部會員的通知紀錄'}).getByLabel(label)
    await records.first().waitFor()
    assert.match(await records.first().innerText(), /管理員測試通知[\s\S]*Discord[\s\S]*送達 1／1/)

    // Everybody's records, a page at a time, and each filter.
    await page.getByRole('button', exact('清除篩選')).click()
    await page.waitForFunction(() => document.querySelectorAll('tr[data-record]').length === 50)
    const total = async () => Number(/共 (\d+) 則/.exec(await page.locator('.pagination').innerText())[1])
    const until = async want => page.waitForFunction(n => document.querySelector('.pagination')?.textContent.includes(`共 ${n} 則`), want)
    const everything = await total()
    await page.getByRole('button', exact('下一頁')).click()
    await page.waitForFunction(n => document.querySelectorAll('tr[data-record]').length === n - 50, everything)
    await asked('送達方式').selectOption('mail'); await until(2)
    assert.deepEqual(await records.locator('.badge').allInnerTexts(), ['已寄出', '寄信失敗'])
    await records.nth(1).getByRole('button', exact('查看')).click()
    await page.getByText('信件沒有寄出：連不上寄信主機：逾時').waitFor()
    await page.getByRole('button', exact('清除篩選')).click(); await until(everything)
    await asked('結果').selectOption('partial'); await until(15)
    await asked('結果').selectOption('')
    await asked('來源').selectOption('rule'); await until(19)
    await asked('關鍵字').fill('沒有這個字'); await page.getByText('沒有符合的紀錄。').waitFor()
    await asked('關鍵字').fill('台積電'); await until(19)
    await records.first().getByRole('button', exact('查看')).click()
    await page.locator('.notify-detail').getByRole('button', exact('2330')).waitFor()
    await shot('records')
    await tabs.getByRole('tab', exact('網站機器人')).click()
    await page.getByRole('region', {name: '網站機器人'}).getByLabel('機器人權杖').waitFor()
    await shot('bot')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ok: true, everything}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
