// Shared backtests against TestSitePreview: the member's 驗收均線回測 is shared
// and discussed (its last comment, by peer_trader, unread), and peer_trader
// shares a copy of 驗收兩套回測. The member sees the unread count beside
// 回測結果, reads and writes comments, reads the other member's backtest with
// its version's conditions, copies that version into 策略研究, and switches
// sharing of their own off and on.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// from web/: node tests/browser/backtest-sharing.cjs [screenshot dir]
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
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const api = async p => (await page.request.get(base + '/api/v1' + p)).json()
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // The unread comment shows beside 回測結果.
    const nav = page.getByRole('button', exact('回測結果'))
    await page.locator('.nav-count').filter({hasText: '1'}).waitFor()
    await nav.click()
    const records = page.locator('.panel').filter({has: page.getByRole('heading', exact('回測紀錄'))})
    const ownRow = records.locator('tbody tr').filter({hasText: '驗收均線回測'})
    await ownRow.locator('.backtest-shared-tag').waitFor()
    assert.match(await ownRow.innerText(), /3 則\s*1 則新留言/)

    // The member's own: the switch is on, the version's conditions show, the thread is read.
    await ownRow.getByRole('button', {name: /^驗收均線回測/}).click()
    const result = page.locator('.backtest-result')
    await result.getByLabel('分享給全站會員').waitFor()
    assert.equal(await result.getByLabel('分享給全站會員').isChecked(), true)
    const version = result.locator('.backtest-version')
    assert.match(await version.innerText(), /版本條件[\s\S]*股票池[\s\S]*共用風控[\s\S]*收盤確認停損 8\.00%[\s\S]*進場[\s\S]*出場/)
    const thread = result.getByRole('region', {name: '留言討論'})
    await thread.locator('li').nth(2).waitFor()
    assert.equal(await thread.locator('li').count(), 3)
    assert.match(await thread.locator('li').nth(2).innerText(), /peer_trader[\s\S]*持有 10 天可以試 15 天，\n波段股常常第 11 天才發動。/)
    await page.locator('.nav-count').waitFor({state: 'detached'})
    await shot('backtest-own-shared')

    // A comment, then deleted.
    const box = thread.getByLabel('寫下你的看法或改良建議')
    await box.fill('改成 12% 之後，最大回落從 −18% 變 −15%。')
    await box.press('Control+Enter')
    await thread.locator('li').nth(3).waitFor()
    assert.equal(await box.inputValue(), '')
    await thread.locator('li').nth(3).getByRole('button', exact('刪除')).click()
    const confirm = page.getByRole('dialog', {name: '刪除這則留言？'})
    await confirm.getByRole('button', exact('刪除')).click()
    await thread.locator('li').nth(3).waitFor({state: 'detached'})

    await page.getByRole('button', exact('返回回測紀錄')).click()
    // Another member's: read-only, with the sharer, both sets and their hold and add conditions.
    await records.getByRole('tab', {name: /^他人分享/}).click()
    const peerRow = records.locator('tbody tr').filter({hasText: '驗收兩套回測'})
    assert.match(await peerRow.innerText(), /peer_trader/)
    await peerRow.getByRole('button', {name: /^驗收兩套回測/}).click()
    await result.locator('.backtest-owner').filter({hasText: '分享者：peer_trader'}).waitFor()
    assert.equal(await result.getByLabel('分享給全站會員').count(), 0, 'only the owner shares')
    assert.equal(await result.getByRole('button', exact('暫停')).count(), 0)
    const setsText = await result.locator('.backtest-version').innerText()
    assert.match(setsText, /均線多頭[\s\S]*跌深反彈[\s\S]*續抱條件[\s\S]*加碼條件/)
    const empty = result.getByRole('region', {name: '留言討論'})
    await empty.getByText('還沒有留言', {exact: false}).waitFor()
    await empty.getByLabel('寫下你的看法或改良建議').fill('跌深反彈這套的持有 3 天可以再長一點嗎？')
    await empty.getByRole('button', exact('送出留言')).click()
    await empty.locator('li').first().waitFor()
    await shot('backtest-peer-shared')

    // 複製此版本到策略研究: a new draft of the member's, opened in 策略研究.
    const before = (await api('/strategies')).items.length
    await result.getByRole('button', exact('複製此版本到策略研究')).click()
    await page.getByRole('heading', {name: '策略研究', level: 1}).waitFor()
    const strategies = (await api('/strategies')).items
    assert.equal(strategies.length, before + 1)
    const copy = strategies.find(s => /^驗收兩套回測 v1（回測 #\d+，複製自 peer_trader）$/.test(s.name))
    assert.ok(copy, strategies.map(s => s.name).join('、'))
    assert.deepEqual(copy.draft.sets.map(s => s.name), ['均線多頭', '跌深反彈'])
    assert.ok(copy.draft.sets[1].hold_if && copy.draft.sets[1].add_if)
    await page.waitForFunction(name => [...document.querySelectorAll('input')].some(i => i.value === name), copy.name)

    // Sharing off: the thread stays for the owner, closed to new comments; then on again.
    await nav.click()
    await records.getByRole('tab', {name: /^我的回測/}).click()
    await ownRow.getByRole('button', {name: /^驗收均線回測/}).click()
    const share = result.getByLabel('分享給全站會員')
    await share.uncheck()
    await result.getByText('已取消分享，現在只有你看得到', {exact: false}).waitFor()
    await thread.getByText('已取消分享，只有你看得到', {exact: false}).waitFor()
    assert.equal(await thread.getByLabel('寫下你的看法或改良建議').count(), 0)
    await share.check()
    await thread.getByLabel('寫下你的看法或改良建議').waitFor()

    // Phone width: the version's settings, the thread and the list stay inside the screen.
    await page.setViewportSize({width: 390, height: 900})
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.backtest-version, .backtest-comments, .backtest-share')]
      .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className))
    assert.deepEqual(overflow, [])
    await shot('backtest-sharing-390')
    assert.deepEqual(errors, [])
    console.log('backtest sharing: ok')
  } catch (e) {
    await shot('backtest-sharing-failure')
    throw e
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
