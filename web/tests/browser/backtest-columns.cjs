// 回測結果's round trips with the columns the member arranges (user,
// 2026-12-31: 「回測結果 顯示進場出場的列表 可以做想市場篩選欄位設定那樣？」),
// their values, order and file. Against TestSitePreview (see
// backtest-result.cjs): node tests/browser/backtest-columns.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', api = base + '/api/v1', out = process.argv[2] || '', exact = name => ({name, exact: true})
const widths = [[1920, 950], [1440, 900], [1100, 800], [768, 1000], [390, 844]]

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, acceptDownloads: true, reducedMotion: 'reduce'})
  let page
  const errors = [], asked = [], exported = []
  const json = async url => (await context.request.get(url)).json()
  const shot = async (name, target = page) => { if (out) { fs.mkdirSync(out, {recursive: true}); await target.screenshot({path: path.join(out, name + '.png')}) } }
  const open = async name => {
    if (page) await page.close()
    page = await context.newPage()
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', r => { if (/trade-values/.test(r.url())) asked.push(r.url()); if (/trips-export/.test(r.url())) exported.push(r.postDataJSON()) })
    await page.goto(base + '/__qa/enter')
    await page.getByRole('button', exact('回測結果')).click()
    await page.locator('.research-table').getByRole('button', {name}).first().click()
    await page.locator('.backtest-details table').waitFor()
  }
  const details = () => page.locator('.backtest-details'), table = () => details().locator('table.backtest-trips')
  const heads = async () => (await table().locator('thead th').allInnerTexts()).map(t => t.replace(/ [▼▲]$/, '').trim()).filter(Boolean)
  const column = async name => { const at = (await heads()).indexOf(name); assert.ok(at >= 0, name); return (await table().locator(`tbody tr:not(.backtest-evidence) td:nth-child(${at + 1})`).allInnerTexts()).map(t => t.trim()) }
  const dialog = () => page.getByRole('dialog', {name: '表格欄位'})
  const arrange = async work => { await details().getByRole('button', exact('欄位設定')).click(); await dialog().waitFor(); await work(dialog()); await dialog().getByRole('button', exact('完成')).click(); await dialog().waitFor({state: 'detached'}) }
  const tick = (d, name) => d.getByRole('checkbox', exact(name))
  // The answers, not the clock.
  const settled = async () => { await page.waitForFunction(() => !document.querySelector('.trip-values-state') && !document.querySelector('.trip-value.muted')) }
  try {
    await open(/驗收均線回測/)
    const run = (await json(api + '/backtests?page=1')).items.find(r => r.name === '驗收均線回測').id
    const analysis = await json(`${api}/backtests/${run}/analysis`)
    // A run that stopped halfway leaves its arrangement in the account.
    if ((await json(api + '/preferences/table-columns/backtest-trips')).columns) {
      await arrange(async d => { const restore = d.getByRole('button', exact('恢復預設')); if (await restore.isEnabled()) await restore.click() })
      await page.waitForTimeout(500); asked.length = 0; await open(/驗收均線回測/)
    }
    // As it was until a column is turned on, and nothing worked out for it.
    const standard = ['股票', '進場', '出場', '持有', '進出價', '張數', '報酬率', '損益', '出場原因']
    assert.deepEqual(await heads(), standard)
    await page.waitForTimeout(400)
    assert.deepEqual(asked, [])
    assert.match(await details().locator('.trip-column-bar').innerText(), /顯示 10／33 欄/)

    await arrange(async d => {
      assert.equal(await d.getByRole('checkbox').count(), 33)
      assert.equal(await tick(d, '布林位階').isChecked(), false)
      await tick(d, '布林位階').check(); await tick(d, '月線斜率').check(); await tick(d, '損益').uncheck()
      // To the front, one step at a time and by the keys of its grip.
      for (let i = 0; i < 6; i++) await d.getByRole('button', exact('上移 布林位階')).click()
      await d.getByRole('button', {name: /^移動 布林位階/}).focus()
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp')
      await shot('settings', d)
    })
    await settled()
    assert.deepEqual(await heads(), ['股票', '布林位階', '進場', '出場', '持有', '進出價', '張數', '報酬率', '出場原因', '月線斜率'])
    assert.ok(asked.length > 0)
    const {state, values} = await json(`${api}/backtests/${run}/trade-values`)
    assert.equal(state, 'ready')
    const valueOf = (symbol, signal, field) => values.values[`${symbol}|${signal}`][values.fields.indexOf(field)]
    const number = text => text === '—' ? null : Number(text.replaceAll(',', '').replace('%', ''))
    const both = text => text === '—' ? [null, null] : text.split(' → ').map(number)

    // Each cell is its own trip's, at the entry and at the exit.
    const matches = async () => {
      const [stocks, dates, cells] = [await column('股票'), await column('進場'), await column('布林位階')]
      return stocks.map((s, i) => {
        const symbol = s.match(/^\w+/)[0], signal = dates[i].match(/訊號 ([\d-]+)/)[1]
        const trip = analysis.round_trips.find(t => t.symbol === symbol && t.signal === signal)
        const [from, to] = both(cells[i])
        for (const [seen, want] of [[from, valueOf(symbol, trip.signal, 'boll_position')], [to, valueOf(symbol, trip.exit_signal, 'boll_position')]]) assert.ok(want === null ? seen === null : Math.abs(seen - want) <= .00501, `${symbol} ${signal} ${cells[i]} ${want}`)
        return valueOf(symbol, trip.signal, 'boll_position')
      })
    }
    assert.ok((await matches()).length > 5)
    // By the entry's value, from its larger end and back, over the pages.
    const sorted = (list, desc) => list.every((v, i) => !i || v === null || list[i - 1] !== null && (desc ? list[i - 1] >= v : list[i - 1] <= v))
    await table().getByRole('button', {name: '布林位階'}).click()
    const largest = await matches()
    assert.ok(sorted(largest, true), String(largest))
    if (analysis.round_trips.length > 50) {
      await details().getByRole('button', exact('下一頁')).click()
      const next = await matches()
      assert.ok(sorted([...largest, ...next], true))
      await details().getByRole('button', exact('上一頁')).click()
    }
    await table().getByRole('button', {name: '布林位階'}).click()
    assert.ok(sorted(await matches(), false))

    // The file has the trips listed, in the order and the columns shown.
    const save = async () => { const [download] = await Promise.all([page.waitForEvent('download'), details().getByRole('button', exact('匯出 Excel')).click()]); return download }
    await details().getByRole('button', exact('只看獲利')).click()
    let file = await save()
    assert.match(file.suggestedFilename(), /^暮盤_驗收均線回測_v\d+_每趟交易_\d+\.xlsx$/)
    assert.ok(fs.statSync(await file.path()).size > 4000)
    let sent = exported.at(-1)
    assert.deepEqual(sent.columns, ['boll_position', 'entry', 'exit', 'held_days', 'prices', 'shares', 'return', 'reason', 'set', 'ma20_slope'])
    const wins = analysis.round_trips.map((t, i) => [t, i]).filter(([t]) => t.profit > 0)
    assert.deepEqual([...sent.trips].sort((a, b) => a - b), wins.map(([, i]) => i))
    assert.ok(sorted(sent.trips.map(i => valueOf(analysis.round_trips[i].symbol, analysis.round_trips[i].signal, 'boll_position')), false))
    // 條件值 opens under the row, as wide as the table.
    await table().getByRole('button', exact('條件值')).first().click()
    await table().locator('.backtest-evidence-body h4').first().waitFor()
    assert.equal(await table().locator('.backtest-evidence td').getAttribute('colspan'), String((await heads()).length + 1))
    await shot('trips', details())

    // Kept in the account: another device (no local copy) shows the same, in any backtest.
    await page.evaluate(() => localStorage.removeItem('twstock:backtest-trip-columns'))
    asked.length = 0
    await open(/驗收兩套回測 · v/)
    await page.waitForFunction(() => document.querySelector('.backtest-details thead th:nth-child(2)')?.innerText.startsWith('布林位階'))
    await settled()
    assert.deepEqual(await heads(), ['股票', '布林位階', '進場', '出場', '持有', '進出價', '張數', '報酬率', '出場原因', '套別', '月線斜率'])
    assert.ok(new Set(asked).size === 1)
    // 期末持倉 has the values after its own columns, up to the last day; the file has the trips as they were listed.
    const second = Number(asked[0].match(/backtests\/(\d+)/)[1]), [held, kept] = await Promise.all([json(`${api}/backtests/${second}/analysis`), json(`${api}/backtests/${second}/trade-values`)])
    assert.ok(held.open_positions.length > 1, 'a backtest with positions still open')
    await details().getByRole('button', exact('只看虧損')).click()
    await save()
    sent = exported.at(-1)
    await details().getByRole('tab', {name: /期末持倉/}).click()
    assert.deepEqual((await heads()).slice(-3), ['未實現損益', '布林位階', '月線斜率'])
    const cells = await column('布林位階')
    held.open_positions.forEach((p, i) => both(cells[i]).forEach((seen, k) => {
      const want = kept.values.values[`${p.symbol}|${k ? kept.values.last : p.signal}`][kept.values.fields.indexOf('boll_position')]
      assert.ok(Math.abs(seen - want) <= .00501, `${p.symbol} ${cells[i]} ${want}`)
    }))
    await shot('open', details())
    await save()
    assert.deepEqual(exported.at(-1), sent)
    await details().getByRole('tab', {name: /每趟交易/}).click()
    // Sorted by a column and then hidden: the trips go back to their exits.
    await table().getByRole('button', {name: '月線斜率'}).click()
    await arrange(async d => { await tick(d, '月線斜率').uncheck(); await tick(d, '布林位階').uncheck() })
    assert.equal(await table().locator('th[aria-sort="descending"]').innerText(), '出場 ▼')

    // Everything shown: the table scrolls in its own box, at every width and in both themes.
    await arrange(async d => { await d.getByRole('button', exact('全部顯示')).click() })
    await settled()
    assert.equal((await heads()).length, 33)
    for (const theme of ['dark', 'light']) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t }, theme)
      for (const [width, height] of widths) {
        await page.setViewportSize({width, height}); await page.waitForTimeout(150)
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0, `${width}: the page scrolls sideways`)
        const box = await details().locator('.table-scroll').first().evaluate(e => [e.scrollWidth, e.clientWidth])
        assert.ok(box[0] > box[1], 'all of the columns are wider than the page')
        // The stock stays in sight with the last column.
        const stock = await details().locator('.table-scroll').first().evaluate(e => { e.scrollLeft = 1e6; const row = e.querySelector('tbody tr'); row.scrollIntoView({block: 'center'}); const box = e.getBoundingClientRect(), first = row.cells[0].getBoundingClientRect(); const at = document.elementFromPoint(first.left + 8, first.top + 12); return [Math.round(first.left - box.left), row.cells[0].contains(at), e.scrollLeft > 0] })
        assert.deepEqual(stock, [0, true, true], `${width}: ${stock}`)
        await shot(`all-${theme}-${width}`, details())
        await details().locator('.table-scroll').first().evaluate(e => { e.scrollLeft = 0 })
        await details().getByRole('button', exact('欄位設定')).click(); await dialog().waitFor()
        const d = await dialog().boundingBox()
        assert.ok(d.x >= 0 && d.y >= 0 && d.x + d.width <= width && d.y + d.height <= height, `${width}: ${JSON.stringify(d)}`)
        await shot(`settings-${theme}-${width}`)
        await dialog().getByRole('button', exact('完成')).click()
      }
    }
    await page.setViewportSize({width: 1440, height: 1000})
    await arrange(async d => { await d.getByRole('button', exact('恢復預設')).click() })
    assert.deepEqual(await heads(), [...standard, '套別'])
    assert.deepEqual(errors, [])
    console.log('backtest columns ok')
  } catch (e) {
    if (out && page) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, 'failed.png'), fullPage: true}) }
    throw e
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
