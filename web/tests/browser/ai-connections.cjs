// AI 連線 and AI 管理 (user, 2026-12-28) against TestSitePreview: the member's
// own page, the guide from choosing an AI to its coming in, the page of the
// agreement, and an administrator's switch and list of sites. Serve the
// fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run
// '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/ai-connections.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}}), page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const dialog = page.getByRole('dialog')
  // The AI's own side: a call to /mcp with what the page gave.
  const mcp = async (token, method, params = {}) => {
    const r = await fetch(base + '/mcp', {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': '2025-11-25'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})})
    return {status: r.status, body: await r.json().catch(() => null)}
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    const menu = async label => {
      for (let i = 0; i < 6; i++) {
        const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
        if (!await group.count()) break
        await group.click().catch(() => {})
      }
      await page.locator('aside.sidebar').getByRole('button', exact(label)).first().click()
    }
    await menu('AI 連線')
    const cards = page.locator('.ai-card')
    await cards.first().waitFor()
    const count = async () => Number((await page.locator('.ai-summary h2').innerText()).match(/\d+/)?.[0] ?? 0)
    const before = await count()
    assert.equal(await page.locator('aside.sidebar .nav-count.is-plain').innerText(), String(before))
    assert.equal(await page.locator('.ai-cards').first().locator('.ai-card').count(), before)
    await page.getByText('帳號的密碼、角色或兩步驟驗證有變更').waitFor({state: 'attached'})

    // The guide: a key for a model on the member's own computer.
    await page.getByRole('button', exact('接上新的 AI')).click()
    await page.locator('[data-guide="local"]').click()
    const guide = page.getByRole('region', {name: '安裝導覽'})
    assert.equal(await guide.locator('[aria-current="step"]').innerText(), '2．準備')
    assert.equal(await guide.getByLabel(/^精簡模式/).isChecked(), true)
    await guide.getByLabel('名稱').fill('測試用的模型')
    await guide.getByLabel(/^建立、修改與執行/).uncheck()
    await guide.getByRole('button', exact('產生金鑰')).click()
    const key = (await guide.locator('code[data-secret]').innerText()).trim()
    assert.match(key, /^mpk_[\w-]{40,}$/)
    await shot('key')
    await guide.getByRole('button', exact('下一步')).click()
    const config = JSON.parse(await guide.locator('.ai-copy.is-block code').first().innerText())
    assert.equal(config.mcpServers.mupan.headers.Authorization, 'Bearer ' + key)
    assert.match(config.mcpServers.mupan.url, /\/mcp$/)
    await guide.getByRole('button', {name: /^做完了/}).click()
    await guide.getByText('等 地端 AI 連進來…').waitFor()
    // Made, but nothing has come in: the page goes on waiting.
    await page.waitForTimeout(3500)
    assert.equal(await guide.getByText(/^已接上/).count(), 0)
    const tools = await mcp(key, 'tools/list')
    assert.equal(tools.status, 200)
    const names = tools.body.result.tools.map(t => t.name)
    assert.ok(names.includes('stock_overview') && !names.includes('run_screening') && names.length <= 15, names.join())
    await guide.getByText('已接上「測試用的模型」').waitFor({timeout: 8000})
    await shot('connected')
    await guide.getByRole('button', exact('完成')).click()
    assert.equal(await count(), before + 1)
    assert.equal((await page.content()).includes(key), false, 'the key is still on the page')

    // What it did, and a change of what it may do.
    const asked = await mcp(key, 'tools/call', {name: 'find_fields', arguments: {query: '營收'}})
    assert.equal(asked.body.result.isError ?? false, false)
    const card = page.locator('.ai-card', {hasText: '測試用的模型'})
    await card.getByRole('button', exact('改名稱與權限')).click()
    await card.getByLabel(/^建立、修改與執行/).check()
    await card.getByRole('button', exact('儲存')).click()
    await card.getByText('查詢／建立、修改與執行（精簡模式）').waitFor()
    assert.ok((await mcp(key, 'tools/list')).body.result.tools.some(t => t.name === 'run_screening'))
    await card.getByRole('button', exact('看操作紀錄')).click()
    const call = page.locator('tr[data-call]').first()
    await call.waitFor()
    assert.match(await call.innerText(), /搜尋條件欄位・營收/)
    await page.getByRole('tab', exact('我的 AI')).click()
    await card.getByRole('button', exact('中斷連線')).click()
    await dialog.getByRole('button', exact('中斷')).click()
    await page.waitForFunction(n => document.querySelectorAll('.ai-cards:first-of-type .ai-card').length >= 0 && Number(document.querySelector('.ai-summary h2').textContent.match(/\d+/)?.[0] ?? 0) === n, before)
    assert.equal((await mcp(key, 'tools/list')).status, 401)

    // The page of the agreement: what is ticked goes back as a code.
    let returned = ''
    await context.route('https://claude.ai/**', route => { returned = route.request().url(); return route.fulfill({contentType: 'text/html', body: '<h1>back</h1>'}) })
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const query = new URLSearchParams({response_type: 'code', client_id: 'ai_preview', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'xyz', scope: 'read run manage', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256'})
    await page.goto(base + '/oauth/authorize?' + query)
    await page.getByRole('heading', {name: '要讓「Claude」使用你的暮盤帳號嗎？'}).waitFor()
    assert.equal(await page.getByLabel(/^刪除與分享/).isChecked(), false)
    assert.equal(await page.getByLabel(/^查詢（必要）/).isDisabled(), true)
    await page.getByLabel(/^中斷之前接上的/).uncheck()
    await page.getByRole('button', exact('同意並接上')).click()
    await page.getByRole('heading', exact('back')).waitFor()
    const back = new URL(returned)
    assert.equal(back.searchParams.get('state'), 'xyz'); assert.equal(back.searchParams.get('iss'), base)
    const token = await (await fetch(base + '/oauth/token', {method: 'POST', body: new URLSearchParams({grant_type: 'authorization_code', client_id: 'ai_preview', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code: back.searchParams.get('code'), code_verifier: verifier})})).json()
    assert.equal(token.scope, 'read run')
    assert.equal((await mcp(token.access_token, 'tools/list')).status, 200)
    await page.goto(base + '/oauth/authorize?' + query)
    await page.getByRole('button', exact('不同意')).click()
    await page.getByRole('heading', exact('back')).waitFor()
    assert.equal(new URL(returned).searchParams.get('error'), 'access_denied')
    // Signed out, it asks to sign in first.
    const stranger = await (await browser.newContext()).newPage()
    await stranger.goto(base + '/oauth/authorize?' + query)
    await stranger.getByLabel(/帳號/).first().waitFor()
    assert.equal(await stranger.getByRole('button', exact('同意並接上')).count(), 0)

    // AI 管理: every member, what is open, and the sites that wait.
    await page.goto(base + '/')
    await page.locator('.topbar').waitFor()
    await menu('AI 管理')
    await page.locator('tr[data-member]').first().waitFor()
    assert.match(await page.locator('tr[data-member="preview_peer"]').innerText(), /沒有/)
    assert.match(await page.locator('tr[data-member="peer_trader"]').innerText(), /個未開放/)
    await page.getByRole('tab', {name: /^開放與核准/}).click()
    const site = page.locator('[data-site="muse.example"]')
    await site.waitFor()
    if (await site.getAttribute('data-state') === 'pending') {
      await site.getByRole('button', exact('核准')).click()
      await page.locator('[data-site="muse.example"][data-state="allowed"]').waitFor()
    }
    await page.getByLabel(/^全部會員/).click()
    await dialog.getByRole('button', exact('開放')).click()
    await page.waitForFunction(() => document.querySelectorAll('.ai-open input')[1].checked && !document.querySelector('.ai-open').disabled)
    await page.getByRole('tab', exact('全部連線')).click()
    await page.locator('tr[data-member="peer_trader"]', {hasText: 'Claude'}).waitFor()
    await page.getByRole('tab', {name: /^開放與核准/}).click()
    await page.getByLabel(/^只有管理員/).click()
    await dialog.getByRole('button', exact('只給管理員')).click()
    await page.waitForFunction(() => document.querySelectorAll('.ai-open input')[0].checked && !document.querySelector('.ai-open').disabled)
    await shot('admin')
    assert.deepEqual(errors, [])
    console.log('AI connections: guide, key, agreement, administration ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
