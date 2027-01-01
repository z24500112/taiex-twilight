// 操作手冊 (user, 2026-12-29: 「我需要暮盤 快速選股跟策略研究的操作手冊 可以放在網頁上讓使用者下載」).
// Makes public/manuals/*.pdf out of the texts beside this file, with pictures of the
// pages as they are now. Serve the fixture first (its own made-up prices): SITE_PREVIEW=1
// PREVIEW_WEB_DIR=<vite build> go test -run '^TestSitePreview$' ./internal/httpapi
// (127.0.0.1:8081), make its member an ordinary one, then
//   node manuals/manuals.cjs [shots|pdf]     both without an argument; pictures go to SHOTS
// SCENES=s-overview,r-list takes only those again.
const {chromium} = require('playwright')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', only = process.argv[2]
const shots = process.env.SHOTS || path.join(require('node:os').tmpdir(), 'mupan-manual-shots')
const executablePath = process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const exact = name => ({name, exact: true})

async function open(page, label) {
  await page.goto(base + '/')
  await page.locator('.topbar').waitFor()
  for (let i = 0; i < 6; i++) {
    const group = page.locator('aside.sidebar [aria-expanded="false"]').first()
    if (!await group.count()) break
    await group.click().catch(() => {})
  }
  await page.locator('aside.sidebar').getByRole('button', exact(label)).first().click()
  await settle(page)
}
async function settle(page) { await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(600) }

/** A picture of an element, or of the part of the window it begins in. */
async function shoot(page, name, target, {height, pad = 0} = {}) {
  await target.scrollIntoViewIfNeeded()
  // What stays in the window covers what is behind it in a picture of the whole page.
  await page.evaluate(() => {
    for (const e of document.querySelectorAll('.workspace *')) if (['sticky', 'fixed'].includes(getComputedStyle(e).position) && !e.closest('dialog')) e.style.position = 'static'
    document.querySelectorAll('.toast, .toasts, [class*="toast"]').forEach(e => { e.style.display = 'none' })
  })
  await page.mouse.move(2, 2)
  await page.waitForTimeout(250)
  const box = await target.boundingBox(), scroll = await page.evaluate(() => [scrollX, scrollY])
  const clip = {x: Math.max(0, box.x + scroll[0] - pad), y: Math.max(0, box.y + scroll[1] - pad), width: box.width + 2 * pad, height: Math.min(height || 1e9, box.height + 2 * pad)}
  await page.screenshot({path: path.join(shots, name + '.png'), clip, fullPage: true})
  console.log(name, Math.round(clip.width) + '×' + Math.round(clip.height))
}

/** Three screens of a phone side by side, as the manuals' chapters on it show them. */
async function phones(browser) {
  const context = await browser.newContext({viewport: {width: 390, height: 760}, deviceScaleFactor: 2, isMobile: true, hasTouch: true})
  const page = await context.newPage(), row = {}
  page.setDefaultTimeout(15000)
  const open = async view => { await page.locator('.phone-nav button').last().click(); await page.locator(`.phone-group button[data-view="${view}"]`).click(); await page.locator(`.phone-app[data-view="${view}"]`).waitFor(); await settle(page) }
  const keep = async name => {
    await page.evaluate(() => {
      document.querySelectorAll('.toast,.notify-bell-count,.nav-dot,.phone-job').forEach(e => { e.style.display = 'none' })
      for (const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); walk.nextNode();) if (walk.currentNode.data.includes('驗收')) walk.currentNode.data = walk.currentNode.data.replaceAll('驗收', '')
    })
    await page.waitForTimeout(300); (row[name] ??= []).push((await page.screenshot()).toString('base64'))
  }
  await page.goto(base + '/__qa/enter'); await page.locator('.phone-app').waitFor()
  await page.locator('.phone-nav button').last().click(); await page.locator('dialog.phone-sheet').getByRole('button', exact('明亮')).click(); await page.waitForTimeout(700); await page.goBack()
  await open('screeners'); await page.getByRole('button', {name: /股票範圍/}).click(); await keep('phone-screen')
  await page.getByRole('button', exact('開始選股')).click(); await page.locator('.screening-result .screening-state.done').waitFor({timeout: 60000}); await settle(page)
  await page.locator('.screening-table').evaluate(e => scrollBy(0, e.getBoundingClientRect().top - 64)); await keep('phone-screen')
  await page.getByRole('button', exact('排序與匯出')).click(); await keep('phone-screen'); await page.goBack()
  await open('strategies'); await page.getByRole('button', {name: /基本設定/}).click(); await keep('phone-strategy')
  await open('backtests'); await page.locator('[data-report]').nth(2).click(); await page.locator('.backtest-headline').waitFor(); await settle(page); await keep('phone-strategy')
  await page.locator('.backtest-trips').evaluate(e => scrollBy(0, e.getBoundingClientRect().top - 130)); await keep('phone-strategy')
  await page.setViewportSize({width: 1290, height: 820})
  for (const [name, images] of Object.entries(row)) {
    await page.setContent('<body style="margin:0;padding:10px;display:flex;gap:30px;background:#fff">' + images.map(i => `<img style="width:390px;border:1px solid #d5dbe5;border-radius:22px" src="data:image/png;base64,${i}">`).join(''))
    await page.waitForTimeout(300); await page.screenshot({path: path.join(shots, name + '.png'), fullPage: true}); console.log(name)
  }
  await context.close()
}

