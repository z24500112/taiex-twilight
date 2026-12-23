// The market list's column settings against TestSitePreview: the chip columns
// and 外投本比 in one table whose columns each member shows, hides and orders
// (checkbox, drag, arrow keys, 上移／下移), saved to the member's account; the
// stock column always first, and fixed while the table scrolls sideways.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/market-columns.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const defaults = ['市場', '收盤價', '漲跌', '投信 5 日／股本', '主力 5 日／股本', '外資 5 日買超／股本', '400 張大戶週增減', '1000 張大戶週增減',
  '外投 1 日／股本', '外投 5 日／股本', '外投 10 日／股本', '外投 20 日／股本', '籌碼訊號', '短線方向', '%短線方向']

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => {
    if (!out) return
    fs.mkdirSync(out, {recursive: true})
    await page.screenshot({path: path.join(out, name + '.png'), fullPage: true})
  }
  const headers = () => page.locator('.stock-table thead th').allInnerTexts().then(list => list.map(t => t.replace(/[↕▲▼\s]+$/, '')))
  const listed = async (action, sort = null) => {
    const pending = page.waitForResponse(r => /\/api\/v1\/instruments\?/.test(r.url()) && r.request().method() === 'GET' &&
      new URL(r.url()).searchParams.get('page_size') === '50' && new URL(r.url()).searchParams.get('sort') === sort)
    await action()
    return new URL((await pending).url()).searchParams
  }
  const saved = () => page.waitForResponse(r => r.url().endsWith('/api/v1/preferences/market-columns') && r.request().method() === 'PUT')
  const openMarket = () => listed(() => page.getByRole('button', exact('市場篩選')).click())
  const dialog = page.getByRole('dialog', {name: '表格欄位'})
  const row = label => dialog.locator('li', {has: page.getByText(label, {exact: true})})
  const grip = label => row(label).locator('.column-grip')
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.evaluate(() => localStorage.removeItem('twstock:market-column-layout'))
    await openMarket()
    // One table: the chip columns and 外投本比 together, the stock column first.
    assert.deepEqual(await headers(), ['股票', ...defaults, ''])
    assert.equal(await page.getByRole('tablist', {name: '表格欄位'}).count(), 0)
    assert.equal(await page.locator('.market-column-bar').innerText(), '欄位設定\n顯示 16／21 欄')

    const button = page.getByRole('button', exact('欄位設定'))
    await button.click()
    await dialog.waitFor()
    assert.equal(await dialog.locator('li').count(), 21)
    const fixed = dialog.locator('li.is-fixed')
    assert.match(await fixed.innerText(), /股票[\s\S]*固定在第一欄/)
    assert.ok(await fixed.getByRole('checkbox').isDisabled())
    await shot('market-columns-dialog')

    // Hiding a column takes it out of the table at once and saves it.
    let put = saved()
    await row('投信 5 日／股本').getByRole('checkbox').uncheck()
    assert.equal((await put).status(), 200)
    assert.ok(!(await headers()).includes('投信 5 日／股本'))
    assert.match(await dialog.locator('footer').innerText(), /顯示 15／21 欄/)

    // The arrow keys on a grip move the column, and the grip keeps the focus.
    await grip('外投 1 日／股本').focus()
    for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowUp')
    await page.waitForFunction(() => document.querySelector('.stock-table thead th:nth-child(2)')?.textContent.startsWith('外投 1 日'))
    assert.ok(await grip('外投 1 日／股本').evaluate(el => el === document.activeElement))
    assert.match(await dialog.getByRole('status').innerText(), /外投 1 日／股本 移到第 2 欄/)
    assert.deepEqual((await headers()).slice(0, 3), ['股票', '外投 1 日／股本', '市場'])

    // A grip dragged with the mouse carries its column to where it is dropped.
    const from = await grip('籌碼訊號').boundingBox(), to = await row('外投 1 日／股本').boundingBox()
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + from.width / 2, from.y + (to.y + 4 - from.y) * i / 12)
    assert.equal(await dialog.locator('li.is-dragging').count(), 1)
    put = saved()
    await page.mouse.up()
    await put
    assert.deepEqual((await headers()).slice(0, 4), ['股票', '籌碼訊號', '外投 1 日／股本', '市場'])
    assert.equal(await dialog.locator('li.is-dragging').count(), 0)

    // 上移 and 下移 move one place.
    await row('收盤價').getByRole('button', {name: '上移 收盤價'}).click()
    assert.deepEqual((await headers()).slice(3, 5), ['收盤價', '市場'])
    assert.ok(await row('籌碼訊號').getByRole('button', {name: '上移 籌碼訊號'}).isDisabled())

    // 完成 gives the focus back to the button.
    await dialog.getByRole('button', exact('完成')).click()
    await dialog.waitFor({state: 'detached'})
    assert.ok(await button.evaluate(el => el === document.activeElement))
    const arranged = await headers()
    await shot('market-columns-arranged')

    // A column that orders the list stops ordering it once hidden.
    const ft1 = page.locator('.stock-table thead th', {hasText: '外投 1 日／股本'})
    let query = await listed(() => ft1.getByRole('button').click(), 'ft1')
    assert.equal(query.get('sort_dir'), 'desc')
    await button.click()
    query = await listed(() => row('外投 1 日／股本').getByRole('checkbox').uncheck())
    assert.equal(query.get('sort'), null)
    await row('外投 1 日／股本').getByRole('checkbox').check()
    await page.keyboard.press('Escape')
    await dialog.waitFor({state: 'detached'})

    // The arrangement is the account's: another device (no local copy) shows it.
    await page.evaluate(() => localStorage.removeItem('twstock:market-column-layout'))
    await page.reload()
    await page.locator('.topbar').waitFor()
    await openMarket()
    await page.waitForFunction(want => JSON.stringify([...document.querySelectorAll('.stock-table thead th')].map(th => th.innerText.replace(/[↕▲▼\s]+$/, ''))) === want, JSON.stringify(arranged))
    assert.deepEqual(await headers(), arranged)

    // The stock column stays at the left while the table scrolls sideways.
    await page.setViewportSize({width: 900, height: 900})
    const scroller = page.locator('#market-table')
    const cell = page.locator('.stock-table tbody tr').first().locator('td.stock-cell')
    const left = (await cell.boundingBox()).x
    await scroller.evaluate(el => { el.scrollLeft = 600 })
    assert.ok(await scroller.evaluate(el => el.scrollLeft) > 0)
    assert.ok(Math.abs((await cell.boundingBox()).x - left) < 1)
    const next = await page.locator('.stock-table tbody tr').first().locator('td').nth(1).boundingBox()
    assert.ok(next.x < left, 'the other columns pass under the stock column')
    await scroller.evaluate(el => { el.scrollLeft = 0 })

    // On a phone, where the stock column takes most of the width, it scrolls
    // with the others; the dialog fits the screen.
    await page.setViewportSize({width: 390, height: 844})
    assert.equal(await cell.evaluate(el => getComputedStyle(el).position), 'static')
    await button.click()
    await dialog.waitFor()
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const box = await dialog.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390)
    await shot('market-columns-phone')

    // 恢復預設 brings back the site's order and columns: all but the valuation's.
    put = saved()
    await dialog.getByRole('button', exact('恢復預設')).click()
    await put
    assert.ok(await dialog.getByRole('button', exact('恢復預設')).isDisabled())
    assert.ok(await dialog.getByRole('button', exact('全部顯示')).isEnabled())
    await dialog.getByRole('button', exact('完成')).click()
    assert.deepEqual(await headers(), ['股票', ...defaults, ''])
    assert.deepEqual(errors, [])
    console.log('market columns: ok')
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
