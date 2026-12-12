// Sharing and deleting 選股範本, 策略 and Pine 腳本 against TestSitePreview,
// where another member, preview_peer, shares one of each and keeps one of
// each private. The member sees only the shared ones with the sharer's
// username, copies them into their own, shares their own on and off, and
// deletes them.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// from web/: node tests/browser/sharing.cjs [screenshot dir]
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
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) } }
  const own = async kind => (await (await page.request.get(base + '/api/v1/' + kind)).json()).items
  const confirmDelete = async name => {
    const confirm = page.getByRole('dialog', {name: `刪除「${name}」？`})
    await confirm.waitFor()
    await confirm.getByRole('button', exact('刪除')).click()
    await confirm.waitFor({state: 'detached'})
  }
  // The dialog keeps its own layout: its title on one line, its buttons as wide as their labels.
  const checkDialogLayout = async dialog => {
    const box = await dialog.evaluate(d => {
      const size = e => e.getBoundingClientRect()
      const buttons = [...d.querySelectorAll('button')].map(b => [b.textContent.trim(), Math.round(size(b).width)])
      return {inList: !!d.closest('.strategy-list'), title: size(d.querySelector('h2')), buttons}
    })
    assert.equal(box.inList, false, 'the dialog is not inside the list of the member\'s own items')
    assert.ok(box.title.height < 40 && box.title.width > 120, `the title stays on one line: ${JSON.stringify(box.title)}`)
    for (const [label, width] of box.buttons) assert.ok(width < 240, `「${label}」 is ${width}px wide`)
  }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // 快速選股: another member's shared template, copied into the member's own.
    await page.getByRole('button', exact('快速選股')).click()
    const aside = page.locator('.strategy-list')
    await page.waitForFunction(() => /他人分享（1）/.test(document.querySelector('.strategy-list .shared-open')?.textContent || ''))
    await aside.getByRole('button', {name: /^他人分享/}).click()
    let dialog = page.getByRole('dialog', {name: '他人分享的範本'})
    await dialog.waitFor()
    await checkDialogLayout(dialog)
    let text = await dialog.innerText()
    assert.match(text, /分享的收盤範本/)
    assert.match(text, /分享者：preview_peer/)
    assert.doesNotMatch(text, /私人範本/)
    await dialog.getByText('查看內容').click()
    assert.match(await dialog.locator('.shared-summary').innerText(), /市場：.*條件：/s)
    await shot('sharing-templates-dialog')
    const copying = page.waitForResponse(r => /\/shared\/screeners\/\d+\/copy$/.test(r.url()))
    await dialog.getByRole('button', exact('複製到我的範本')).click()
    const copiedID = (await (await copying).json()).id
    await dialog.waitFor({state: 'detached'})
    const editor = page.locator('.screener-editor')
    await page.waitForFunction(() => document.querySelector('.screener-editor input[maxlength="100"]')?.value === '分享的收盤範本')
    await editor.getByRole('status').filter({hasText: '已複製「分享的收盤範本」到你的選股範本'}).waitFor()
    const copy = (await own('screeners')).find(s => s.id === copiedID)
    assert.ok(copy && copy.name === '分享的收盤範本' && copy.shared_at == null, 'the copy is the member\'s own and private')

    // Sharing the copy on and off, then deleting it.
    let tools = page.getByRole('group', exact('範本分享與刪除'))
    let share = tools.getByLabel('分享給全站會員')
    assert.equal(await share.isChecked(), false)
    assert.match(await tools.innerText(), /未分享，只有你看得到/)
    await share.check()
    await aside.locator('button.selected .shared-tag').filter({hasText: '已分享'}).waitFor()
    assert.match(await tools.innerText(), /已分享（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} 起）/)
    assert.ok((await own('screeners')).find(s => s.id === copy.id).shared_at)
    await shot('sharing-template-shared')
    await share.uncheck()
    await aside.locator('button.selected .shared-tag').waitFor({state: 'detached'})
    assert.equal((await own('screeners')).find(s => s.id === copy.id).shared_at, null)
    await tools.getByRole('button', exact('刪除範本')).click()
    await confirmDelete('分享的收盤範本')
    await editor.getByRole('status').filter({hasText: '已刪除選股範本「分享的收盤範本」'}).waitFor()
    assert.equal(await aside.locator('button.selected').count(), 0)
    assert.equal((await own('screeners')).some(s => s.id === copy.id), false)
    assert.equal(await page.getByRole('group', exact('範本分享與刪除')).count(), 0, 'a new template has nothing to share yet')

    // 策略研究: the same for strategies.
    await page.getByRole('button', exact('策略研究')).click()
    const strategies = page.locator('.strategy-list')
    await page.waitForFunction(() => /他人分享（1）/.test(document.querySelector('.strategy-list .shared-open')?.textContent || ''))
    await strategies.getByRole('button', {name: /^他人分享/}).click()
    dialog = page.getByRole('dialog', {name: '他人分享的策略'})
    await dialog.waitFor()
    await checkDialogLayout(dialog)
    text = await dialog.innerText()
    assert.match(text, /分享的均線策略/)
    assert.doesNotMatch(text, /私人策略/)
    await dialog.getByText('查看內容').click()
    assert.match(await dialog.locator('.shared-summary').innerText(), /類型：.*入場：.*出場：.*初始資金/s)
    const copyingStrategy = page.waitForResponse(r => /\/shared\/strategies\/\d+\/copy$/.test(r.url()))
    await dialog.getByRole('button', exact('複製到我的策略')).click()
    const strategyID = (await (await copyingStrategy).json()).id
    await dialog.waitFor({state: 'detached'})
    await page.locator('.strategy-status').filter({hasText: '已複製「分享的均線策略」到你的策略'}).waitFor()
    assert.equal(await page.getByLabel('策略名稱').inputValue(), '分享的均線策略')
    tools = page.getByRole('group', exact('策略分享與刪除'))
    share = tools.getByLabel('分享給全站會員')
    await share.check()
    await strategies.locator('button.selected .shared-tag').waitFor()
    await shot('sharing-strategy-shared')
    await tools.getByRole('button', exact('刪除策略')).click()
    const confirm = page.getByRole('dialog', {name: '刪除「分享的均線策略」？'})
    await confirm.waitFor()
    assert.match(await confirm.innerText(), /回測結果會保留/)
    await confirm.getByRole('button', exact('刪除')).click()
    await page.locator('.strategy-status').filter({hasText: '已刪除策略「分享的均線策略」'}).waitFor()
    assert.equal(await strategies.locator('button.selected').count(), 0)
    assert.equal((await own('strategies')).some(s => s.id === strategyID), false)

    // 進階分析: the script library's 他人分享 tab, reading and copying a script.
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.workbench').waitFor()
    await page.getByRole('button', exact('進階分析')).click()
    const workspace = page.locator('.pine-workspace')
    await workspace.locator('#pine-editor').waitFor()
    await workspace.getByRole('button', {name: /^我的腳本庫（/}).click()
    const library = page.locator('.pine-library-dialog')
    await library.waitFor()
    await library.getByRole('tab', exact('他人分享')).click()
    const sharedRow = library.locator('li').filter({hasText: '分享的 10 期均線'})
    await sharedRow.waitFor()
    assert.match(await sharedRow.innerText(), /分享者：preview_peer/)
    assert.equal(await library.locator('li').filter({hasText: '私人腳本'}).count(), 0)
    await sharedRow.getByRole('button', exact('檢視 分享的 10 期均線 的原始碼')).click()
    await library.locator('.pine-library-source').filter({hasText: 'ta.sma(close, 10)'}).waitFor()
    await shot('sharing-pine-shared-tab')
    const copyingScript = page.waitForResponse(r => /\/shared\/pine-scripts\/\d+\/copy$/.test(r.url()))
    await sharedRow.getByRole('button', exact('複製 分享的 10 期均線 到我的腳本庫')).click()
    const scriptID = (await (await copyingScript).json()).id
    await library.waitFor({state: 'detached'})
    await page.waitForFunction(() => document.querySelector('.pine-library input')?.value === '分享的 10 期均線')
    assert.match(await workspace.locator('.pine-library-current').innerText(), /目前開啟：\s*分享的 10 期均線/)

    // Sharing the member's own script from the library, then stopping.
    await workspace.getByRole('button', {name: /^我的腳本庫（/}).click()
    await library.waitFor()
    // The copy is the script open in the editor.
    const mine = library.locator('li[aria-current]')
    assert.match(await mine.innerText(), /分享的 10 期均線/)
    await mine.getByRole('button', exact('分享 分享的 10 期均線')).click()
    await mine.locator('.pine-library-shared').filter({hasText: '已分享給全站會員'}).waitFor()
    assert.match(await library.locator('.pine-library-status').innerText(), /已分享「分享的 10 期均線」給全站會員/)
    const script = (await own('pine-scripts')).find(s => s.id === scriptID)
    assert.ok(script.shared_at && script.revision === 1, 'sharing is not an edit')
    await shot('sharing-pine-own-shared')
    await mine.getByRole('button', exact('取消分享 分享的 10 期均線')).click()
    await mine.locator('.pine-library-shared').waitFor({state: 'detached'})
    // Its own copy is not listed among the others' shared scripts.
    await library.getByRole('tab', exact('他人分享')).click()
    await library.locator('li').filter({hasText: '分享的 10 期均線'}).waitFor()
    assert.equal(await library.locator('li').count(), 1)
    await library.getByRole('button', exact('關閉')).click()

    assert.deepEqual(errors, [])
    console.log('sharing: templates, strategies and scripts share, copy and delete as intended')
  } catch (e) {
    await page.screenshot({path: 'reports/sharing-failure.png'}).catch(() => {})
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