async function take() {
  fs.mkdirSync(shots, {recursive: true})
  const browser = await chromium.launch({headless: true, executablePath})
  const context = await browser.newContext({viewport: {width: 1320, height: 900}, deviceScaleFactor: 1.6})
  await context.addInitScript(() => { try { localStorage.setItem('twstock:theme', 'light') } catch {} })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  await page.goto(base + '/__qa/enter'); await page.locator('.topbar').waitFor()
  await page.locator('.topbar .theme-more').click()
  await page.getByRole('menuitemradio', {name: /明亮/}).or(page.getByRole('menu', {name: '樣式'}).getByText('明亮')).first().click()
  const wanted = process.env.SCENES?.split(',')
  if (!wanted || wanted.some(name => name.startsWith('phone-'))) await phones(browser)
  const scene = async (name, run) => { if (wanted && !wanted.includes(name)) return; try { await run() } catch (e) { console.log('沒有拍到', name, String(e.message).split('\n')[0]); process.exitCode = 1 } }
  const call = (method, url, body) => page.evaluate(async ([method, url, body]) => {
    const me = await (await fetch('/api/v1/auth/me')).json()
    const r = await fetch('/api/v1' + url, {method, headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf}, body: body && JSON.stringify(body)})
    return r.json()
  }, [method, url, body])

  // The template the manual walks through.
  const fields = await call('GET', '/strategy-fields').catch(() => null)
  const condition = {op: 'and', children: [{op: 'gte', left: {field: 'foreign_days'}, right: {value: 3}}, {op: 'gt', left: {field: 'close'}, right: {field: 'sma', period: 5}}]}
  const mine = await call('GET', '/screeners')
  if (!mine.items.some(x => x.name === '外資連買站上五日線')) {
    const all = await call('GET', '/strategies'), draft = all.items[0]?.draft
    const one = await call('POST', '/screeners', {name: '外資連買站上五日線', definition: {...mine.items[0].definition, condition, symbols: [], watch_only: false}})
    if (!one.id) throw Error(JSON.stringify(one))
    if (draft) await call('POST', '/strategies', {name: '均線加停損', definition: {...draft, symbols: [], watch_only: false, screen: undefined}})
  }

  // 快速選股
  const editor = page.locator('.screener-editor'), step = n => page.locator('.screener-step').nth(n - 1)
  const mineOpen = async () => { await open(page, '快速選股'); await page.locator('.strategy-list').getByRole('button', {name: /^外資連買站上五日線/}).click(); await settle(page) }
  await scene('q-overview', async () => {
    await mineOpen()
    // Off, as a member finds it (q-auto below turns it on).
    const auto = page.locator('.screening-auto input[type=checkbox]').first(); if (await auto.isChecked()) { await auto.click(); await settle(page) }
    await shoot(page, 'q-overview', page.locator('main'), {height: 1250}) })
  await scene('q-date', async () => { await page.getByLabel('日期模式').selectOption('recent'); await settle(page); await shoot(page, 'q-date', step(1)); await page.getByLabel('日期模式').selectOption('latest') })
  await scene('q-scope', () => shoot(page, 'q-scope', step(2)))
  await scene('q-condition', () => shoot(page, 'q-condition', step(3)))
  await scene('q-sort', () => shoot(page, 'q-sort', step(4)))
  await scene('q-runbar', () => shoot(page, 'q-runbar', page.locator('.screener-runbar')))
  await scene('q-quick', async () => { await page.getByRole('button', exact('快速套用')).click(); const d = page.getByRole('dialog', {name: '快速套用條件'}); await d.waitFor(); await settle(page); await d.screenshot({path: path.join(shots, 'q-quick.png')}); await page.keyboard.press('Escape') })
  await scene('q-field', async () => {
    const field = editor.locator('.is-leaf').first().getByRole('combobox', exact('欄位或常數')).first()
    await field.scrollIntoViewIfNeeded(); await field.click()
    const popup = page.locator('.field-picker-popup'); await popup.getByRole('combobox', exact('搜尋欄位')).fill('外資 5日'); await settle(page)
    await popup.screenshot({path: path.join(shots, 'q-field.png')}); await page.keyboard.press('Escape')
  })
  await scene('q-auto', async () => {
    const auto = page.locator('.screening-auto'); await auto.scrollIntoViewIfNeeded()
    const box = auto.locator('input[type=checkbox]').first(); await box.waitFor(); if (!await box.isChecked()) await box.click()
    await settle(page); await shoot(page, 'q-auto', auto)
  })
  const result = page.locator('.screening-result')
  await scene('q-result', async () => {
    await mineOpen(); await page.getByRole('button', exact('開始選股')).click()
    await result.locator('.screening-state.done').waitFor({timeout: 60000}); await settle(page)
    await shoot(page, 'q-result', result, {height: 1150})
  })
  await scene('q-detail', async () => {
    await result.getByRole('button', exact('逐條判斷')).first().click(); const d = page.getByRole('dialog').first(); await d.waitFor(); await settle(page)
    await d.screenshot({path: path.join(shots, 'q-detail.png')}); await page.keyboard.press('Escape')
  })
  await scene('q-refine', async () => {
    await result.getByRole('button', {name: /^二次篩選/}).first().click(); const d = page.getByRole('dialog', {name: /二次篩選/}); await d.waitFor(); await settle(page)
    await d.screenshot({path: path.join(shots, 'q-refine.png')}); await d.getByRole('button', exact('取消')).first().click()
  })
  await scene('q-range', async () => {
    await mineOpen(); await page.getByLabel('日期模式').selectOption('recent'); await page.getByLabel(/^天數/).selectOption('10')
    await page.getByRole('button', exact('開始選股')).click()
    await result.locator('.screening-state.done').waitFor({timeout: 60000}); await result.locator('.screening-days canvas').waitFor(); await settle(page)
    await shoot(page, 'q-range', result.locator('.screening-days'), {pad: 6})
  })
  await scene('q-history', async () => {
    const h = page.locator('details', {hasText: '選股紀錄'}).last(); if (!await h.evaluate(e => e.open)) await h.locator('summary').click()
    await settle(page); await shoot(page, 'q-history', h, {height: 420})
  })

  // 策略研究 and 回測結果
  const section = n => page.locator('.strategy-section').nth(n - 1)
  await scene('s-overview', async () => { await open(page, '策略研究'); await page.locator('.strategy-list').getByRole('button', {name: /^均線加停損/}).click(); await settle(page); await shoot(page, 's-overview', page.locator('main'), {height: 1200}) })
  for (const [n, name] of [[1, 's-basics'], [2, 's-pool'], [3, 's-sets'], [4, 's-money']]) await scene(name, () => shoot(page, name, section(n), {height: 1150}))
  await scene('s-risk', async () => {
    await page.getByRole('button', exact('＋加上停利條件')).click(); await page.getByRole('button', exact('＋加上停損條件')).click()
    await settle(page); await shoot(page, 's-risk', page.locator('.strategy-risk-condition').first())
  })
  await scene('s-preview', async () => {
    await section(5).getByLabel('預覽股票').fill('2330')
    await section(5).locator('.strategy-preview-tools button').click(); await settle(page); await shoot(page, 's-preview', section(5), {height: 900})
  })
  await scene('s-run', () => shoot(page, 's-run', section(6)))
  await scene('r-list', async () => { await open(page, '回測結果'); await shoot(page, 'r-list', page.locator('.backtest-records'), {height: 520}) })
  const report = page.locator('.backtest-result')
  await scene('r-metrics', async () => {
    await page.locator('.research-table').getByRole('button', {name: /均線回測/}).first().click()
    await report.locator('.backtest-charts canvas').first().waitFor(); await settle(page)
    await shoot(page, 'r-metrics', report, {height: 900})
  })
  await scene('r-charts', () => shoot(page, 'r-charts', report.locator('.backtest-charts').first(), {height: 640}))
  await scene('r-trips', async () => {
    // 欄位設定 with 布林位階 and 月線斜率 on.
    const shown = ['entry', 'exit', 'boll_position', 'ma20_slope', 'held_days', 'return', 'profit', 'reason']
    await call('PUT', '/preferences/table-columns/backtest-trips', {columns: shown.map(key => ({key, visible: true})).concat(['prices', 'shares'].map(key => ({key, visible: false})))})
    await open(page, '回測結果'); await page.locator('.research-table').getByRole('button', {name: /均線回測/}).first().click()
    const t = report.locator('.backtest-details'); await t.locator('.trip-value:not(.muted)').first().waitFor(); await settle(page)
    await shoot(page, 'r-trips', t, {height: 430})
  })
  await scene('r-share', async () => { await shoot(page, 'r-share', page.locator('.backtest-comments')) })
  await scene('m-modules', async () => {
    await call('PUT', '/preferences/modules', {modules: {conditions: true, combos: true}})
    await open(page, '策略研究'); await page.getByRole('button', exact('功能模組')).first().click(); const d = page.getByRole('dialog', {name: '功能模組'}); await d.waitFor(); await settle(page)
    await d.screenshot({path: path.join(shots, 'm-modules.png')}); await page.keyboard.press('Escape')
  })
  await scene('m-combos', async () => {
    await open(page, '策略研究'); await page.locator('.strategy-list').getByRole('button', {name: /^均線加停損/}).click(); await settle(page)
    await shoot(page, 'm-combos', page.locator('#strategy-combos'), {height: 620})
  })
  await scene('m-analysis', async () => {
    await open(page, '回測結果'); await page.locator('.research-table').getByRole('button', {name: /兩套回測/}).first().click()
    await page.locator('.condition-analysis table').waitFor(); await settle(page); await shoot(page, 'm-analysis', page.locator('.condition-analysis'), {height: 900})
  })
  await browser.close()
}

