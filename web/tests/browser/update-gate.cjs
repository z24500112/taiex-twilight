// 新版本提示 (user, 2026-12-28) against TestSitePreview: once the site starts
// with other files than the page has, nothing can be done but loading it again.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test
// -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081), then
// node tests/browser/update-gate.cjs [screenshot dir] [the vite build, to replace it for real]
const {chromium} = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const base = 'http://127.0.0.1:8081', out = process.argv[2] || '', built = process.argv[3] || ''
const exact = name => ({name, exact: true})

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}}), page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const shot = async (p, name) => { if (out) { fs.mkdirSync(out, {recursive: true}); await p.screenshot({path: path.join(out, name + '.png')}) } }
  const gate = p => p.getByRole('dialog', exact('暮盤有新版本'))
  let version = ''
  await context.route('**/api/v1/**', async route => {
    const r = await route.fetch().catch(() => null)
    if (!r) return route.abort().catch(() => {})
    await route.fulfill({response: r, headers: version ? {...r.headers(), 'x-web-version': version} : r.headers()}).catch(() => {})
  })
  try {
    await page.goto(base + '/__qa/enter')
    await page.locator('.topbar').waitFor()
    await page.waitForTimeout(800)
    assert.equal(await gate(page).count(), 0, 'the newest page is told to load again')

    // A new version is out: any answer says so.
    version = 'index-NEWER.js index-NEWER.css'
    await page.evaluate(() => fetch('/api/v1/health'))
    const menu = page.locator('aside.sidebar .sidebar-toggle').first(), before = await page.locator('aside.sidebar').getAttribute('class')
    await menu.click()
    // Whatever the page asks next is enough; the theme button asks at once.
    await page.locator('.topbar button').first().click({timeout: 2000}).catch(() => {})
    await gate(page).waitFor({timeout: 65000})
    await shot(page, 'update-1440')
    const after = await page.locator('aside.sidebar').getAttribute('class')
    assert.notEqual(before, after)
    // Neither a click, nor Esc however often, nor the keyboard gets past it.
    await assert.rejects(menu.click({timeout: 1500}))
    await page.mouse.click(120, 300)
    for (let i = 0; i < 4; i++) await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    assert.equal(await gate(page).isVisible(), true)
    assert.equal(await page.locator('aside.sidebar').getAttribute('class'), after)
    for (let i = 0; i < 6; i++) await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => !document.activeElement || document.activeElement === document.body || !!document.activeElement.closest('dialog')), true, 'the focus left the dialog')
    await page.setViewportSize({width: 390, height: 800}); await shot(page, 'update-390')
    const box = await gate(page).boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 390)
    await page.setViewportSize({width: 1440, height: 1000})

    // Loaded again and still old: it says what else to do. Then the new page is in.
    await gate(page).getByRole('button', exact('重新整理')).click()
    await gate(page).waitFor()
    await page.getByText('剛才重新整理後還是舊的版本').waitFor()
    const opened = await page.evaluate(() => performance.timeOrigin)
    await gate(page).getByRole('button', exact('重新整理')).click()
    await page.waitForFunction(t => performance.timeOrigin !== t, opened)
    version = ''
    await page.reload(); await page.locator('.topbar').waitFor(); await page.waitForTimeout(800)
    assert.equal(await gate(page).count(), 0)
    await menu.click()

    // An older version put back is no reason to load again.
    version = 'index-NEWER.js'
    await page.reload(); await gate(page).waitFor()
    version = ''
    await gate(page).waitFor({state: 'detached', timeout: 65000})

    // The page of the agreement as well.
    version = 'index-NEWER.js'
    await page.goto(base + '/oauth/authorize?client_id=ai_preview&response_type=code')
    await gate(page).waitFor()
    version = ''

    if (built) {
      // For real: the site's own files are replaced while the page is open.
      const file = path.join(built, 'index.html'), old = fs.readFileSync(file, 'utf8'), name = old.match(/\/assets\/(index-[^"]+\.js)/)[1], next = name.replace('index-', 'index-NEXT-')
      const real = await (await browser.newContext()).newPage()
      await real.goto(base + '/__qa/enter'); await real.locator('.topbar').waitFor(); await real.waitForTimeout(500)
      try {
        fs.copyFileSync(path.join(built, 'assets', name), path.join(built, 'assets', next))
        fs.writeFileSync(file, old.replace(name, next))
        const at = Date.now()
        await gate(real).waitFor({timeout: 65000})
        console.log('seen after', Math.round((Date.now() - at) / 1000), 's without a click')
        await gate(real).getByRole('button', exact('重新整理')).click()
        await real.locator('.topbar').waitFor(); await real.waitForTimeout(1500)
        assert.equal(await gate(real).count(), 0)
        assert.equal(await real.evaluate(n => !!document.querySelector(`script[src="/assets/${n}"]`), next), true)
      } finally { fs.writeFileSync(file, old); fs.rmSync(path.join(built, 'assets', next), {force: true}) }
    }
    assert.deepEqual(errors, [])
    console.log('Update gate: seen, held, loaded again ok')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
