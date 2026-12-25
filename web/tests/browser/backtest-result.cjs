// 回測結果: a finished backtest in full — the performance in Chinese with
// what each figure means, the equity against the market, the months, each
// round trip and its signals, the positions left open and why orders were
// not filled. Against TestSitePreview, whose administrator has a backtest:
// SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), then node tests/browser/backtest-result.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const api = base + '/api/v1'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})
const percent = v => (v > 0 ? '+' : '') + (v * 100).toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2}) + '%'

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
  const json = async url => (await context.request.get(url)).json()
  try {
    await page.goto(base + '/__qa/enter')
    await page.getByRole('button', exact('回測結果')).click()
    const list = (await json(api + '/backtests?page=1')).items
    const run = list.find(r => r.name === '驗收均線回測')
    assert.ok(run, 'the preview has its backtest')
    const [detail, analysis] = await Promise.all([json(`${api}/backtests/${run.id}`), json(`${api}/backtests/${run.id}/analysis`)])
    const perf = detail.result.performance
    await page.locator('.research-table').getByRole('button', {name: /驗收均線回測/}).click()
    const result = page.locator('.backtest-result')
    await result.locator('.backtest-charts canvas, .backtest-charts svg').first().waitFor()

    // The heading, its state, and the data check folded to one line.
    assert.match(await result.locator('.backtest-head h2').innerText(), /驗收均線回測/)
    assert.equal(await result.locator('.backtest-state').innerText(), '完整績效')
    const check = result.locator('.backtest-preflight')
    assert.equal(await check.evaluate(d => d.open), false)
    assert.match(await check.locator('summary').innerText(), /資料檢查通過 · 10 檔/)

    // The figures in Chinese, as the API has them.
    const headline = await result.locator('.backtest-headline .backtest-metric').evaluateAll(cards => cards.map(c => [c.querySelector('.term').textContent, c.querySelector('strong').textContent]))
    assert.deepEqual(headline.map(([k]) => k), ['總報酬', '年化報酬', '最大回落', '夏普值'])
    assert.equal(headline[0][1], percent(perf.total_return))
    assert.equal(headline[2][1], (perf.max_drawdown * 100).toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2}) + '%')
    const text = await result.locator('.backtest-headline, .backtest-stats').evaluateAll(n => n.map(e => e.innerText).join('\n'))
    for (const english of ['CAGR', 'MDD', 'Sharpe', 'PF']) assert.ok(!new RegExp(`\\b${english}\\b`).test(text), `${english} shown in English`)
    const taiex = analysis.benchmarks.find(b => b.symbol === 'TAIEX')
    assert.ok(text.includes('同期加權 ' + percent(taiex.return)), 'the benchmark beside the total return')
    assert.ok(text.includes(`${analysis.trades.wins} 勝 ${analysis.trades.losses} 敗`))
    // Each figure says what it means.
    await result.locator('.backtest-headline .term').first().hover()
    assert.match(await page.locator('.term-popup').innerText(), /期末淨值相對起始資金/)

    // The charts and their panels.
    const captions = await result.locator('.backtest-charts figcaption').allInnerTexts()
    assert.deepEqual(captions, ['報酬率與大盤', '回落（淨值距先前高點）', '每月報酬', '單筆交易報酬分布', '出場原因', '個股貢獻'])
    assert.equal(await result.locator('.backtest-months tbody tr').count(), new Set(analysis.months.map(m => m.month.slice(0, 4))).size)
    assert.equal(await result.locator('.backtest-charts .backtest-compact tbody tr').count(), analysis.exit_reasons.length)
    await shot('backtest-result')

    // Round trips: as many as the performance closed, sortable and filtered.
    const tabs = result.getByRole('tablist', {name: '回測明細'})
    assert.match(await tabs.getByRole('tab', {selected: true}).innerText(), new RegExp(`每趟交易（${perf.closed_trades}）`))
    const trips = result.locator('.backtest-trips tbody tr:not(.backtest-evidence)')
    assert.equal(await trips.count(), Math.min(50, perf.closed_trades))
    await result.getByRole('button', exact('只看虧損')).click()
    const losses = analysis.round_trips.filter(t => t.profit <= 0).length
    assert.match(await result.locator('.backtest-details .task-toolbar').innerText(), new RegExp(`共 ${losses} 趟`))
    const lossClasses = await trips.evaluateAll(rows => rows.map(r => r.children[7].className))
    assert.ok(lossClasses.every(c => c === 'down' || c === ''), 'only losses are listed')
    await result.getByRole('button', exact('全部')).click()
    await result.getByRole('button', {name: /^報酬率/}).click()
    const returns = await trips.evaluateAll(rows => rows.map(r => parseFloat(r.children[6].textContent.replace(/[+%,]/g, ''))))
    assert.ok(returns.every((v, i) => i === 0 || returns[i - 1] >= v), 'sorted by return, largest first')
    // A trip's signals, read when it opens.
    await trips.first().getByRole('button', exact('條件值')).click()
    const evidence = result.locator('.backtest-evidence-body')
    await evidence.locator('h4').first().waitFor()
    assert.match(await evidence.innerText(), /進場訊號/)
    assert.match(await evidence.innerText(), /出場/)
    await trips.first().getByRole('button', exact('收合')).click()
    await evidence.waitFor({state: 'detached'})

    // The other tabs.
    await tabs.getByRole('tab', {name: /期末持倉/}).click()
    if (analysis.open_positions.length) assert.equal(await result.locator('.backtest-trips tbody tr').count(), analysis.open_positions.length)
    else await result.getByText('回測結束時沒有持倉。').waitFor()
    await tabs.getByRole('tab', exact('逐筆買賣')).click()
    await result.locator('.backtest-trips tbody tr').first().waitFor()
    assert.match(await result.locator('.backtest-trips tbody tr').first().innerText(), /買進|賣出/)
    await tabs.getByRole('tab', exact('未成交與診斷')).click()
    if (analysis.diagnostics.length) {
      const first = result.locator('.backtest-compact tbody tr').first()
      await first.waitFor()
      assert.ok(!/^[a-z_]+$/.test(await first.locator('td').first().innerText()), 'the diagnostics are named in Chinese')
    } else await result.getByText('沒有未成交或診斷紀錄。').waitFor()

    // Two runs side by side: the comparison carries the benchmark.
    await page.getByRole('button', exact('返回回測紀錄')).click()
    await page.getByRole('checkbox', {name: `比較回測${run.id}`}).check()
    const compare = page.locator('.backtest-compare')
    await compare.locator('tbody tr').first().waitFor()
    assert.match(await compare.locator('thead').innerText(), /同期加權/)

    // On a phone the page does not scroll sideways.
    await page.setViewportSize({width: 390, height: 844})
    await page.waitForTimeout(300)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'the page fits a phone')
    await shot('backtest-result-390')

    // A backtest waiting on the data fills it queued says so, with how far
    // they are, and the task list shows their progress, not a retry.
    await page.setViewportSize({width: 1440, height: 1000})
    const waitingRun = list.find(r => r.name === '驗收補資料回測')
    assert.ok(waitingRun && waitingRun.state === 'waiting' && waitingRun.fill.total === 3, JSON.stringify(waitingRun))
    const row = page.locator('.research-table tbody tr').filter({has: page.getByRole('button', {name: /驗收補資料回測/})})
    assert.match(await row.innerText(), /等待補資料/)
    assert.match(await row.locator('.fill-progress').innerText(), /補資料 2／3/)
    await row.getByRole('button', {name: /驗收補資料回測/}).click()
    const head = page.locator('.backtest-result .backtest-head')
    await head.locator('.fill-progress').waitFor()
    assert.equal(await head.locator('.backtest-state').innerText(), '等待補資料')
    assert.match(await head.locator('.fill-progress').innerText(), /補資料 2／3[\s\S]*補完後會自動開始回測/)
    assert.equal(await head.getByRole('progressbar', {name: '補資料進度'}).getAttribute('aria-valuenow'), '2')
    await shot('backtest-waiting')
    // The sidebar's closed groups open one at a time: the list shifts as each does.
    for (let i = 0; i < 5; i++) {
      const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
      if (!await group.count()) break
      await group.click().catch(() => {})
    }
    await page.locator('aside.sidebar').getByRole('button', exact('資料中心')).first().click()
    await page.getByRole('button', exact('排程任務')).click()
    await page.getByRole('group', {name: '工作範圍'}).getByRole('button', exact('使用者任務')).click()
    const line = page.locator('.job-line').filter({hasText: '#' + waitingRun.job_id})
    await line.waitFor()
    assert.equal(await line.locator('.badge').innerText(), '等待補資料')
    assert.match(await line.locator('.fill-progress').innerText(), /補資料 2／3/)
    assert.equal(await line.locator('.job-retry-schedule, .job-retry-inline').count(), 0, 'no retry countdown for a backtest waiting on its fills')
    await shot('backtest-waiting-task')
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({run: run.id, trips: perf.closed_trades, ok: true}))
  } catch (e) {
    await shot('backtest-result-failure')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
