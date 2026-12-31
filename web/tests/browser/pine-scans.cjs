// 掃描紀錄 of Pine 選股器 (user, 2027-01-01) against TestSitePreview, which has
// six scans, one still running: the ones picked are deleted for good, the one
// shown gives way to the newest left, and the last page of all is empty.
// Also the card of 產業連續流入 in 通知設定: off at first, its choices kept.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/pine-scans.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const [, , out = ''] = process.argv
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (name, what = page) => { if (out) { fs.mkdirSync(out, {recursive: true}); await what.screenshot({path: path.join(out, name + '.png')}) } }
  const menu = async name => { await page.locator('aside.sidebar').getByRole('button', {name}).first().click() }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await menu(/^快速選股/)
    await page.getByRole('tab', exact('Pine 選股器')).click()
    const earlier = page.getByLabel('之前的掃描')
    await earlier.waitFor()
    const listed = () => earlier.locator('option').allInnerTexts()
    assert.equal((await listed()).length, 6)
    // The newest is the one still running; look at a finished one.
    const values = await earlier.locator('option').evaluateAll(all => all.map(o => o.value))
    const finished = (await listed()).findIndex(t => t.includes('驗收指標'))
    await earlier.selectOption(values[finished])
    await page.getByRole('table').getByText('2330').waitFor()

    const open = () => page.getByRole('button', exact('管理掃描紀錄')).click()
    const dialog = page.getByRole('dialog', exact('掃描紀錄'))
    await open(); await dialog.waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 6)
    assert.equal(await dialog.locator('input:disabled').count(), 1)
    assert.match(await dialog.innerText(), /還在掃描，結束後才能刪除/)
    assert.equal(await dialog.getByText('目前查看').count(), 1)
    await dialog.getByRole('button', exact('全選')).click()
    await dialog.getByText('已選 5 筆').waitFor()
    await shot('scans')
    await dialog.getByRole('button', exact('全部不選')).click()
    assert.equal(await dialog.getByRole('button', exact('刪除所選')).isDisabled(), true)

    // Asked first, and cancelled: nothing is gone.
    await dialog.getByRole('checkbox', {name: new RegExp('#' + values[finished] + ' ')}).check()
    await dialog.getByRole('button', exact('刪除所選')).click()
    const sure = page.getByRole('dialog', exact('刪除 1 筆掃描紀錄？'))
    await sure.waitFor(); await shot('sure')
    await sure.getByRole('button', exact('取消')).click()
    assert.equal(await dialog.getByRole('checkbox').count(), 6)

    // The one shown: the page goes to the newest left.
    await dialog.getByRole('button', exact('刪除所選')).click()
    await sure.getByRole('button', exact('刪除')).click()
    await dialog.getByText('已刪除 1 筆掃描紀錄').waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 5)
    await dialog.getByRole('button', exact('關閉')).click()
    await page.waitForFunction(gone => { const s = document.querySelector('.pine-screener-status label select'); return s && s.options.length === 5 && s.value !== gone }, values[finished])
    assert.equal(errors.length, 0, errors.join('\n'))

    // All but the running one, on a phone.
    await page.setViewportSize({width: 390, height: 844})
    await open(); await dialog.waitFor()
    assert.ok(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth))
    await dialog.getByRole('button', exact('全選')).click()
    await shot('scans-phone')
    await dialog.getByRole('button', exact('刪除所選')).click()
    await page.getByRole('dialog', exact('刪除 4 筆掃描紀錄？')).getByRole('button', exact('刪除')).click()
    await dialog.getByText('已刪除 4 筆掃描紀錄').waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 1)
    assert.equal(await dialog.getByRole('button', exact('全選')).isDisabled(), true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({state: 'hidden'})

    // 產業連續流入 is off until it is asked for.
    await page.setViewportSize({width: 1440, height: 1000})
    await page.goto(base + '/')
    await menu(/^通知設定/)
    const card = page.getByRole('article', exact('產業連續流入'))
    const tasks = async () => { await page.getByRole('tab', {name: /任務通知/}).click(); await card.waitFor() }
    await tasks()
    assert.match(await card.innerText(), /未開啟/)
    assert.equal(await card.getByRole('combobox').count(), 0)
    await card.getByRole('checkbox', exact('有產業連續流入就通知')).check()
    await card.getByText('已儲存。').waitFor()
    assert.equal(await card.getByLabel('看誰買超').inputValue(), 'inst')
    assert.equal(await card.getByLabel('連續幾天才通知').inputValue(), '3')
    await card.getByLabel('看誰買超').selectOption('broker')
    await card.getByLabel('連續幾天才通知').selectOption('5')
    await card.getByLabel('通知哪些產業').selectOption('watch')
    await card.getByText('已儲存。').waitFor()
    await page.waitForTimeout(400)
    await page.goto(base + '/')
    await menu(/^通知設定/); await tasks()
    assert.deepEqual(await card.getByRole('combobox').evaluateAll(all => all.map(s => s.value)), ['broker', '5', 'watch'])
    await card.scrollIntoViewIfNeeded(); await shot('streak-card', card)
    await card.getByRole('checkbox', exact('有產業連續流入就通知')).uncheck()
    await card.getByText('已儲存。').waitFor()
    assert.match(await card.innerText(), /未開啟/)
    assert.deepEqual(errors, [])
    console.log('pine scans: ok')
  } catch (e) { await shot('failed'); throw e } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
