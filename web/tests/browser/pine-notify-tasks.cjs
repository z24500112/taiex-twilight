// Pine 腳本通知 runs in the data center's 使用者任務 (user, 2026-12-19),
// against TestSitePreview: the administrator's own finished run, which opens
// on the 腳本通知 page at that run, and a member's running one, listed with
// its owner and progress, opened read only (2026-12-21) and not paused here.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/pine-notify-tasks.cjs [screenshot dir]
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
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    for (let i = 0; i < 5; i++) {
      const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
      if (!await group.count()) break
      await group.click().catch(() => {})
    }
    await page.locator('aside.sidebar').getByRole('button', exact('資料中心')).first().click()
    await page.getByRole('button', exact('排程任務')).click()
    await page.getByRole('group', {name: '工作範圍'}).getByRole('button', exact('使用者任務')).click()
    await page.getByRole('combobox', {name: '工作類型'}).selectOption('pine_notify')
    const lines = page.locator('.job-line[data-kind="pine_notify"]')
    await page.waitForFunction(() => document.querySelectorAll('.job-line').length === 2 &&
      [...document.querySelectorAll('.job-line')].every(l => l.dataset.kind === 'pine_notify'))

    // A member's run: who started it and how far it is; it opens, nothing pauses it.
    const theirs = lines.filter({hasText: '會員的腳本通知'})
    assert.deepEqual(await theirs.getByRole('button').allInnerTexts(), ['Pine 腳本通知', '結果'])
    const theirID = (await theirs.locator('.job-line-title small').innerText()).slice(1)
    assert.equal(await theirs.locator('.job-owner').innerText(), '分享會員')
    assert.match(await theirs.locator('.job-line-detail').innerText(), /^會員的腳本通知 · 交易日 \d{4}\/\d{2}\/\d{2}\s*手動執行 · 計算中 509／1995（25%）$/)
    assert.equal(await theirs.locator('.badge').innerText(), '執行中')
    assert.equal(await theirs.locator('.job-line-progress span').innerText(), '509 / 1,995')

    // The administrator's own: done, and it opens on its page.
    const mine = lines.filter({hasText: '驗收腳本通知'})
    assert.match(await mine.locator('.job-line-detail').innerText(), /手動執行 · 75 檔符合$/)
    assert.equal(await mine.locator('.badge').innerText(), '已完成')
    await shot('pine-notify-tasks')
    await mine.getByRole('button', exact('Pine 腳本通知')).click()
    await page.locator('h1').filter({hasText: 'Pine 腳本通知'}).waitFor()
    const detail = page.locator('.notify-detail')
    await detail.waitFor()
    assert.match(await detail.locator('h3').innerText(), /手動執行：75 檔符合$/)
    assert.equal(await page.locator('tr.selected').count(), 1)
    await shot('pine-notify-run')

    // The member's run opens read only: whose it is, its result, nothing to change.
    await page.locator('aside.sidebar').getByRole('button', exact('資料中心')).first().click()
    await page.getByRole('group', {name: '工作範圍'}).getByRole('button', exact('使用者任務')).click()
    await page.getByRole('button', exact('查看腳本通知 #' + theirID + ' 的結果')).click()
    const intro = page.locator('.notify-intro', {hasText: '系統管理員可以檢視'})
    await intro.waitFor()
    assert.match(await intro.innerText(), /這是 分享會員 的腳本通知「會員的腳本通知」的執行結果/)
    assert.match(await page.locator('.notify-detail h3').innerText(), /手動執行：計算中 509／1995（25%）$/)
    assert.equal(await page.getByLabel('Pine 腳本通知設定').count(), 0)
    await shot('pine-notify-theirs')
    await page.getByRole('button', exact('回到我的腳本通知')).click()
    await page.getByLabel('Pine 腳本通知設定').waitFor()

    // Leaving and coming back by the menu opens the page as usual.
    await page.locator('aside.sidebar').getByRole('button', exact('資料中心')).first().click()
    await page.locator('aside.sidebar').getByRole('button', exact('Pine 腳本通知')).first().click()
    await page.locator('h1').filter({hasText: 'Pine 腳本通知'}).waitFor()
    await page.waitForTimeout(1500)
    assert.equal(await page.locator('.notify-detail').count(), 0, 'no run is opened by the menu')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ok: true}))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
