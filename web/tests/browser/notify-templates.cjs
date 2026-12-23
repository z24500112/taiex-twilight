// 範本規則 (user, 2026-12-23) against TestSitePreview: a member without a rule
// starts at the ready rules, takes one over with a click, opens another in
// the editor first, and sees why a rule cannot be saved. Every template is
// one the server takes. Its rules are removed again at the end.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node --experimental-strip-types tests/browser/notify-templates.cjs [screenshot dir]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081'
const out = process.argv[2] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const {ruleTemplates, templateDraft, templateGroups} = await import('../../src/notify-templates.ts')
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'})
  const page = await (await browser.newContext({viewport: {width: 1440, height: 1000}})).newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async name => { if (out) { fs.mkdirSync(out, {recursive: true}); await page.screenshot({path: path.join(out, name + '.png'), fullPage: true}) } }
  const rules = () => page.evaluate(async () => (await (await fetch('/api/v1/notify/rules')).json()).items)
  // The page's own calls carry the session's token: the same headers for ours.
  let headers = {}
  page.on('request', r => { if (r.method() === 'POST' && r.url().includes('/api/v1/')) headers = r.headers() })
  const send = (method, url, data) => page.request.fetch(base + '/api/v1' + url, {method, headers: {'x-csrf-token': headers['x-csrf-token'] || '', origin: base}, data})
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.getByRole('button', exact('通知設定')).first().click()
    const ready = page.getByRole('region', {name: '範本規則'}), editor = page.getByRole('region', {name: '通知規則設定'})
    await ready.or(editor).first().waitFor()
    // What an earlier run on this fixture left.
    await page.getByRole('button', {name: /^範本規則/}).click()
    if ((await rules()).length) throw Error('start from a fresh fixture')
    await ready.waitFor()
    assert.equal(await ready.locator('[data-template]').count(), ruleTemplates.length)
    assert.match(await ready.locator('[data-template]').first().innerText(), /新手推薦/)
    await ready.getByText('還沒有可以收通知的地方。').waitFor()
    await shot('templates')

    // By kind.
    for (const g of templateGroups) {
      await ready.getByRole('group', {name: '範本分類'}).getByRole('button', {name: new RegExp('^' + g.label)}).click()
      assert.deepEqual((await ready.locator('[data-template]').evaluateAll(l => l.map(x => x.dataset.template))).sort(), ruleTemplates.filter(t => t.group === g.id).map(t => t.id).sort())
    }
    await ready.getByRole('group', {name: '範本分類'}).getByRole('button', {name: /^全部/}).click()

    // One click makes a running rule, and the card then leads to it.
    const card = id => ready.locator(`[data-template="${id}"]`)
    await card('ma20_up').getByRole('button', exact('套用並啟用')).click()
    await card('ma20_up').getByText('已啟用').waitFor()
    await page.waitForFunction(() => /已套用並啟用「站上月線」/.test(document.querySelector('.toast')?.textContent || ''))
    const [made] = await rules()
    assert.deepEqual([made.name, made.enabled, made.interval_minutes, made.channels, made.definition.watch_only], ['站上月線', true, 5, ['browser'], false])
    assert.match(await page.locator('.strategy-list').innerText(), /站上月線\n已啟用 · 每 5 分/)
    await card('ma20_up').getByRole('button', exact('查看規則')).click()
    await editor.waitFor()
    assert.equal(await editor.getByLabel('規則名稱').inputValue(), '站上月線')
    assert.equal(await editor.locator('.save-problem').count(), 0)

    // The title of 2026-12-23: words in braces that are no placeholder.
    const title = editor.getByLabel('通知標題', {exact: true})
    await title.fill('{爆量停利留意可做空單}')
    await editor.locator('.save-problem').getByText('還不能儲存').waitFor()
    assert.match(await editor.locator('.field-problem').innerText(), /通知標題的「\{爆量停利留意可做空單\}」不是可用的代入欄位。大括號只給下面按鈕的欄位用，一般文字不用加。/)
    await shot('problem')
    await editor.getByRole('button', exact('儲存')).click()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-invalid') === 'true')
    // A rule can be stopped all the same, as it was saved.
    await editor.getByRole('button', exact('停用規則')).click()
    await page.waitForFunction(() => /已停用/.test(document.querySelector('.toast')?.textContent || ''))
    assert.deepEqual((await rules()).map(r => [r.enabled, r.title_template]), [[false, '{規則名稱}']])
    assert.equal(await title.inputValue(), '{爆量停利留意可做空單}')
    await editor.getByRole('button', exact('拿掉大括號')).click()
    assert.equal(await title.inputValue(), '爆量停利留意可做空單')
    await editor.getByRole('button', exact('儲存並啟用')).click()
    await page.waitForFunction(() => /已儲存並啟用/.test(document.querySelector('.toast')?.textContent || ''))
    assert.deepEqual((await rules()).map(r => [r.enabled, r.title_template]), [[true, '爆量停利留意可做空單']])

    // 先調整: in the editor, not saved yet.
    await page.getByRole('button', {name: /^範本規則/}).click()
    await card('watch_move').getByRole('button', exact('先調整')).click()
    await editor.waitFor()
    assert.equal(await editor.getByLabel('規則名稱').inputValue(), '自選股漲跌超過 3%')
    assert.equal((await rules()).length, 1)
    await editor.getByRole('button', exact('建立規則')).click()
    await page.locator('.strategy-list').getByText('自選股漲跌超過 3%').waitFor()
    assert.equal((await rules()).find(r => r.name === '自選股漲跌超過 3%').definition.watch_only, true)

    // The server takes every one of them.
    for (const t of ruleTemplates) {
      const r = await send('POST', '/notify/universe', {definition: templateDraft(t).definition})
      assert.equal(r.status(), 200, t.name + ' ' + await r.text())
      const made = await send('POST', '/notify/rules', {...templateDraft(t), name: '驗收 ' + t.id, enabled: false})
      assert.ok(made.ok(), t.name + ' ' + await made.text())
      await send('DELETE', '/notify/rules/' + (await made.json()).id)
    }

    // A phone: one card under another.
    await page.setViewportSize({width: 390, height: 844})
    await page.getByRole('button', {name: /^範本規則/}).click()
    await ready.waitFor()
    await shot('phone')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    for (const r of await rules()) await send('DELETE', '/notify/rules/' + r.id)
    assert.equal((await rules()).length, 0)
    assert.deepEqual(errors, [])
    console.log('notify-templates: ok')
  } catch (e) {
    await shot('failed')
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
