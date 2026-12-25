// 快速選股 with a Pine script (user, 2026-12-26) against TestSitePreview: a
// script from the library or pasted, the phrases to tick, the run while its
// script is calculated, what each stock's candle says, and a refinement.
// Serve the fixture as for notify-tasks.cjs, then
// node tests/browser/screening-scripts.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const source = '//@version=6\nindicator("暮盤示範", overlay=true)\nif close > open\n    label.new(bar_index, high, "帶量主攻")'

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (name, target = page) => { if (out) { fs.mkdirSync(out, {recursive: true}); await target.screenshot({path: path.join(out, name + '.png')}) } }
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('快速選股')).first().click()
    const editor = page.locator('.screener-editor'), run = editor.getByRole('button', exact('開始選股'))
    await page.getByRole('button', exact('＋新增選股範本')).click()
    await editor.getByRole('button', exact('＋Pine 腳本文字')).click()
    const text = editor.locator('.script-text')
    await text.waitFor()
    await editor.locator('.condition-error', {hasText: '請選擇 Pine 腳本'}).first().waitFor()
    assert.equal(await run.isDisabled(), true)

    // An old script is refused in words; a good one is read.
    await text.getByRole('button', exact('貼上腳本原始碼')).click()
    await text.getByLabel('腳本名稱').fill('暮盤示範')
    const code = text.getByLabel('Pine Script 原始碼')
    await code.fill('//@version=5\nindicator("x")')
    await text.getByRole('button', exact('使用這份腳本')).click()
    await text.getByText(/只接受 \/\/@version=6/).waitFor()
    await code.fill(source)
    await shot('paste', text)
    await text.getByRole('button', exact('使用這份腳本')).click()
    const phrases = text.getByRole('group', {name: '要找的腳本文字'})
    await phrases.getByText('帶量主攻', {exact: true}).waitFor()
    assert.equal(await text.locator('.script-text-chosen b').innerText(), '暮盤示範')
    await editor.locator('.condition-error', {hasText: '請至少勾選一個'}).first().waitFor()
    await phrases.getByLabel(/帶量主攻/).check()
    await text.getByLabel('自訂關鍵字').fill('爆量')
    await text.getByLabel('自訂關鍵字').press('Enter')
    await phrases.getByText('爆量', {exact: true}).waitFor()
    await editor.getByText(/腳本「暮盤示範」的文字出現任一個：帶量主攻、爆量/).first().waitFor()
    await shot('condition', text)
    // One day at a time.
    await editor.getByLabel('日期模式').selectOption('recent')
    await editor.getByText(/一次計算一個分析日期/).first().waitFor()
    assert.equal(await run.isDisabled(), true)
    await editor.getByLabel('日期模式').selectOption('latest')
    // Only the script's condition: every stock waits for it.
    await editor.locator('.condition-child', {hasText: '比較條件'}).first().getByRole('button', exact('移除此條件')).click()
    await editor.getByLabel('範本名稱').fill('驗收腳本選股')
    await editor.getByRole('button', exact('保存範本')).click()
    await page.getByText('選股範本已保存').waitFor()
    await run.click()
    const go = page.getByRole('dialog').getByRole('button', {name: /執行|仍然/})
    await go.waitFor({timeout: 3000}).then(() => go.click(), () => {})

    const result = page.locator('.screening-result')
    await result.getByText(/腳本計算中，還有 \d+ 檔/).waitFor({timeout: 20000})
    await shot('running', result)
    await result.locator('.screening-state', {hasText: '已完成'}).waitFor({timeout: 60000})
    const rows = result.locator('.screening-table tbody tr')
    await rows.first().waitFor()
    const stocks = (await rows.locator('.screening-stock button').allInnerTexts()).map(name => name.slice(0, 4)).sort()
    assert.deepEqual(stocks, ['2317', '2330', '3008', '6488'])
    const tsmc = rows.filter({hasText: '2330'})
    assert.deepEqual(await tsmc.locator('.script-lines li').allInnerTexts(), ['【綜合】進多｜▲首次級距', '帶量主攻'])
    assert.deepEqual(await tsmc.locator('.script-lines li.found').allInnerTexts(), ['帶量主攻'])
    await shot('result', result)
    await tsmc.getByRole('button', exact('逐條判斷')).click()
    const detail = page.getByRole('dialog')
    await detail.locator('.script-lines li.found', {hasText: '帶量主攻'}).waitFor()
    await shot('detail', detail)
    await detail.getByRole('button', exact('關閉明細')).click()
    // Why a stock could not be judged.
    await result.getByRole('button', {name: /^未知/}).click()
    await rows.filter({hasText: '2603'}).getByText(/腳本無法計算：第 3 行/).waitFor()
    await rows.filter({hasText: '1102'}).getByText(/停牌或沒有成交/).waitFor()
    await result.getByRole('button', {name: /^符合/}).click()

    // The template opens again with its script and phrases.
    await page.getByRole('button', exact('＋新增選股範本')).click()
    await page.locator('.strategy-list').first().getByRole('button', {name: /驗收腳本選股/}).click()
    await phrases.getByLabel(/帶量主攻/).waitFor()
    assert.equal(await phrases.getByLabel(/帶量主攻/).isChecked(), true)
    // What the script really wrote is offered now.
    await phrases.getByText(/3 檔/).first().waitFor()

    // A refinement by the script of the stocks found: taken from what is there.
    await result.getByRole('button', {name: /^二次篩選/}).click()
    const refine = page.getByRole('dialog')
    await refine.getByRole('button', exact('＋Pine 腳本文字')).click()
    await refine.locator('.script-text').getByRole('button', exact('貼上腳本原始碼')).click()
    await refine.getByLabel('Pine Script 原始碼').fill(source)
    await refine.getByRole('button', exact('使用這份腳本')).click()
    await refine.getByLabel(/股票的 K 線上/).selectOption('none')
    await refine.getByLabel(/底部翻多/).check()
    await shot('refine', refine)
    await refine.getByRole('button', {name: /^執行二次篩選/}).click()
    await go.waitFor({timeout: 3000}).then(() => go.click(), () => {})
    await page.waitForFunction(() => document.querySelector('.screening-result h2')?.textContent.includes('二次篩選') && document.querySelector('.screening-state')?.textContent.includes('已完成'), null, {timeout: 60000})
    await page.waitForFunction(() => document.querySelectorAll('.screening-table tbody tr').length === 3)

    for (const width of [820, 390]) {
      await page.setViewportSize({width, height: 900})
      await page.waitForTimeout(300)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `sideways scroll at ${width}`)
      await shot('narrow-' + width, text)
      await shot('narrow-result-' + width, result)
    }
    assert.deepEqual(errors, [])
    console.log('screening-scripts ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
