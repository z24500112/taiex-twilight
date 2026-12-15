// 盤中價 fields in 快速選股 (intraday-fields-v1): a field of the 盤中價 group
// takes a time (最新, a fixed time or any minute), the summary shows it, the
// 今天盤中 date mode asks for such a field, and 策略研究 takes them at a time
// from 09:01 to 13:25 (research-v19). Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/intraday-screening.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {pickField, fieldOptions, fieldValue} = require('./field-picker.cjs')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''

async function open(browser, options, address) {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(base + '/__qa/enter')
  await page.locator('.topbar').waitFor()
  await page.goto(base + address)
  return {context, page, errors}
}
const shot = async (page, name) => { if (out) await page.screenshot({path: path.join(out, name + '.png'), fullPage: false}) }

;(async () => {
  if (out) fs.mkdirSync(out, {recursive: true})
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    const {page, errors} = await open(browser, {viewport: {width: 1440, height: 1000}}, '/?screen_run=0')
    const editor = page.locator('.screener-editor')
    await editor.locator('.condition-editor').waitFor()
    const leaf = editor.locator('.is-leaf').first()
    const field = leaf.getByRole('combobox', {name: '欄位或常數'}).first()

    // The 盤中價 group lists its fields; 「即時」 finds them too.
    const options = await fieldOptions(field)
    const intraday = options.filter(o => o.group === '盤中價').map(o => o.id)
    assert.deepEqual(intraday.sort(), ['intraday_change', 'intraday_high', 'intraday_low', 'intraday_price', 'intraday_volume_lots', 'intraday_volume_ratio', 'intraday_vwap'])
    await pickField(field, 'intraday_price', '即時 價')
    assert.equal(await fieldValue(field), 'intraday_price')

    // A 盤中價 field takes a time, 「最新」 first; its advanced options are gone.
    const time = leaf.getByRole('combobox', {name: '時間點'})
    assert.equal(await time.inputValue(), 'latest')
    assert.equal(await leaf.locator('.operand-advanced').count(), 1, 'only the right operand keeps its advanced options')
    const summary = editor.locator('.condition-summary').first()
    await time.selectOption('10:00')
    assert.match(await summary.innerText(), /盤中價（10:00）/)

    // Any minute: 「自訂時間」 opens a time input.
    await time.selectOption('custom')
    const custom = leaf.getByLabel('自訂時間')
    await custom.waitFor()
    assert.equal(await custom.inputValue(), '10:00')
    await custom.fill('10:45')
    assert.match(await summary.innerText(), /盤中價（10:45）/)
    assert.equal(await time.inputValue(), 'custom')
    await shot(page, 'intraday-field-time')

    // 今天盤中 explains itself and runs with a 盤中價 field.
    const mode = editor.getByLabel('日期模式')
    await mode.selectOption('intraday')
    assert.match(await editor.locator('.screener-intraday-note').innerText(), /條件須含「盤中價」欄位/)
    const start = page.getByRole('button', {name: '開始選股'})
    assert.equal(await start.isDisabled(), false)
    await shot(page, 'intraday-date-mode')

    // Without one it says why it cannot run.
    await pickField(field, 'close', '收盤價')
    assert.equal(await leaf.getByRole('combobox', {name: '時間點'}).count(), 0)
    await page.getByRole('status').filter({hasText: '今天盤中需要至少一個盤中價欄位'}).waitFor()
    assert.equal(await start.isDisabled(), true)
    assert.deepEqual(errors, [])

    // 策略研究 (research-v19) takes them at a time from 09:01 to 13:25.
    await page.getByRole('button', {name: '策略研究', exact: true}).click()
    const strategy = page.locator('.strategy-editor')
    await strategy.locator('.condition-editor').first().waitFor()
    const entryLeaf = strategy.locator('.condition-editor').first().locator('.is-leaf').first()
    const entry = entryLeaf.getByRole('combobox', {name: '欄位或常數'}).first()
    const choices = (await fieldOptions(entry)).filter(o => o.group === '盤中價')
    assert.equal(choices.length, 7)
    assert.ok(choices.every(o => !o.disabled), JSON.stringify(choices))
    await pickField(entry, 'intraday_price', '盤中價') // 元, as the 20-day average it is compared with
    await page.getByText('策略的盤中價須選 09:01～13:25 的時間點').first().waitFor()
    await entryLeaf.getByRole('combobox', {name: '時間點'}).selectOption('10:00')
    await page.getByText('策略的盤中價須選 09:01～13:25 的時間點').first().waitFor({state: 'detached'})
    await shot(page, 'intraday-strategy')
    // The sort cannot read them.
    const sort = strategy.locator('.strategy-sort').getByRole('combobox', {name: '欄位或常數'}).first()
    assert.equal((await fieldOptions(sort)).filter(o => o.group === '盤中價').length, 0)
    assert.deepEqual(errors, [])

    // On a phone the time sits under the field, inside the screen.
    const phone = await open(browser, {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true}, '/?screen_run=0')
    const small = phone.page.locator('.screener-editor .is-leaf').first()
    await pickField(small.getByRole('combobox', {name: '欄位或常數'}).first(), 'intraday_volume_ratio', '量比')
    const phoneTime = small.getByRole('combobox', {name: '時間點'})
    await phoneTime.scrollIntoViewIfNeeded()
    const box = await phoneTime.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box))
    await shot(phone.page, 'intraday-phone')
    assert.deepEqual(phone.errors, [])
    console.log('盤中價 fields take a time in 快速選股 and 策略研究, and 今天盤中 asks for one.')
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exit(1) })
