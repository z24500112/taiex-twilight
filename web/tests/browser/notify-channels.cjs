// 通知設定's Telegram and Discord (user, 2026-12-19) against TestSitePreview,
// whose Telegram and Discord are a local stand-in (layout_preview_test.go):
// the administrator sets the site's bot, a member links a chat through it,
// adds a chat of their own bot and a Discord webhook, tests each, and a rule
// picks where it sends. No token or webhook address comes back to the page.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/notify-channels.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const siteToken = '7000001:' + 'Q'.repeat(35), ownToken = '7000002:' + 'Q'.repeat(35)

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  // The link opens Telegram in a new tab: kept here instead of leaving the machine.
  await context.addInitScript(() => { window.open = url => { window.__opened = String(url); return null } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const toast = async pattern => page.waitForFunction(p => new RegExp(p).test(document.querySelector('.toast')?.textContent || ''), pattern.source)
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
    await menu('通知設定')
    await page.getByRole('tab', exact('通知方式')).click()
    // 通知方式: a card for each way, saying whether it is set up.
    const cards = page.getByRole('tablist', {name: '通知方式'})
    await cards.getByRole('tab', exact('Telegram')).click()
    const panel = page.getByRole('region', {name: 'Telegram'})
    // The site's bot is set in 通知管理 (user, 2026-12-26).
    const bot = page.getByRole('region', {name: '網站機器人'})
    const openBot = async () => {
      await menu('通知管理')
      await page.getByRole('tablist', {name: '通知管理'}).getByRole('tab', exact('網站機器人')).click()
      await bot.waitFor()
    }
    const openTelegram = async () => {
      await menu('通知設定')
      await page.getByRole('tab', exact('通知方式')).click()
      await cards.getByRole('tab', exact('Telegram')).click()
      await panel.waitFor()
    }
    const rows = panel.locator('li[data-channel]')
    const ownCard = panel.locator('.notify-option').filter({hasText: '用自己的機器人'})
    await panel.waitFor()
    assert.equal(await panel.getByLabel('機器人權杖').count(), 1)
    await page.waitForFunction(() => !document.querySelector('[role="tablist"][aria-label="通知方式"] .badge')?.textContent.includes('讀取中'))
    // A second run on the same fixture starts from nothing.
    const clear = async () => {
      await page.locator('.notify-channels li[data-channel]').or(page.locator('.notify-channels').getByText(/還沒有加入/)).first().waitFor()
      for (let n = await page.locator('li[data-channel]').count(); n > 0; n--) {
        await page.locator('li[data-channel]').first().getByRole('button', exact('移除')).click()
        await page.getByRole('dialog').getByRole('button', exact('移除')).click()
        await page.waitForFunction(n => document.querySelectorAll('li[data-channel]').length === n - 1, n)
      }
    }
    await clear()
    await cards.getByRole('tab', exact('Discord')).click()
    await page.getByRole('region', {name: 'Discord'}).waitFor()
    await clear()
    await cards.getByRole('tab', exact('Telegram')).click()
    await openBot()
    if (await bot.getByRole('button', exact('移除機器人')).count()) {
      await bot.getByRole('button', exact('移除機器人')).click()
      await page.getByRole('dialog').getByRole('button', exact('移除')).click()
      await bot.getByText('還沒有設定網站的機器人').waitFor()
    }
    await openTelegram()
    await panel.getByText('網站的 Telegram 機器人尚未設定。').waitFor()
    assert.equal(await cards.getByRole('tab', exact('Telegram')).locator('.badge').innerText(), '尚未設定')

    // The way there from 通知方式; a token of the wrong shape is caught first.
    await panel.getByRole('button', exact('前往通知管理設定')).click()
    await bot.waitFor()
    await bot.getByLabel('機器人權杖').fill('123:abc')
    await bot.getByRole('button', exact('設定機器人')).click()
    await bot.getByRole('alert').filter({hasText: /機器人權杖格式不對/}).waitFor()
    await bot.getByLabel('機器人權杖').fill(siteToken)
    await bot.getByRole('button', exact('設定機器人')).click()
    await toast(/網站機器人已設定為 @twstock_test_bot/)
    await bot.getByText('目前使用 @twstock_test_bot').waitFor()
    assert.equal(await bot.getByLabel('機器人權杖').inputValue(), '')
    await openTelegram()

    // A member links a chat: the bot opens, 開始 is pressed, the chat is listed
    // and the card counts it.
    await panel.getByRole('button', exact('連結 Telegram')).click()
    await page.waitForFunction(() => window.__opened)
    assert.match(await page.evaluate(() => window.__opened), /^https:\/\/t\.me\/twstock_test_bot\?start=[A-Za-z0-9_-]{16}$/)
    await toast(/已連結「Telegram・驗收會員」/)
    await rows.filter({hasText: 'Telegram・驗收會員'}).filter({hasText: '網站機器人'}).waitFor()
    await page.waitForFunction(() => /已啟用 1 個聊天室/.test(document.querySelector('#notify-method-telegram')?.textContent || ''))

    // The member's own bot: the chats it heard from, then one of them.
    await ownCard.getByText('設定自己的機器人').click()
    await ownCard.getByLabel('機器人權杖').fill(ownToken)
    await ownCard.getByRole('button', exact('讀取聊天室')).click()
    const chatList = ownCard.getByRole('combobox', {name: /^聊天室/})
    await chatList.waitFor()
    assert.equal(await ownCard.getByLabel('聊天室編號').inputValue(), '8888')
    assert.match(await chatList.innerText(), /會員（私人對話）/)
    await ownCard.getByRole('button', exact('加入 Telegram 聊天室')).click()
    await toast(/已加入「Telegram・會員（@twstock_test_bot）」/)
    await page.waitForFunction(() => document.querySelectorAll('li[data-channel]').length === 2)
    await shot('notify-telegram')

    // Discord: a webhook address of the wrong shape is caught, then the right one.
    await cards.getByRole('tab', exact('Discord')).click()
    const discordPanel = page.getByRole('region', {name: 'Discord'})
    const hook = discordPanel.getByLabel('Webhook 網址')
    await hook.fill('https://discord.com/channels/1/2')
    await discordPanel.getByRole('button', exact('加入 Discord 頻道')).click()
    await discordPanel.getByRole('alert').filter({hasText: /Webhook 網址格式不對/}).waitFor()
    await hook.fill(discord + '/api/webhooks/123456789012345678/' + 'H'.repeat(68))
    await discordPanel.getByRole('button', exact('加入 Discord 頻道')).click()
    await toast(/已加入「Discord・股票頻道」/)
    assert.equal(await hook.inputValue(), '')
    const discordRow = discordPanel.locator('li[data-channel]').filter({hasText: 'Discord・股票頻道'})
    await discordRow.waitFor()
    assert.equal(await discordPanel.locator('li[data-channel]').count(), 1)
    await discordRow.getByRole('button', exact('送測試訊息')).click()
    await discordRow.getByText(/已送出測試訊息：請到 Discord 確認有沒有收到「測試通知」/).waitFor()
    assert.equal(await discordRow.getAttribute('data-test'), 'ok')
    await shot('notify-discord')
    // Nothing the server keeps sealed comes back.
    const text = await page.content()
    assert.ok(!text.includes('QQQQQ') && !text.includes('HHHHH'), 'a token or webhook address shows on the page')

    // A rule picks where it goes; a kind with nowhere to go is pointed out.
    await page.getByRole('tab', exact('通知規則')).click()
    await page.getByRole('button', exact('＋新增規則')).click()
    const kinds = page.getByRole('group', {name: '通知管道'})
    assert.equal(await kinds.getByLabel('瀏覽器推播').isChecked(), true)
    await page.locator('.notify-warn').filter({hasText: /瀏覽器推播 還沒有可用的瀏覽器/}).waitFor()
    await kinds.getByLabel('瀏覽器推播').uncheck()
    await kinds.getByLabel('Telegram').check()
    await kinds.getByLabel('Discord').check()
    assert.equal(await page.locator('.notify-warn').filter({hasText: /還沒有可用/}).count(), 0)
    await page.getByLabel('規則名稱').fill('只送 Telegram 與 Discord')
    await page.getByRole('button', exact('建立規則')).click()
    await toast(/已儲存/)
    const saved = await page.evaluate(async () => (await (await fetch('/api/v1/notify/rules')).json()).items.find(r => r.name === '只送 Telegram 與 Discord'))
    assert.deepEqual(saved.channels, ['telegram', 'discord'])
    await kinds.getByLabel('Telegram').uncheck()
    await kinds.getByLabel('Discord').uncheck()
    assert.match(await page.locator('.save-problem').innerText(), /還不能儲存\s*請至少選一個通知管道/)

    // Each chat tests from its own row in 通知方式; there is no 通知測試 tab.
    assert.equal(await page.getByRole('tab', exact('通知測試')).count(), 0)
    await page.getByRole('tab', exact('通知方式')).click()
    await cards.getByRole('tab', exact('Telegram')).click()
    const site = rows.filter({hasText: 'Telegram・驗收會員'})
    await site.getByRole('button', exact('送測試訊息')).click()
    await site.getByText(/已送出測試訊息：請到 Telegram 確認有沒有收到「測試通知」/).waitFor()
    assert.equal(await site.getAttribute('data-test'), 'ok')
    assert.equal(await site.locator('.badge').innerText(), '已送出')

    // Removing the webhook, then the site's bot.
    await cards.getByRole('tab', exact('Discord')).click()
    await discordRow.getByRole('button', exact('移除')).click()
    await page.getByRole('dialog').getByRole('button', exact('移除')).click()
    await discordPanel.getByText(/還沒有加入/).waitFor()
    await openBot()
    await bot.getByRole('button', exact('移除機器人')).click()
    await page.getByRole('dialog').filter({hasText: /有 \d+ 位會員透過它綁定/}).getByRole('button', exact('移除')).click()
    await bot.getByText('還沒有設定網站的機器人').waitFor()
    await openTelegram()
    await panel.getByText(/網站的 Telegram 機器人尚未設定/).waitFor()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ok: true}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
