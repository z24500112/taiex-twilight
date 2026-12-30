// K線標籤 on the stock page (user, 2026-12-30) against TestSitePreview: a script
// from the library or pasted, its texts to pick from, the tags on the daily
// and the minute candles, and the same texts as 進階分析 draws.
// Serve the fixture as for layout-audit.cjs, then
// node tests/browser/chart-tags.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
// Labels above and below, of several lines, one that changes with every
// calculation of the last candle, markers, and a higher timeframe.
const source = `//@version=6
indicator("標籤示範", overlay=true, max_labels_count=500)
up = ta.crossover(close, ta.sma(close, 5))
down = ta.crossunder(close, ta.sma(close, 5))
if up
    label.new(bar_index, low, "買進\\n收 " + str.tostring(close), style=label.style_label_up, tooltip="站上 5 日線")
if down
    label.new(bar_index, high, "賣出")
if bar_index % 40 == 7
    label.new(bar_index, high, "每四十根，文字刻意寫得很長很長很長很長很長很長")
plotshape(close > open and bar_index % 25 == 0, "圖形", shape.triangleup, location.belowbar, text="圖形")
if barstate.islast
    label.new(bar_index + 2, high, "現況 " + str.tostring(request.security(syminfo.tickerid, "1W", close[1], lookahead=barmerge.lookahead_on)))
`

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}})
  const page = await context.newPage(), errors = [], asked = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => asked.push(new URL(r.url()).pathname))
  const shot = async (name, target = page) => { if (out) { fs.mkdirSync(out, {recursive: true}); await target.screenshot({path: path.join(out, name + '.png')}) } }
  // What each calculation says it has written, whoever asked for it: the page
  // and 進階分析 speak to the engine by the same messages.
  await page.addInitScript(() => {
    const own = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage'), runs = window.qaRuns = []
    const post = MessagePort.prototype.postMessage
    const of = new WeakMap()
    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (message?.kind === 'execute') { const run = {bars: message.request.bars.length, timeframe: message.request.market.timeframe, labels: null}; runs.push(run); of.set(this, run) }
      return post.call(this, message, ...rest)
    }
    Object.defineProperty(MessagePort.prototype, 'onmessage', {...own, set(listener) {
      own.set.call(this, event => {
        const run = of.get(this), value = event.data?.kind === 'model' && (event.data.value ?? event.data.patch?.v)
        if (run && value?.labels) run.labels = JSON.stringify(value.labels.map(({x, y, xloc, yloc, text, style, tooltip}) => [x, y, xloc, yloc, text, style, tooltip]))
        return listener(event)
      })
    }})
  })
  const api = (method, url, body) => page.evaluate(async ([method, url, body]) => {
    const me = await (await fetch('/api/v1/auth/me')).json()
    const r = await fetch('/api/v1' + url, {method, headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf ?? me.csrf_token ?? me.user?.csrf ?? ''}, body: body && JSON.stringify(body)})
    return {status: r.status, body: await r.json()}
  }, [method, url, body])
  const open = async query => { await page.goto(base + '/?symbol=2330&' + query); await page.locator('.workbench').waitFor() }
  const tags = page.locator('[data-testid=chart-tags] > g')
  const bar = page.locator('.chart-tags-bar'), dialog = page.locator('.chart-tag-dialog')
  const settled = () => page.waitForFunction(() => { const chips = [...document.querySelectorAll('.chart-tag-chip.is-enabled strong')]; return chips.length && chips.every(c => /^\d+$/.test(c.textContent)) }, null, {timeout: 60_000})
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    for (const tag of (await api('GET', '/chart-tags')).body.items) await api('DELETE', '/chart-tags/' + tag.id)

    // Without tags the page reads no engine.
    asked.length = 0
    await open('mode=daily')
    await bar.getByText('用 Pine 腳本或快速選股，把你要的標籤標在 K 線上').waitFor()
    await page.waitForTimeout(1500)
    assert.deepEqual(asked.filter(p => /pine-engine|pine-rust-worker|pine-runtime|chart-tag-engine|ChartTagDialog/.test(p)), [])

    // A 快速選股 template says 進場 on the days it selects the stock, without an engine.
    const condition = {op: 'and', children: [{op: 'gt', left: {field: 'close'}, right: {field: 'sma', period: 20}}]}
    const template = {markets: ['twse'], symbols: [], condition, sort: {field: 'close'}, descending: true}
    const screener = (await api('POST', '/screeners', {name: '標籤用範本', definition: template})).body.id
    const timed = (await api('POST', '/screeners', {name: '盤中範本', definition: {...template, condition: {op: 'gt', left: {field: 'intraday_price', at: '10:00'}, right: {value: 1}}}})).body.id
    const end = await page.evaluate(() => document.querySelector('.price-chart').dataset.visibleTo)
    const days = (await api('GET', `/screeners/${screener}/days?symbol=2330&end=${end}`)).body.days
    assert.ok(days.length > 20)
    await bar.getByRole('button', exact('K線標籤')).click()
    await dialog.getByText('快速選股', {exact: true}).click()
    await dialog.getByRole('button', exact('儲存')).click()
    await dialog.getByText('請選擇快速選股範本。').waitFor()
    const choice = dialog.getByLabel('從我的快速選股範本選擇')
    assert.equal(await choice.locator('option', {hasText: '盤中範本'}).evaluate(o => o.disabled && o.textContent.includes('盤中價')), true)
    await choice.selectOption({label: '標籤用範本'})
    await dialog.getByText(`這檔股票共有 ${days.length} 天被選中，最近一次是 ${days.at(-1).replaceAll('-', '/')}。`).waitFor()
    assert.equal(await dialog.getByLabel('標籤名稱').inputValue(), '標籤用範本')
    await shot('screener', dialog)
    await dialog.getByRole('button', exact('儲存')).click()
    await dialog.getByText('已儲存').waitFor()
    assert.equal(await dialog.getByText('Pine 腳本', {exact: true}).count(), 0, '已存的標籤不能改來源')
    await dialog.getByRole('button', exact('關閉')).click()
    await settled()
    assert.equal(Number(await bar.locator('.chart-tag-chip strong').innerText()), days.length)
    const from = await page.evaluate(() => document.querySelector('.price-chart').dataset.visibleFrom)
    const entries = await tags.evaluateAll(all => all.map(g => [g.dataset.date, g.dataset.side, g.dataset.shown, g.querySelector('text')?.textContent ?? '']))
    assert.deepEqual(entries.map(e => e[0]), days.filter(day => day >= from))
    assert.ok(entries.every(e => e[1] === 'below' && (e[2] === 'dot' || e[3] === '進場')) && entries.some(e => e[3] === '進場'))
    await shot('screener-chart', page.locator('.chart-canvas'))
    await page.getByTestId('candle-plot').focus()
    await page.keyboard.press('Home')
    await page.keyboard.press('End')
    // Not on the minute candles; the template deleted, the tag says so.
    await open('mode=intraday&interval=5')
    await bar.getByText('這個週期沒有設定標籤').waitFor()
    assert.equal(await page.locator('.chart-tag-chip').count(), 0)
    assert.deepEqual(asked.filter(p => /pine-engine|pine-rust-worker|pine-runtime|chart-tag-engine/.test(p)), [])
    await api('DELETE', '/screeners/' + screener)
    await open('mode=daily')
    await page.locator('.chart-tags .notice.error', {hasText: '這個選股範本已經刪除，請換一個'}).waitFor()
    await api('DELETE', '/screeners/' + timed)
    for (const tag of (await api('GET', '/chart-tags')).body.items) await api('DELETE', '/chart-tags/' + tag.id)
    await open('mode=daily')
    await bar.getByText('用 Pine 腳本或快速選股，把你要的標籤標在 K 線上').waitFor()

    // A script that is none of the charts' is refused in words.
    await bar.getByRole('button', exact('K線標籤')).click()
    await dialog.waitFor()
    await dialog.getByRole('button', exact('儲存')).click()
    await dialog.getByText('請選擇或貼上 Pine 腳本。').waitFor()
    await shot('problem', dialog)
    await dialog.getByRole('button', exact('貼上腳本原始碼')).click()
    await dialog.getByLabel('Pine Script 原始碼').fill('//@version=5\nindicator("x")')
    await dialog.getByRole('button', exact('使用這份腳本')).click()
    await dialog.getByText(/只接受 \/\/@version=6/).waitFor()

    // Pasted: the chart behind calculates it, and offers what it wrote.
    await dialog.getByRole('button', exact('換一份腳本')).click()
    await dialog.getByRole('button', exact('貼上腳本原始碼')).click()
    await dialog.getByLabel('Pine Script 原始碼').fill(source)
    await dialog.getByRole('button', exact('使用這份腳本')).click()
    await dialog.getByText(/這檔股票的 日 K 上共有 \d+ 個標籤/).waitFor({timeout: 60_000})
    await dialog.getByLabel('標籤名稱').fill('買點')
    await dialog.getByLabel('自訂關鍵字').fill('買進')
    await dialog.getByLabel('自訂關鍵字').press('Enter')
    await dialog.getByRole('group', {name: '要找的標籤文字'}).getByText(/這檔股票 \d+ 根/).first().waitFor()
    await shot('settings', dialog)
    await dialog.getByText('綠', {exact: true}).click()
    await dialog.getByLabel('5 分', {exact: true}).check()
    await dialog.getByRole('button', exact('儲存')).click()
    await dialog.getByText('已儲存').waitFor()
    // A second one with the same script: it is calculated once.
    await dialog.getByRole('button', exact('＋ 新增一組')).click()
    await dialog.getByRole('button', exact('貼上腳本原始碼')).click()
    await dialog.getByLabel('Pine Script 原始碼').fill(source)
    await dialog.getByRole('button', exact('使用這份腳本')).click()
    await dialog.getByLabel('標籤名稱').fill('全部')
    await dialog.getByLabel(/全部標籤都顯示/).check()
    await dialog.getByLabel('5 分', {exact: true}).check()
    await dialog.getByRole('button', exact('儲存')).click()
    await dialog.getByText('已儲存').waitFor()
    // Unsaved changes are asked about; Esc closes the dialog, not the page.
    await dialog.getByLabel('標籤名稱').fill('改了')
    await page.keyboard.press('Escape')
    await page.getByText('放棄還沒儲存的修改？').waitFor()
    await page.getByRole('button', exact('放棄修改')).click()
    await dialog.waitFor({state: 'detached'})
    assert.equal(await page.locator('.workbench').count(), 1)

    // On the daily candles.
    await settled()
    assert.ok(await tags.count() > 5)
    const texts = await tags.evaluateAll(all => all.map(g => [g.dataset.tag, g.dataset.date, g.dataset.side, g.dataset.shown, [...g.querySelectorAll('text')].map(t => t.textContent).join('|')]))
    const [first, second] = [...new Set(texts.map(t => t[0]))].sort((a, b) => a - b)
    assert.ok(texts.some(t => t[0] === first && t[4] === '買進') && texts.every(t => t[0] !== first || t[2] === 'below' && (t[4] === '買進' || t[3] === 'dot')))
    assert.ok(texts.some(t => t[0] === second && t[4] === '賣出') && !texts.some(t => t[0] === second && t[4] === '買進') && !texts.some(t => t[0] === first && t[4].includes('賣出')))
    await shot('daily')
    // The whole text of a day that is held.
    const day = texts.filter(t => t[0] === first && t[3] === 'text').at(-1)[1]
    await page.getByTestId('candle-plot').scrollIntoViewIfNeeded()
    await shot('daily-chart', page.locator('.chart-canvas'))
    const at = await page.locator(`[data-testid=chart-tags] > g[data-date="${day}"][data-tag="${first}"] polyline`).first().evaluate(line => { const p = line.points[0], m = line.getScreenCTM(); return {x: p.x * m.a + m.e, y: p.y * m.d + m.f} })
    await page.mouse.move(at.x, at.y - 6)
    await page.getByTestId('candle-tooltip').getByText('站上 5 日線').first().waitFor()
    await page.mouse.click(at.x, at.y - 6)
    await page.getByTestId('chart-tag-held').getByText('站上 5 日線').first().waitFor()
    assert.match(await page.getByTestId('chart-tag-held').innerText(), /買進\n收 /)
    await shot('held')
    // All of them in a dialog: of one tag, by a word, and from a row to its candle.
    const listed = bar.getByRole('button', exact('標籤清單'))
    await listed.click()
    const list = page.locator('dialog.chart-tag-list'), entry = list.locator('ol button')
    const counts = (await bar.locator('.chart-tag-chip strong').allInnerTexts()).map(Number)
    await list.getByText(`共 ${counts[0] + counts[1]} 筆`).waitFor()
    assert.equal(await entry.count(), Math.min(100, counts[0] + counts[1]))
    const when = await list.locator('ol time').allInnerTexts()
    assert.deepEqual(when, [...when].sort().reverse())
    await shot('list')
    await list.getByRole('group', {name: '只看哪一組'}).getByRole('button', {name: /買點/}).click()
    await list.getByText(`共 ${counts[0]} 筆`).waitFor()
    await list.getByLabel('搜尋標籤文字').fill('站上 5 日線')
    await list.getByText(`共 ${counts[0]} 筆`).waitFor()
    assert.match(await entry.last().innerText(), /買進\s+收 [\s\S]*站上 5 日線/)
    const oldest = (await list.locator('ol time').last().innerText()).replaceAll('/', '-')
    await entry.last().click()
    await list.waitFor({state: 'detached'})
    await page.waitForFunction(day => document.querySelector('.candle-info').dataset.selectedDate === day && document.querySelector('.price-chart').dataset.visibleFrom <= day && document.querySelector('.price-chart').dataset.visibleTo >= day, oldest)
    await page.locator(`[data-testid=chart-tags] > g[data-date="${oldest}"]`).first().waitFor()
    assert.match(await page.getByTestId('chart-tag-held').innerText(), /站上 5 日線/)
    await shot('list-picked')
    // It opens again at the row picked, with what was looked for; Esc and a click beside it close it, not the page.
    await listed.click()
    assert.equal((await list.locator('ol button[aria-current] time').innerText()).replaceAll('/', '-'), oldest)
    assert.equal(await list.getByLabel('搜尋標籤文字').inputValue(), '站上 5 日線')
    await list.getByLabel('搜尋標籤文字').fill('沒有這種字')
    await list.getByText('沒有符合的標籤，換個文字找找看。').waitFor()
    await page.keyboard.press('Escape')
    await list.waitFor({state: 'detached'})
    assert.equal(await page.locator('.workbench').count(), 1)
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '標籤清單')
    await listed.click()
    await page.mouse.click(6, 6)
    await list.waitFor({state: 'detached'})
    await open('mode=intraday&interval=5')
    await settled()
    await listed.click()
    await list.getByText(/共 \d+ 筆/).waitFor()
    await entry.nth(30).click()
    await list.waitFor({state: 'detached'})
    await page.getByTestId('chart-tag-held').waitFor()
    await shot('list-minutes')
    await open('mode=daily')
    await settled()
    assert.equal(await list.count(), 0)
    // One is put away and comes back.
    const saved = page.waitForResponse(r => /\/chart-tags\/\d+$/.test(r.url()) && r.request().method() === 'PUT')
    await bar.getByRole('button', {name: /全部/}).click()
    assert.equal((await saved).status(), 200)
    await page.waitForFunction(tag => !document.querySelector(`[data-testid=chart-tags] > g[data-tag="${tag}"]`), second)
    await page.reload()
    await page.locator('.workbench').waitFor()
    await settled()
    assert.equal(await page.locator(`[data-testid=chart-tags] > g[data-tag="${second}"]`).count(), 0)
    await bar.getByRole('button', {name: /全部/}).click()
    await page.locator(`[data-testid=chart-tags] > g[data-tag="${second}"]`).first().waitFor()

    // The same as 進階分析 writes, on the daily, the 1- and the 5-minute candles.
    const script = (await api('POST', '/pine-scripts', {name: '標籤示範', source, import_path: '', revision: 0})).body
    for (const tag of (await api('GET', '/chart-tags')).body.items) await api('PUT', '/chart-tags/' + tag.id, {name: tag.name, script_id: script.id, source: '', match: tag.match, phrases: tag.phrases, color: tag.color, timeframes: ['1D', '1', '5'], enabled: true})
    for (const [query, timeframe] of [['mode=daily', '1D'], ['mode=intraday&interval=1', '1'], ['mode=intraday&interval=5', '5']]) {
      await open(query)
      await settled()
      const count = Number(await bar.locator('.chart-tag-chip strong').last().innerText())
      await page.waitForFunction(() => window.qaRuns.at(-1)?.labels)
      const mine = await page.evaluate(() => window.qaRuns.at(-1))
      assert.equal(await page.evaluate(() => window.qaRuns.length), 1, '同一份腳本只算一次')
      await shot('chart-' + timeframe)
      await page.getByRole('button', exact('進階分析')).click()
      await page.locator('.pine-workspace').waitFor()
      await page.waitForFunction(() => !document.querySelector('.pine-workspace')?.textContent.includes('載入行情…'))
      await page.getByRole('button', exact('我的腳本庫')).click()
      await page.locator('.pine-library-dialog').getByText('標籤示範').first().waitFor()
      await page.locator('.pine-library-dialog').getByRole('button', exact('套用 標籤示範 到圖表')).click()
      await page.waitForFunction(() => window.qaRuns.length > 1 && window.qaRuns.at(-1).labels, null, {timeout: 60_000})
      const theirs = await page.evaluate(() => window.qaRuns.at(-1))
      assert.equal(mine.timeframe, timeframe); assert.equal(theirs.timeframe, timeframe)
      assert.equal(mine.bars, theirs.bars)
      assert.equal(mine.labels, theirs.labels)
      assert.ok(JSON.parse(mine.labels).length > 3 && count > 3, `${timeframe} ${JSON.parse(mine.labels).length} ${count}`)
      console.log(`${timeframe}：${mine.bars} 根 K 棒、${JSON.parse(mine.labels).length} 個標籤，和進階分析相同`)
    }

    // A script with a fault says so beside the chart, which stays as it was.
    await api('PUT', '/pine-scripts/' + script.id, {name: '標籤示範', source: '//@version=6\nindicator("x", overlay=true)\nlabel.new(bar_index, high, str.substring("a", 5, 9))\nruntime.error("壞掉了")', import_path: '', revision: script.revision})
    await open('mode=daily')
    await page.locator('.chart-tags .notice.error').first().waitFor({timeout: 60_000})
    await page.getByTestId('candle-plot').waitFor()
    await shot('fault', page.locator('.chart-tags'))
    await api('DELETE', '/pine-scripts/' + script.id)
    for (const tag of (await api('GET', '/chart-tags')).body.items) await api('DELETE', '/chart-tags/' + tag.id)
    assert.deepEqual(errors, [])
    console.log('K線標籤：全部通過')
  } catch (error) {
    await shot('failed').catch(() => {})
    throw error
  } finally { await browser.close() }
})().catch(error => { console.error(error); process.exit(1) })
