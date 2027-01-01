// Searching the field list of a condition in 快速選股 and 策略研究: keywords
// narrow the grouped list, the keyboard picks, Escape and a click outside
// close it, and on a phone it stays inside the screen. Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/field-search.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {fieldValue} = require('./field-picker.cjs')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''

async function open(browser, options, address) {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(base + '/__qa/enter')
  await page.locator('.topbar,.phone-app').first().waitFor()
  await page.goto(base + address)
  return {context, page, errors}
}
// The wheel scrolls the list under a pointer that stays still (user, 2026-12-20:
// it stuck, as the highlighted field pulled the list back into sight).
async function wheelScrolls(page, list) {
  const box = await list.locator(".field-picker-list").boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + 40)
  const tops = []
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, 300)
    await page.waitForTimeout(200)
    tops.push(await list.locator(".field-picker-list").evaluate(el => el.scrollTop))
  }
  assert.ok(tops.every((top, i) => i === 0 ? top > 0 : top > tops[i - 1]) && tops.at(-1) > 1000, "scrollTop " + tops.join(","))
}
const shot = async (page, name) => { if (out) await page.screenshot({path: path.join(out, name + '.png')}) }

;(async () => {
  if (out) fs.mkdirSync(out, {recursive: true})
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    const {page, errors} = await open(browser, {viewport: {width: 1440, height: 1000}}, '/?screen_run=0')
    const editor = page.locator('.screener-editor')
    await editor.locator('.condition-editor').waitFor()
    const field = editor.locator('.is-leaf').first().getByRole('combobox', {name: '欄位或常數'}).first()
    assert.equal(await fieldValue(field), 'close')
    assert.match(await field.innerText(), /收盤價\s*價格與量能/)
    assert.equal(await field.getAttribute('aria-expanded'), 'false')

    // Opening shows every field in its group, with the search box focused.
    await field.click()
    const list = page.locator('.field-picker-popup')
    const search = list.getByRole('combobox', {name: '搜尋欄位'})
    assert.ok(await search.evaluate(el => el === document.activeElement))
    assert.equal(await field.getAttribute('aria-expanded'), 'true')
    const total = Number((await list.locator('.field-picker-count').innerText()).match(/共 (\d+) 個欄位/)[1])
    assert.ok(total > 100, `${total} fields`)
    assert.equal(await list.locator('[role=option]').count(), total + 1)
    assert.equal(await list.locator('[role=option][aria-selected=true]').getAttribute('data-value'), 'close')
    const groups = await list.locator('.field-picker-group').evaluateAll(els => els.map(e => e.firstChild.textContent))
    assert.ok(groups.includes('法人與主力') && groups.includes('技術指標'), groups.join('、'))
    await wheelScrolls(page, list)

    // Several words must all match; the matched words are marked.
    await search.fill('外資 5日')
    const found = await list.locator('[role=option]').evaluateAll(els => els.map(e => ({id: e.dataset.value, text: e.textContent})))
    assert.ok(found.length > 0 && found.length < 10, JSON.stringify(found))
    for (const o of found) assert.ok(o.text.includes('外資') && o.text.includes('5日'), o.text)
    assert.ok(found.some(o => o.id === 'foreign_net_lots5'))
    assert.match(await list.locator('.field-picker-count').innerText(), new RegExp(`找到 ${found.length} 個`))
    const marks = await list.locator('[role=option] mark').allInnerTexts()
    assert.ok(marks.includes('外資') && marks.includes('5日'), marks.join('、'))
    await shot(page, 'field-search-desktop')

    // The arrows move through the listed fields and Enter picks one.
    await search.press('ArrowDown')
    const second = await list.locator('[role=option].active').getAttribute('data-value')
    assert.equal(second, found[1].id)
    assert.equal(await search.getAttribute('aria-activedescendant'), await list.locator('[role=option].active').getAttribute('id'))
    await search.press('Enter')
    await list.waitFor({state: 'detached'})
    assert.equal(await fieldValue(field), second)
    assert.ok(await field.evaluate(el => el === document.activeElement))

    // Typing on the closed list opens it with that letter; full-width and
    // upper-case letters match as well.
    await field.press('r')
    await list.waitFor()
    assert.equal(await search.inputValue(), 'r')
    await search.fill('ＲＳＩ')
    assert.deepEqual(await list.locator('[role=option]').evaluateAll(els => els.map(e => e.dataset.value)), ['rsi'])
    await search.press('Enter')
    assert.equal(await fieldValue(field), 'rsi')

    // A word traders use finds the field named another way.
    await field.click()
    await search.fill('KD')
    const kd = await list.locator('[role=option]').evaluateAll(els => els.map(e => e.dataset.value))
    assert.ok(kd.includes('k') && kd.includes('d'), kd.join(','))

    // Nothing found says so; Escape closes the list and keeps the field.
    await search.fill('不存在的欄位名稱')
    assert.equal(await list.locator('[role=option]').count(), 0)
    assert.match(await list.locator('.field-picker-count').innerText(), /找不到符合「不存在的欄位名稱」的欄位/)
    await search.press('Escape')
    await list.waitFor({state: 'detached'})
    assert.equal(await fieldValue(field), 'rsi')

    // A click elsewhere closes it too; the fixed value is a choice like any other.
    await field.press('ArrowDown')
    await list.waitFor()
    await page.locator('.page-heading, h1').first().click({force: true})
    await list.waitFor({state: 'detached'})
    const right = editor.locator('.is-leaf').first().getByRole('combobox', {name: '欄位或常數'}).nth(1)
    await right.click()
    await search.fill('固定')
    await list.locator('[role=option][data-value="$constant"]').click()
    assert.equal(await fieldValue(right), '$constant')
    await editor.locator('.is-leaf').first().getByLabel('比較值', {exact: true}).waitFor()

    // 策略研究 uses the same list, fields it cannot use stay greyed out.
    await page.getByRole('button', {name: '策略研究', exact: true}).click()
    const strategy = page.locator('.strategy-editor')
    await strategy.locator('.condition-editor').first().waitFor()
    const entry = strategy.locator('.condition-editor').first().locator('.is-leaf').first().getByRole('combobox', {name: '欄位或常數'}).first()
    await entry.click()
    await wheelScrolls(page, list)
    await search.fill('持有報酬')
    const held = list.locator('[role=option][data-value="position_return"]')
    assert.equal(await held.getAttribute('aria-disabled'), 'true')
    assert.match(await held.innerText(), /僅停利、停損條件/)
    await held.click({force: true})
    assert.ok(await list.isVisible())
    await search.fill('投信 20日 張')
    await search.press('Enter')
    assert.match(await fieldValue(entry), /^trust_/)
    assert.deepEqual(errors, [])

    // On a phone the list fits the screen, above or below the field.
    const phone = await open(browser, {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true}, '/?screen_run=0')
    const small = phone.page.locator('.screener-editor .is-leaf').first().getByRole('combobox', {name: '欄位或常數'}).first()
    await small.scrollIntoViewIfNeeded()
    await small.tap()
    const sheet = phone.page.locator('.field-picker-popup')
    await sheet.waitFor()
    const box = await sheet.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box))
    assert.ok(box.height >= 200, JSON.stringify(box))
    await sheet.getByRole('combobox', {name: '搜尋欄位'}).fill('成交')
    await shot(phone.page, 'field-search-phone')
    await sheet.locator('[role=option][data-value="volume_lots"]').tap()
    assert.equal(await fieldValue(small), 'volume_lots')
    assert.deepEqual(phone.errors, [])
    console.log('Condition fields are found by keywords in 快速選股 and 策略研究.')
  } catch (e) {
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
