// The figures of 估值 as 快速選股 conditions and market list columns (user,
// 2026-12-23) against TestSitePreview, whose companies are made up
// (company_preview_test.go).
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/valuation-screening.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const columns = ['低於合理價', '本益比位置', '預估盈餘年增', '目標價 90 天', '權益報酬率']
const fields = {valuation_discount: '現價低於中性合理價幅度', valuation_river: '本益比河流位置（近五年）', valuation_growth: '預估每股盈餘年增率（未來四季）',
  target_change90: '法人目標價 90 天調整幅度', roe4: '股東權益報酬率（近四季）'}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()

    // The market list: hidden until picked, then each a sortable percentage.
    await page.getByRole('button', exact('市場篩選')).click()
    await page.locator('.stock-table tbody tr').first().waitFor()
    const headers = () => page.locator('.stock-table thead th').allInnerTexts().then(list => list.map(t => t.replace(/[↕▲▼\s]+$/, '')))
    assert.ok(!(await headers()).some(h => columns.includes(h)))
    await page.getByRole('button', exact('欄位設定')).click()
    const dialog = page.getByRole('dialog', {name: '表格欄位'})
    for (const label of columns) await dialog.locator('li', {has: page.getByText(label, {exact: true})}).getByRole('checkbox').check()
    await page.keyboard.press('Escape')
    await page.waitForFunction(label => [...document.querySelectorAll('.stock-table thead th')].some(th => th.textContent.startsWith(label)), columns[4])
    const cells = async symbol => {
      const names = await headers()
      const row = page.locator('.stock-table tbody tr', {hasText: symbol}).first()
      const texts = await row.locator('td').allInnerTexts()
      return Object.fromEntries(columns.map(label => [label, texts[names.indexOf(label)]]))
    }
    const surveyed = await cells('2330')
    for (const label of columns) assert.match(surveyed[label], /^-?[\d,]+\.\d\d%$/, `2330 ${label}: ${surveyed[label]}`)
    // 2603 loses money: no price/earnings ratio; 3008 has nothing.
    assert.equal((await cells('2603'))['本益比位置'], '—')
    assert.deepEqual(Object.values(await cells('3008')), columns.map(() => '—'))
    const sorted = page.waitForResponse(r => /\/api\/v1\/instruments\?/.test(r.url()) && new URL(r.url()).searchParams.get('sort') === 'val_discount')
    await page.locator('.stock-table thead').getByRole('button', {name: '低於合理價'}).click()
    const items = (await (await sorted).json()).items.map(x => x.val_discount).filter(v => v != null)
    assert.ok(items.length >= 3 && items.every((v, i) => !i || v <= items[i - 1]), JSON.stringify(items))
    await page.waitForTimeout(400)
    await shot('valuation-columns')
    // The account keeps the arrangement: back to how the other checks expect it.
    await page.getByRole('button', exact('欄位設定')).click()
    const restored = page.waitForResponse(r => r.url().endsWith('/api/v1/preferences/market-columns') && r.request().method() === 'PUT' && r.request().postData().includes('"val_roe","visible":false'))
    for (const label of columns) await dialog.locator('li', {has: page.getByText(label, {exact: true})}).getByRole('checkbox').uncheck()
    await restored
    await page.keyboard.press('Escape')

    // 快速選股: one group of five fields, found by what traders call them.
    await page.goto(base + '/?screen_run=0')
    const editor = page.locator('.screener-editor')
    await editor.locator('.condition-editor').waitFor()
    const field = editor.locator('.is-leaf').first().getByRole('combobox', {name: '欄位或常數'}).first()
    await field.click()
    const list = page.locator('.field-picker-popup'), search = list.getByRole('combobox', {name: '搜尋欄位'})
    const found = () => list.locator('[role=option]').evaluateAll(els => Object.fromEntries(els.map(e => [e.dataset.value, e.textContent])))
    await search.fill('估值')
    assert.deepEqual(Object.keys(await found()).filter(id => fields[id]).sort(), Object.keys(fields).sort())
    await search.fill('ROE')
    assert.ok((await found()).roe4)
    await search.fill('便宜')
    assert.ok((await found()).valuation_discount.includes(fields.valuation_discount))
    await shot('valuation-field-search')
    await list.locator('[role=option][data-value=valuation_discount]').click()
    assert.match(await field.innerText(), /現價低於中性合理價幅度\s*公司估值/)
    const text = await editor.innerText()
    assert.match(text, /中性合理價/)
    assert.doesNotMatch(text, /統計週/)
    await shot('valuation-condition')
    assert.deepEqual(errors, [])
    console.log('估值選股條件與市場欄位：通過')
  } catch (e) {
    await shot('failed')
    throw e
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