async function print() {
  const browser = await chromium.launch({headless: true, executablePath}), page = await browser.newPage()
  const out = path.join(__dirname, '../public/manuals'), style = fs.readFileSync(path.join(__dirname, 'manual.css'), 'utf8')
  fs.mkdirSync(out, {recursive: true})
  for (const file of fs.readdirSync(__dirname).filter(f => f.endsWith('.html'))) {
    const missing = []
    const html = fs.readFileSync(path.join(__dirname, file), 'utf8').replace('/*style*/', () => style).replace(/<fig ([\w-]+)(?: (\d+))?>([^<]*)<\/fig>/g, (_, name, high, text) => {
      const at = path.join(shots, name + '.png')
      if (!fs.existsSync(at)) { missing.push(name); return '' }
      return `<figure><img${high ? ` style="max-height:${high}mm"` : ''} src="data:image/png;base64,${fs.readFileSync(at).toString('base64')}"><figcaption>${text}</figcaption></figure>`
    })
    if (missing.length) throw Error(file + ' 缺少圖片 ' + missing.join('、'))
    await page.setContent(html, {waitUntil: 'load'})
    const title = await page.title()
    const foot = side => `<div style="width:100%;padding:0 16mm;font:8px 'Microsoft JhengHei',sans-serif;color:#7a8494;display:flex;justify-content:space-between">${side}</div>`
    const to = path.join(out, file.replace('.html', '.pdf'))
    await page.pdf({path: to, format: 'A4', printBackground: true, displayHeaderFooter: true, margin: {top: '16mm', bottom: '18mm', left: '16mm', right: '16mm'}, outline: true, tagged: true,
      headerTemplate: '<span></span>', footerTemplate: foot(`<span>${title}</span><span><span class="pageNumber"></span>／<span class="totalPages"></span></span>`)})
    console.log(path.basename(to), Math.round(fs.statSync(to).size / 1024) + ' KB')
  }
  await browser.close()
}

;(async () => { if (only !== 'pdf') await take(); if (only !== 'shots') await print() })().catch(e => { console.error(e); process.exit(1) })
