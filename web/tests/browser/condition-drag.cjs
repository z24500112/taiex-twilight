// Moving condition blocks in the condition editor by dragging: between
// groups, within a group, into a group, by the title bar, with the keyboard
// and by touch. Against TestSitePreview:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/condition-drag.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const {pickField,fieldValue} = require('./field-picker.cjs')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

async function open(browser, options) {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(base + '/__qa/enter')
  await page.locator('.topbar,.phone-app').first().waitFor()
  // The address opens the quick screening page itself, on any width.
  await page.goto(base + '/?screen_run=0')
  const editor = page.locator('.screener-editor')
  await editor.locator('.condition-editor').waitFor()
  return {context, page, editor, errors}
}

// The conditions of the screenshot: one condition, then an OR group of two.
async function build(editor) {
  const block = id => editor.locator(`[data-condition-path="${id}"]`)
  const operand = async (id, field) => {
    await pickField(block(id).getByLabel('欄位或常數').nth(0),field)
    await pickField(block(id).getByLabel('欄位或常數').nth(1),'$constant')
  }
  await operand('0', 'close')
  await block('0').getByLabel('比較值', {exact: true}).fill('150')
  await block('').locator(':scope > .condition-children > .condition-actions').getByRole('button', exact('＋新增群組')).click()
  await block('1').getByLabel('群組關係').selectOption('or')
  await operand('1.0', 'volume_lots')
  await block('1').locator(':scope > .condition-children > .condition-actions').getByRole('button', exact('＋新增條件')).click()
  await operand('1.1', 'amount')
  return block
}

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  try {
    // Tall enough for every block: the pointer reaches each without the view scrolling.
    const {page, editor, errors} = await open(browser, {viewport: {width: 1440, height: 2400}})
    const shot = async name => {
      if (!out) return
      fs.mkdirSync(out, {recursive: true})
      await page.screenshot({path: path.join(out, name + '.png')})
    }
    const block = await build(editor)
    const summary = () => editor.locator('.condition-summary').innerText()
    const handle = id => block(id).locator(':scope > .condition-top .condition-drag')
    const line = editor.locator('.condition-drop-line'), ghost = editor.locator('.condition-ghost')
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 任一符合 OR（成交張數 大於 0 或 成交金額 大於 0））')
    assert.equal(await handle('').count(), 0, 'the root has nowhere to go')
    assert.equal(await editor.locator('.condition-drag').count(), 4)

    // Holds a block by a grip and carries it over a point of another block.
    const carry = async (grip, target, where) => {
      const from = await grip.boundingBox(), to = await target.boundingBox()
      const y = where === 'top' ? to.y + Math.min(28, to.height / 4) : where === 'bottom' ? to.y + to.height - Math.min(28, to.height / 4) : to.y + to.height / 2
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2 + 12, {steps: 3})
      await page.mouse.move(to.x + to.width / 2, y, {steps: 14})
    }

    // 成交金額 leaves the OR group for the place above the single condition.
    await carry(handle('1.1'), block('0'), 'top')
    assert.equal(await line.count(), 1)
    assert.ok(await block('').locator(':scope > .condition-children > .condition-child').first().locator(':scope > .condition-drop-line').count(), 'the line is above the first condition')
    assert.equal(await ghost.innerText(), '成交金額 大於 0')
    assert.equal(await ghost.evaluate(el => el.classList.contains('blocked')), false)
    assert.ok(await block('1.1').evaluate(el => el.classList.contains('is-dragged')))
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 任一符合 OR（成交張數 大於 0 或 成交金額 大於 0））', 'nothing moves before the release')
    await shot('condition-drag-over')
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（成交金額 大於 0 且 收盤價 大於 150 且 任一符合 OR（成交張數 大於 0））')
    assert.equal(await line.count() + await ghost.count(), 0)
    assert.ok(await handle('0').evaluate(el => el === document.activeElement), 'the moved block keeps the focus')
    // Its values came along.
    assert.equal(await fieldValue(block('0').getByLabel('欄位或常數').nth(0)), 'amount')

    // The group's last condition goes below 收盤價: the empty group goes with it.
    await carry(handle('2.0'), block('1'), 'bottom')
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（成交金額 大於 0 且 收盤價 大於 150 且 成交張數 大於 0）')
    assert.equal(await editor.locator('.condition-group.is-group').count(), 1)

    // Into a group, after the condition it holds; by the title bar instead of the grip.
    await block('').locator(':scope > .condition-children > .condition-actions').getByRole('button', exact('＋新增群組')).click()
    await carry(block('0').locator(':scope > .condition-top b'), block('3.0'), 'bottom')
    assert.ok(await block('3').evaluate(el => el.classList.contains('is-landing')))
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 成交張數 大於 0 且 全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20) 且 成交金額 大於 0））')

    // A group does not go into itself: no line, a greyed label, nothing changes.
    await carry(handle('2'), block('2.1'), 'top')
    assert.equal(await line.count(), 0)
    assert.equal(await ghost.evaluate(el => el.classList.contains('blocked')), true)
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 成交張數 大於 0 且 全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20) 且 成交金額 大於 0））')
    // Escape gives the block back.
    await carry(handle('0'), block('1'), 'bottom')
    assert.equal(await line.count(), 1)
    await page.keyboard.press('Escape')
    assert.equal(await line.count() + await ghost.count(), 0)
    await page.mouse.up()
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 成交張數 大於 0 且 全部符合 AND（收盤價 大於 簡單移動平均線 SMA(20) 且 成交金額 大於 0））')
    // A click on a grip, and the controls of a title bar, move nothing.
    await handle('1').click()
    await block('2').getByLabel('群組關係').selectOption('or')
    assert.equal(await summary(), '全部符合 AND（收盤價 大於 150 且 成交張數 大於 0 且 任一符合 OR（收盤價 大於 簡單移動平均線 SMA(20) 或 成交金額 大於 0））')

    // The arrow keys walk a block through the places in reading order.
    await handle('0').focus()
    const steps = []
    for (let i = 0; i < 4; i++) { await page.keyboard.press('ArrowDown'); steps.push(await summary()) }
    assert.deepEqual(steps, [
      '全部符合 AND（成交張數 大於 0 且 收盤價 大於 150 且 任一符合 OR（收盤價 大於 簡單移動平均線 SMA(20) 或 成交金額 大於 0））',
      '全部符合 AND（成交張數 大於 0 且 任一符合 OR（收盤價 大於 150 或 收盤價 大於 簡單移動平均線 SMA(20) 或 成交金額 大於 0））',
      '全部符合 AND（成交張數 大於 0 且 任一符合 OR（收盤價 大於 簡單移動平均線 SMA(20) 或 收盤價 大於 150 或 成交金額 大於 0））',
      '全部符合 AND（成交張數 大於 0 且 任一符合 OR（收盤價 大於 簡單移動平均線 SMA(20) 或 成交金額 大於 0 或 收盤價 大於 150））',
    ])
    assert.ok(await handle('1.2').evaluate(el => el === document.activeElement), 'the focus follows the block')
    await page.keyboard.press('ArrowUp')
    assert.equal(await summary(), steps[2])
    assert.equal(await editor.locator('.condition-moved').innerText(), '已移動：收盤價 大於 150')
    await shot('condition-drag-done')

    // The moved conditions are what a screening sends.
    const started = page.waitForResponse(r => r.url().endsWith('/screening-runs') && r.request().method() === 'POST')
    await editor.getByRole('button', exact('開始選股')).click()
    const sent = (await started).request().postDataJSON().definition.condition
    assert.deepEqual(sent.children.map(c => c.left?.field || c.op), ['volume_lots', 'or'])
    assert.deepEqual(sent.children[1].children.map(c => [c.left.field, c.right.field || c.right.value]), [['close', 'sma'], ['close', 150], ['amount', 0]])
    assert.deepEqual(errors, [])

    // A phone: the grip moves a block under a finger.
    const phone = await open(browser, {viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true})
    const small = await build(phone.editor)
    const touch = await phone.context.newCDPSession(phone.page)
    const grip = phone.editor.locator('[data-condition-path="1.1"] > .condition-top .condition-drag')
    await grip.scrollIntoViewIfNeeded()
    // The grip well down the screen, so the block above it shows its upper half below the top bar, and above what stays at the foot.
    let from = await grip.boundingBox()
    if (Math.abs(from.y - 560) > 1) { await phone.page.evaluate(distance => scrollBy(0, distance), from.y - 560); from = await grip.boundingBox() }
    const over = await small('1.0').boundingBox()
    const landing = Math.max(over.y + over.height / 4, 130)
    assert.ok(landing < over.y + over.height / 2 && landing < from.y - 40, `upper half of the block above: ${landing} in ${over.y}+${over.height}, grip ${from.y}`)
    const finger = (type, x, y) => touch.send('Input.dispatchTouchEvent', {type, touchPoints: type === 'touchEnd' ? [] : [{x, y}]})
    const x = from.x + from.width / 2, y = from.y + from.height / 2
    await finger('touchStart', x, y)
    for (let i = 1; i <= 12; i++) await finger('touchMove', x + 4, y + (landing - y) * i / 12)
    assert.equal(await phone.editor.locator('.condition-drop-line').count(), 1)
    await finger('touchEnd')
    assert.equal(await phone.editor.locator('.condition-summary').innerText(), '全部符合 AND（收盤價 大於 150 且 任一符合 OR（成交金額 大於 0 或 成交張數 大於 0））')
    assert.deepEqual(phone.errors, [])
    console.log('Condition blocks move by grip, title bar, keyboard and touch.')
  } catch (e) {
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
