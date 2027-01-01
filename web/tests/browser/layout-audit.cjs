// Whole-site layout audit: every page, tab and main dialog in both colour
// themes at four widths, with a screenshot each and the checks of
// layout-checks.cjs. Serve the fixture first: SITE_PREVIEW=1
// PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081).
// node tests/browser/layout-audit.cjs <out dir> [--themes dark,light] [--widths 1440,390] [--only 自選股,個股頁] [--no-checks]
const {chromium} = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const {layoutIssues, hoverTargets, hoverIssues} = require('./layout-checks.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1].split(',') }
const out = args[0] && !args[0].startsWith('--') ? args[0] : 'reports/layout-audit'
const themes = option('themes', ['dark', 'light'])
const widths = option('widths', ['1440', '1024', '820', '390']).map(Number)
const only = option('only', null)
const checks = !args.includes('--no-checks')
// Hover every element the site styles on :hover, and the charts (desktop widths).
const hover = args.includes('--hover')
const base = 'http://127.0.0.1:8081'
const exact = name => ({name, exact: true})

async function openPage(page, label) {
  // A narrow screen shows the sidebar as an icon rail: open it, pick, and it closes.
  if (await page.evaluate(() => innerWidth <= 960)) {
    const rail = page.locator('aside.sidebar .sidebar-toggle, aside.sidebar [aria-label*="展開"]').first()
    if (await rail.isVisible().catch(() => false)) await rail.click()
  }
  // Expand the closed groups one at a time: the list shifts as each opens.
  for (let i = 0; i < 5; i++) {
    const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
    if (!await group.count()) break
    await group.click().catch(() => {})
  }
  await page.locator('aside.sidebar').getByRole('button', exact(label)).first().click()
  await page.keyboard.press('Escape').catch(() => {})
  await settle(page)
}
async function settle(page) {
  await page.waitForLoadState('networkidle').catch(() => {})
  await page.waitForTimeout(500)
}
async function openStock(page) {
  // The side column opens on the tab last chosen: start each scene on 策略.
  await page.evaluate(() => { for (const k of ['twstock:workbench-side-tab', 'twstock:sop-direction-tab', 'twstock:broker-chips-group', 'twstock:broker-chips-period']) localStorage.removeItem(k) }).catch(() => {})
  // The address opens a stock's workbench, as a shared link does.
  await page.goto(base + '/?symbol=2330&mode=daily')
  await page.locator('.workbench').waitFor()
  await settle(page)
}
// 2330 with two K線標籤 of one script, which the page itself calculates.
async function openTagged(page, mode) {
  await page.evaluate(async () => {
    const me = await (await fetch('/api/v1/auth/me')).json(), headers = {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf}
    if ((await (await fetch('/api/v1/chart-tags')).json()).items.length) return
    const source = `//@version=6
indicator("版面標籤", overlay=true, max_labels_count=500)
if ta.crossover(close, ta.sma(close, 5))
    label.new(bar_index, low, "買進 站上 5 日線\\n收 " + str.tostring(close), style=label.style_label_up)
if ta.crossunder(close, ta.sma(close, 5))
    label.new(bar_index, high, "賣出，這一行刻意寫得比較長，看截斷的樣子")
if bar_index % 9 == 0
    label.new(bar_index, high, "每九根")`
    for (const body of [{name: '買進訊號', match: 'any', phrases: ['買進'], color: 'red'}, {name: '全部標籤名稱很長很長的一組', match: 'drawn', phrases: [], color: 'blue'}])
      await fetch('/api/v1/chart-tags', {method: 'POST', headers, body: JSON.stringify({...body, script_id: null, source, timeframes: ['1D', '5'], enabled: true})})
  })
  await page.goto(base + '/?symbol=2330&mode=' + mode)
  await page.locator('.workbench').waitFor()
  await page.waitForFunction(() => { const chips = [...document.querySelectorAll('.chart-tag-chip strong')]; return chips.length > 1 && chips.every(c => /^\d+$/.test(c.textContent)) }, null, {timeout: 60000})
  await settle(page)
}
async function sideTab(page, name) {
  // A narrow screen keeps the side column behind its header button.
  if (await page.evaluate(() => innerWidth <= 800)) await page.getByRole('button', exact('策略／籌碼')).click()
  await page.getByRole('tablist', {name: '右側資訊'}).getByRole('tab', exact(name)).click()
  await page.locator('.side-chips table').first().waitFor()
  await settle(page)
}
async function tab(page, name) {
  // A tab may carry its count after the name, as 處置股's do (可能進入處置3).
  const counted = new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\d*$')
  const target = page.getByRole('tab', {name: counted}).or(page.getByRole('button', exact(name))).first()
  await target.click()
  await settle(page)
}

// Each scene starts from a fresh page load.
const scenes = [
  ...['即時看盤', '熱力圖', '指數／期貨', '隔日當沖名單', '盤後總覽', '股市行事曆', '市場篩選', '處置股', '個股研究', '自選股', '快速選股', 'Pine 腳本通知', '通知設定', '策略研究', 'Excel 分析規則', '回測結果', '資料中心', '會員管理', '融資比例設定', '設定']
    .map(label => ({name: label, open: page => openPage(page, label)})),
  {name: '快速選股-Pine 選股器', open: async page => { await openPage(page, '快速選股'); await tab(page, 'Pine 選股器') }},
  {name: '快速選股-掃描紀錄', open: async page => { await openPage(page, '快速選股'); await tab(page, 'Pine 選股器'); await page.getByRole('button', exact('管理掃描紀錄')).click(); await page.getByRole('dialog', {name: '掃描紀錄'}).waitFor(); await page.getByRole('button', exact('全選')).click(); await settle(page) }},
  {name: '快速選股-Pine 腳本文字', open: async page => {
    await openPage(page, '快速選股')
    const editor = page.locator('.screener-editor')
    await editor.getByRole('button', exact('＋Pine 腳本文字')).click()
    await editor.getByRole('button', exact('貼上腳本原始碼')).click()
    await editor.getByLabel('Pine Script 原始碼').fill('//@version=6\nindicator("版面檢查", overlay=true)\nplot(close)')
    await settle(page)
    await editor.getByRole('button', exact('使用這份腳本')).click()
    await editor.getByRole('group', {name: '要找的腳本文字'}).getByLabel(/帶量主攻/).check()
    await settle(page)
  }},
  {name: '市場篩選-欄位設定', open: async page => {
    await openPage(page, '市場篩選'); await tab(page, '欄位設定')
    await page.getByRole('dialog', {name: '表格欄位'}).waitFor()
  }},
  ...['可能進入處置', '隔日推論', '推論驗證'].map(name => ({name: '處置股-' + name, open: async page => { await openPage(page, '處置股'); await tab(page, name) }})),
  {name: '處置股-各款門檻', open: async page => {
    await openPage(page, '處置股'); await tab(page, '隔日推論')
    await page.getByRole('button', exact('各款門檻')).first().click()
    await settle(page)
  }},
  {name: '處置股-處置紀錄', open: async page => {
    await openPage(page, '處置股'); await tab(page, '可能進入處置')
    await page.getByRole('button', {name: /驗收鴻海的處置紀錄/}).click()
    await page.getByRole('dialog').locator('.disposition-timeline li').first().waitFor()
    await settle(page)
  }},
  {name: '處置股-選擇股票', open: async page => {
    await openPage(page, '處置股')
    await page.getByLabel('查個股處置紀錄').fill('驗收'); await page.getByRole('button', exact('查處置紀錄')).click()
    await page.getByRole('dialog').locator('.disposition-choices button').first().waitFor()
    await settle(page)
  }},
  ...['缺漏追蹤', '資料覆蓋', '資料目錄'].map(name => ({name: '資料中心-' + name, open: async page => { await openPage(page, '資料中心'); await tab(page, name) }})),
  {name: '個股頁', open: openStock},
  {name: '個股頁-K線標籤', open: async page => {
    await openTagged(page, 'daily')
    await page.locator('[data-testid=chart-tags] > g[data-shown=text]').first().waitFor()
    // A day that is held lists all of its texts under the chart.
    await page.getByTestId('candle-plot').focus(); await page.keyboard.press('End')
    for (let i = 0; i < 40 && !await page.getByTestId('chart-tag-held').count(); i++) { await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Enter'); if (!await page.getByTestId('chart-tag-held').count()) await page.keyboard.press('Enter') }
    await page.locator('.chart-tags').scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '個股頁-K線標籤-分鐘K', open: async page => { await openTagged(page, 'intraday&interval=5'); await page.locator('.chart-tags').scrollIntoViewIfNeeded(); await settle(page) }},
  {name: '個股頁-K線標籤-快速選股', open: async page => {
    await openTagged(page, 'daily')
    await page.locator('.chart-tags').getByRole('button', exact('K線標籤')).click()
    await page.locator('.chart-tag-dialog').getByRole('button', exact('＋ 新增一組')).click()
    await page.locator('.chart-tag-dialog').getByText('快速選股', {exact: true}).click()
    const choice = page.locator('.chart-tag-dialog').getByLabel('從我的快速選股範本選擇')
    await page.waitForFunction(() => document.querySelector('.chart-tag-dialog section[data-field=tag-screener] select')?.options.length > 1)
    await choice.selectOption({index: 1})
    await page.locator('.chart-tag-dialog').getByText(/天被選中/).waitFor({timeout: 60000}); await settle(page)
  }},
  {name: '個股頁-K線標籤-清單', open: async page => {
    await openTagged(page, 'daily')
    const list = page.locator('.chart-tags').getByRole('button', exact('標籤清單'))
    await list.click()
    await page.locator('.chart-tag-list ol button').nth(2).click()
    await list.click()
    await page.locator('.chart-tag-list ol button[aria-current]').first().waitFor(); await settle(page)
  }},
  {name: '個股頁-K線標籤-設定', open: async page => {
    await openTagged(page, 'daily')
    await page.locator('.chart-tags').getByRole('button', exact('K線標籤')).click()
    await page.locator('.chart-tag-dialog').getByText(/共有 \d+ 個標籤/).waitFor({timeout: 60000}); await settle(page)
  }},
  ...['主力／分點', '財務營收', '行情估值', '股利事件', '更多資料', '歷史訊號', '資料缺口']
    .map(name => ({name: '個股頁-' + name, open: async page => { await openStock(page); await tab(page, name) }})),
  ...['任務完成', '通知方式', '通知紀錄'].map(name => ({name: '通知設定-' + name, open: async page => { await openPage(page, '通知設定'); await tab(page, name) }})),
  ...['Telegram', 'Discord'].map(name => ({name: '通知設定-通知方式-' + name, open: async page => { await openPage(page, '通知設定'); await tab(page, '通知方式'); await tab(page, name) }})),
  {name: '通知管理', open: async page => { await openPage(page, '通知管理'); await page.locator('tr[data-member="peer_trader"]').getByRole('button', exact('查看')).click(); await settle(page) }},
  {name: '通知管理-通知紀錄', open: async page => { await openPage(page, '通知管理'); await tab(page, '通知紀錄'); await page.locator('tr[data-record]', {hasText: '急漲提醒'}).first().getByRole('button', exact('查看')).click(); await page.locator('.notify-detail').waitFor(); await settle(page) }},
  {name: '通知管理-網站機器人', open: async page => { await openPage(page, '通知管理'); await tab(page, '網站機器人') }},
  {name: 'AI 連線', open: async page => { await openPage(page, 'AI 連線'); await page.locator('.ai-old summary').click(); await settle(page) }},
  {name: 'AI 連線-改權限', open: async page => { await openPage(page, 'AI 連線'); await page.locator('.ai-card').first().getByRole('button', exact('改名稱與權限')).click(); await settle(page) }},
  {name: 'AI 連線-操作紀錄', open: async page => { await openPage(page, 'AI 連線'); await tab(page, '操作紀錄') }},
  {name: 'AI 連線-導覽', open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await settle(page) }},
  {name: 'AI 連線-導覽金鑰', open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator('[data-guide="local"]').click(); await settle(page) }},
  {name: 'AI 連線-導覽選接法', open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator('[data-guide="claude"]').click(); await settle(page) }},
  {name: 'AI 連線-導覽選接法-chatgpt', open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator('[data-guide="chatgpt"]').click(); await settle(page) }},
  ...['claude', 'chatgpt', 'gemini', 'antigravity', 'claude-code', 'grok', 'muse'].map(id => ({name: 'AI 連線-導覽步驟-' + id, open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator(`[data-guide="${id}"]`).click(); if (!['gemini', 'grok', 'muse'].includes(id)) await page.getByRole('button', exact('用 MCP')).click(); await settle(page) }})),
  ...['claude', 'chatgpt', 'antigravity', 'claude-code'].map(id => ({name: 'AI 連線-導覽外掛-' + id, open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator(`[data-guide="${id}"]`).click(); await page.getByRole('button', exact('用外掛程式')).click(); await settle(page) }})),
  {name: 'AI 連線-導覽等待', open: async page => { await openPage(page, 'AI 連線'); await page.getByRole('button', exact('接上新的 AI')).click(); await page.locator('[data-guide="claude"]').click(); await page.getByRole('button', exact('用外掛程式')).click(); await page.getByRole('button', {name: /^做完了/}).click(); await settle(page) }},
  {name: 'AI 管理', open: async page => { await openPage(page, 'AI 管理'); await page.locator('tr[data-member="peer_trader"]').getByRole('button', exact('查看')).click(); await settle(page) }},
  {name: 'AI 管理-操作紀錄', open: async page => { await openPage(page, 'AI 管理'); await tab(page, '操作紀錄') }},
  {name: 'AI 管理-開放與核准', open: async page => { await openPage(page, 'AI 管理'); await page.getByRole('tab', {name: /^開放與核准/}).click(); await settle(page) }},
  ...[['Claude', 'ai_preview', 'https://claude.ai/api/mcp/auth_callback'], ['不認得的', 'ai_unknown', 'https://helper.example/oauth/callback'], ['沒登記的', 'ai_nobody', 'https://evil.example/cb']].map(([name, id, back]) => ({name: '同意畫面-' + name, open: async page => {
    await page.goto(base + '/oauth/authorize?' + new URLSearchParams({response_type: 'code', client_id: id, redirect_uri: back, state: 's', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256'}))
    await page.locator('.ai-consent').waitFor(); await settle(page)
  }})),
  {name: '通知歷史', open: async page => { await openPage(page, '盤後總覽'); await page.locator('.topbar').getByRole('button', {name: /^通知歷史/}).click(); await page.getByRole('dialog', {name: '通知歷史'}).waitFor(); await settle(page) }},
  {name: '資料中心-使用者任務', open: async page => { await openPage(page, '資料中心'); await tab(page, '排程任務'); await page.getByRole('group', {name: '工作範圍'}).getByRole('button', {name: '使用者任務', exact: true}).click(); await page.locator('.job-line[data-kind="pine_notify"]').first().waitFor(); await settle(page) }},
  {name: '股市行事曆-全年', open: async page => { await openPage(page, '股市行事曆'); await page.getByRole('button', exact('全年')).click(); await settle(page) }},
  {name: '股市行事曆-颱風', open: async page => {
    await openPage(page, '股市行事曆'); await page.getByRole('button', exact('全年')).click(); await settle(page)
    while (await page.locator('.calendar-tools h2').innerText() !== '2026 年') { await page.getByRole('button', exact('前一年')).click(); await settle(page) }
    await page.getByRole('button', {name: /10\/23（五）/}).click(); await settle(page)
  }},
  {name: '隔日當沖名單-做空', open: async page => { await openPage(page, '隔日當沖名單'); await tab(page, '做空') }},
  {name: '隔日當沖名單-欄位設定', open: async page => {
    await openPage(page, '隔日當沖名單'); await tab(page, '做空'); await tab(page, '欄位設定')
    await page.getByRole('dialog', {name: '表格欄位'}).waitFor()
  }},
  ...['籌碼', '籌碼分布', '融資', '估值'].map(name => ({name: '個股頁-側欄' + name, open: async page => { await openStock(page); await sideTab(page, name) }})),
  {name: '個股頁-側欄籌碼券商近5日', open: async page => {
    await openStock(page); await sideTab(page, '籌碼')
    await page.getByRole('tablist', {name: '分點或券商'}).getByRole('tab', exact('券商')).click()
    await page.getByLabel('籌碼期間').selectOption('5'); await settle(page)
  }},
  {name: '對話框-集保庫存', open: async page => {
    await openStock(page); await sideTab(page, '籌碼')
    await page.getByRole('button', exact('集保庫存')).click(); await page.locator('.depository-dialog').waitFor(); await settle(page)
  }},
  {name: '個股頁-側欄籌碼K線', open: async page => {
    await openStock(page); await sideTab(page, '籌碼分布')
    await page.getByRole('tablist', {name: '籌碼分布算法'}).getByRole('tab', exact('籌碼K線')).click(); await settle(page)
  }},
  {name: '個股頁-估值圖表', open: async page => { await openStock(page); await tab(page, '估值圖表'); await page.locator('.value-board').waitFor(); await settle(page) }},
  {name: '對話框-公司基本資料', open: async page => { await openStock(page); await page.getByRole('button', exact('公司基本資料')).click(); await page.locator('.company-facts').waitFor(); await settle(page) }},
  {name: '個股頁-側欄%短線方向', open: async page => {
    await openStock(page)
    if (await page.evaluate(() => innerWidth <= 800)) await page.getByRole('button', exact('策略／籌碼')).click()
    const percent = page.getByRole('tablist', {name: '短線方向算法'}).getByRole('tab', exact('%短線方向'))
    await percent.scrollIntoViewIfNeeded(); await percent.click(); await settle(page)
  }},
  {name: '個股頁-進階分析', open: async page => { await openStock(page); await page.getByRole('button', exact('進階分析')).click(); await page.waitForTimeout(4000); await settle(page) }},
  {name: '對話框-加入自選', open: async page => { await openStock(page); await page.getByRole('button', exact('加入自選')).click(); await page.getByRole('dialog', {name: '自選群組選擇'}).waitFor() }},
  {name: '對話框-批次加入', open: async page => { await openPage(page, '自選股'); await page.getByRole('button', exact('批次加入')).click(); await settle(page) }},
  ...[['快速選股', '範本', '驗收共用範本'], ['策略研究', '策略', '驗收共用策略']].flatMap(([label, noun, own]) => [
    {name: label + '-' + noun + '分享', open: async page => {
      await openPage(page, label)
      await page.locator('.strategy-list').getByRole('button', {name: new RegExp('^' + own)}).click()
      await page.getByRole('group', exact(noun + '分享與刪除')).waitFor(); await settle(page)
    }},
    {name: '對話框-他人分享的' + noun, open: async page => {
      await openPage(page, label)
      await page.locator('.strategy-list').getByRole('button', {name: /^他人分享/}).click()
      const dialog = page.getByRole('dialog', {name: '他人分享的' + noun})
      await dialog.locator('li').first().waitFor(); await dialog.getByText('查看內容').first().click(); await settle(page)
    }},
  ]),
  {name: '對話框-他人分享的腳本', open: async page => {
    await openStock(page); await page.getByRole('button', exact('進階分析')).click()
    await page.getByRole('button', {name: /^我的腳本庫（/}).click()
    const dialog = page.locator('.pine-library-dialog')
    await dialog.getByRole('tab', exact('他人分享')).click()
    await dialog.getByRole('button', {name: /^檢視 .* 的原始碼$/}).first().click()
    await dialog.locator('.pine-library-source').waitFor(); await settle(page)
  }},
  {name: '對話框-選股條件', open: async page => {
    await openPage(page, '快速選股')
    const history = page.locator('.screening-history')
    if (!await history.evaluate(d => d.open)) await history.locator('summary').click()
    const condition = history.locator('.screening-history-condition-button').first()
    if (!await condition.count()) await page.getByRole('button', exact('開始選股')).click()
    await condition.click()
    await page.getByRole('dialog', {name: /選股條件$/}).waitFor(); await settle(page)
  }},
  {name: '回測結果-明細', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.research-table').getByRole('button', {name: /驗收均線回測/}).click()
    await page.locator('.backtest-result .backtest-charts canvas, .backtest-result .backtest-charts svg').first().waitFor(); await settle(page)
  }},
  {name: '策略研究-多套條件', open: async page => {
    await openPage(page, '策略研究')
    await page.getByRole('button', exact('＋新增一套')).click(); await page.getByRole('button', exact('＋新增一套')).click()
    await page.getByLabel('這一套的名稱').fill('跌深反彈後站回月線的第三套條件')
    await page.locator('.strategy-set-risk summary').click(); await settle(page)
  }},
  {name: '策略研究-停利停損條件', open: async page => {
    await openPage(page, '策略研究')
    await page.getByRole('button', exact('＋加上停利條件')).click(); await page.getByRole('button', exact('＋加上停損條件')).click()
    await page.locator('.strategy-risk-condition').nth(1).scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '策略研究-連動快速選股', open: async page => {
    await openPage(page, '策略研究')
    await page.getByRole('radio', {name: /^快速選股範本/}).check()
    await page.locator('.strategy-screen-summary').waitFor(); await settle(page)
  }},
  {name: '回測結果-連動快速選股', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.research-table').getByRole('button', {name: /驗收連動選股回測/}).click()
    await page.locator('.backtest-pool .backtest-pool-day table, .backtest-pool .backtest-pool-day .small-note').first().waitFor(); await settle(page)
  }},
  {name: '策略研究-續抱加碼條件', open: async page => {
    await openPage(page, '策略研究')
    await page.getByRole('button', exact('＋加上續抱條件')).click(); await page.getByRole('button', exact('＋加上加碼條件')).click()
    await page.locator('.strategy-add-settings').scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '策略研究-全部收合', open: async page => {
    await openPage(page, '策略研究')
    for (const head of await page.locator('.strategy-section-head button').all()) await head.click()
    await settle(page)
  }},
  {name: '回測結果-多套條件', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.research-table').getByRole('button', {name: /驗收兩套回測/}).click()
    await page.locator('.backtest-result figcaption', {hasText: '各套進出場條件'}).waitFor(); await settle(page)
  }},
  {name: '回測結果-刪除', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.backtest-records').getByRole('button', exact('刪除舊回測')).click()
    await page.getByRole('group', exact('刪除舊回測')).getByRole('button', exact('選本頁全部')).click()
  }},
  {name: '回測結果-等待補資料', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.research-table').getByRole('button', {name: /驗收補資料回測/}).click()
    await page.locator('.backtest-result .fill-progress').waitFor(); await settle(page)
  }},
  {name: '回測結果-分享與留言', open: async page => {
    await openPage(page, '回測結果')
    await page.locator('.research-table').getByRole('button', {name: /驗收均線回測/}).click()
    const thread = page.locator('.backtest-comments')
    await thread.locator('li').first().waitFor(); await thread.scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '回測結果-他人分享', open: async page => {
    await openPage(page, '回測結果')
    await page.getByRole('tab', {name: /^他人分享/}).click()
    await page.locator('.shared-backtests').getByRole('button', {name: /驗收兩套回測/}).click()
    await page.locator('.backtest-owner').waitFor(); await page.locator('.backtest-version').scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '快速選股-單日結果', open: async page => {
    await openPage(page, '快速選股')
    await page.getByRole('button', exact('開始選股')).click()
    await page.locator('.screening-result .screening-cards').waitFor()
    await page.locator('.screening-result .screening-state.done').waitFor({timeout: 60000}); await settle(page)
  }},
  {name: '快速選股-日期區間結果', open: async page => {
    await openPage(page, '快速選股')
    await page.getByLabel('日期模式').selectOption('recent')
    await page.getByLabel(/^天數/).selectOption('5')
    await page.getByRole('button', exact('開始選股')).click()
    await page.locator('.screening-result .screening-days canvas').waitFor()
    await page.locator('.screening-result .screening-state.done').waitFor({timeout: 60000}); await settle(page)
  }},
  {name: '快速選股-編輯區操作列', open: async page => {
    await openPage(page, '快速選股')
    await page.locator('.screener-step').nth(2).scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '快速選股-欄位搜尋', open: async page => {
    await openPage(page, '快速選股')
    const field = page.locator('.screener-editor .is-leaf').first().getByRole('combobox', exact('欄位或常數')).first()
    await field.scrollIntoViewIfNeeded(); await field.click()
    await page.locator('.field-picker-popup').getByRole('combobox', exact('搜尋欄位')).fill('外資 5日'); await settle(page)
  }},
  {name: '快速選股-盤中價', open: async page => {
    await openPage(page, '快速選股')
    const leaf = page.locator('.screener-editor .is-leaf').first()
    const field = leaf.getByRole('combobox', exact('欄位或常數')).first()
    await field.scrollIntoViewIfNeeded(); await field.click()
    const popup = page.locator('.field-picker-popup')
    await popup.getByRole('combobox', exact('搜尋欄位')).fill('盤中價')
    await popup.locator('[role=option][data-value="intraday_price"]').click(); await popup.waitFor({state: 'detached'})
    await leaf.getByRole('combobox', exact('時間點')).selectOption('custom')
    await page.locator('.screener-editor').getByLabel('日期模式').selectOption('intraday')
    await leaf.getByRole('combobox', exact('時間點')).scrollIntoViewIfNeeded(); await settle(page)
  }},
  {name: '策略研究-欄位搜尋', open: async page => {
    await openPage(page, '策略研究')
    const field = page.locator('.strategy-editor .condition-editor').first().locator('.is-leaf').first().getByRole('combobox', exact('欄位或常數')).first()
    await field.scrollIntoViewIfNeeded(); await field.click()
    await page.locator('.field-picker-popup [role=option]').first().waitFor(); await settle(page)
  }},
  {name: '對話框-快速套用', open: async page => { await openPage(page, '快速選股'); await page.getByRole('button', exact('快速套用')).click(); await page.getByRole('dialog', {name: '快速套用條件'}).waitFor(); await settle(page) }},
  {name: '對話框-我的帳號', open: async page => { await page.getByRole('button', {name: /我的帳號/}).first().click(); await settle(page) }},
  {name: '選單-樣式', open: async page => { await page.locator('.topbar .theme-more').click(); await page.getByRole('menu', {name: '樣式'}).waitFor() }},
  {name: '登入頁', signedOut: true, open: async page => { await page.locator('.auth-shell').waitFor(); await settle(page) }},
]

;(async () => {
  fs.mkdirSync(out, {recursive: true})
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  const report = []
  let hovered = 0
  try {
    for (const theme of themes) {
      for (const width of widths) {
        const context = await browser.newContext({viewport: {width, height: width <= 430 ? 844 : 900}, deviceScaleFactor: 1})
        await context.addInitScript(t => { try { localStorage.setItem('twstock:theme', t) } catch {} }, theme)
        const page = await context.newPage()
        const errors = []
        page.on('pageerror', e => errors.push(e.message))
        await page.goto(base + '/__qa/enter')
        await page.locator('.topbar').waitFor()
        // The account keeps the member's theme and wins over the device: pick
        // it with the switch, as a member would, which saves both.
        // A build from before the themes (for the dark-theme comparison) has
        // no switch and is always dark.
        const want = {dark: '深色', light: '明亮', system: '跟隨系統'}[theme]
        if (await page.locator('.topbar .theme-more').count()) {
          await page.locator('.topbar .theme-more').click()
          await page.getByRole('menuitemradio', {name: want}).click()
          await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
        }
        await settle(page)
        for (const scene of scenes) {
          if (only && !only.some(o => scene.name.startsWith(o))) continue
          // A phone has a stock page of its own, which stock-phone.cjs goes through.
          if (width <= 680 && /openStock|openTagged/.test(String(scene.open))) continue
          const name = `${theme}-${width}-${scene.name.replace(/[／\s]/g, '_')}`
          let target = page, signedOut
          try {
            if (scene.signedOut) {
              signedOut = await browser.newContext({viewport: {width, height: width <= 430 ? 844 : 900}, deviceScaleFactor: 1})
              await signedOut.addInitScript(t => { try { localStorage.setItem('twstock:theme', t) } catch {} }, theme)
              target = await signedOut.newPage()
              target.on('pageerror', e => errors.push(e.message))
            }
            await target.goto(base + '/')
            if (!scene.signedOut) await target.locator('.topbar').waitFor()
            await scene.open(target)
            // The stock workbench is a fixed overlay that scrolls inside: grow
            // the window to its full height so that one picture holds it all.
            const inner = await target.evaluate(() => {
              const w = document.querySelector('.workbench')
              if (!w) return 0
              const scrollers = [w, ...w.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(e).overflowY))
              return Math.max(0, ...scrollers.map(e => e.scrollHeight - e.clientHeight)) + innerHeight
            })
            const viewport = target.viewportSize()
            if (inner > viewport.height) await target.setViewportSize({width: viewport.width, height: Math.min(inner, 6000)})
            await target.screenshot({path: path.join(out, name + '.png'), fullPage: !inner})
            const issues = checks ? await target.evaluate(layoutIssues, {theme}) : []
            if (inner > viewport.height) await target.setViewportSize(viewport)
            if (checks && hover && width >= 1024) {
              // The site's CSP refuses inline scripts: install the checks through the driver.
              await target.evaluate('window.__layoutIssues = ' + layoutIssues.toString())
              const targets = await target.evaluate(hoverTargets)
              for (let i = 0; i < targets.length; i++) {
                const spot = target.locator(`[data-hover-target="${i}"]`)
                try {
                  await spot.scrollIntoViewIfNeeded({timeout: 2000})
                  await spot.hover({timeout: 2000, force: true})
                  await target.waitForTimeout(120)
                  for (const found of await target.evaluate(hoverIssues, {id: String(i), theme}))
                    issues.push({...found, kind: 'hover-' + found.kind, detail: `滑鼠移上「${targets[i]}」時：${found.detail}`})
                } catch { /* gone or covered: skip */ }
              }
              await target.mouse.move(0, 0)
              hovered += targets.length
            }
            report.push({theme, width, scene: scene.name, issues, errors: errors.splice(0)})
            const counted = issues.filter(i => !i.island).length
            console.log(name, counted ? counted + ' issues' : 'ok', issues.length > counted ? `(+${issues.length - counted} in the Pine workspace)` : '')
          } catch (e) {
            await target.screenshot({path: path.join(out, name + '-failed.png')}).catch(() => {})
            report.push({theme, width, scene: scene.name, failed: String(e.message || e).split('\n')[0]})
            console.log(name, 'FAILED', String(e.message || e).split('\n')[0])
          } finally {
            await signedOut?.close()
          }
        }
        await context.close()
      }
    }
  } finally {
    fs.writeFileSync(path.join(out, 'layout-audit.json'), JSON.stringify(report, null, 1))
    if (hover) console.log('hovered', hovered, 'elements')
    await browser.close()
  }
})()
