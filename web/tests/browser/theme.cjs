// The colour theme switch: one press swaps dark and light, the menu offers
// following the device, the choice survives a reload and follows the account
// to a new device, the sign-in page has the switch too, and the Pine
// workspace stays dark in the light theme.
// Serve the fixture first: SITE_PREVIEW=1 PREVIEW_WEB_DIR=<vite build>
// go test -run '^TestSitePreview$' ./internal/httpapi (127.0.0.1:8081).
const {chromium} = require('playwright')
const assert = require('node:assert/strict')

const base = 'http://127.0.0.1:8081'
const theme = page => page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.themeChoice])

;(async () => {
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'})
  const errors = []
  try {
    const device = await browser.newContext({viewport: {width: 1280, height: 860}})
    const page = await device.newPage()
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(base + '/__qa/enter')
    const toolbar = page.locator('.topbar .theme-switch')
    await toolbar.waitFor()
    const more = toolbar.getByRole('button', {name: '選擇樣式'})
    const menu = page.getByRole('menu', {name: '樣式'})
    const pick = async label => { await more.click(); await menu.getByRole('menuitemradio', {name: label}).click(); await menu.waitFor({state: 'detached'}) }
    const saved = () => page.evaluate(() => fetch('/api/v1/preferences/theme').then(r => r.json()).then(r => r.theme))

    // Start from dark, the default.
    await pick('深色')
    assert.deepEqual(await theme(page), ['dark', 'dark'])
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(12, 17, 25)')

    // One press swaps to light; the page, the account and the device follow.
    await toolbar.locator('.theme-toggle').click()
    assert.deepEqual(await theme(page), ['light', 'light'])
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(243, 245, 248)')
    assert.equal(await page.evaluate(() => document.querySelector('meta[name=theme-color]').content), '#f3f5f8')
    await page.waitForFunction(() => localStorage.getItem('twstock:theme') === 'light')
    assert.equal(await saved(), 'light')
    assert.match(await toolbar.locator('.theme-toggle').getAttribute('aria-label'), /目前明亮.*改為深色/)

    // The menu: three choices, the current one checked, keyboard and Escape.
    await more.click()
    await menu.waitFor()
    assert.deepEqual(await menu.getByRole('menuitemradio').evaluateAll(items => items.map(i => [i.textContent.replace('✓', ''), i.getAttribute('aria-checked')])),
      [['深色', 'false'], ['明亮', 'true'], ['跟隨系統', 'false']])
    assert.equal(await page.evaluate(() => document.activeElement.textContent.replace('✓', '')), '明亮')
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement.textContent.replace('✓', '')), '跟隨系統')
    await page.keyboard.press('Escape')
    await menu.waitFor({state: 'detached'})
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '選擇樣式')

    // Following the device: the page changes with the system setting.
    await page.emulateMedia({colorScheme: 'dark'})
    await pick('跟隨系統')
    assert.deepEqual(await theme(page), ['dark', 'system'])
    await page.emulateMedia({colorScheme: 'light'})
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    assert.equal(await saved(), 'system')

    // A reload keeps the choice, from the first paint on.
    await pick('明亮')
    await page.reload()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
    await page.locator('.topbar').waitFor()

    // Charts follow the theme, the Pine workspace too: its panels, its
    // editor and the chart (Vela's light theme), with the candles' colours.
    await page.goto(base + '/?symbol=2330&mode=daily')
    await page.locator('.workbench').waitFor()
    await page.getByRole('button', {name: '進階分析', exact: true}).click()
    const workspace = page.locator('.pine-workspace')
    await workspace.locator('.pine-canvas canvas').first().waitFor()
    assert.deepEqual(await workspace.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color, getComputedStyle(el.querySelector('.pine-header')).backgroundColor]),
      ['rgb(243, 245, 248)', 'rgb(28, 31, 36)', 'rgb(255, 255, 255)'])
    assert.equal(await workspace.locator('.pine-code').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)')

    // A new device signs in and takes the account's choice.
    const other = await browser.newContext({viewport: {width: 1280, height: 860}})
    const second = await other.newPage()
    await second.goto(base + '/__qa/enter')
    await second.locator('.topbar').waitFor()
    await second.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    assert.equal(await second.evaluate(() => localStorage.getItem('twstock:theme')), 'light')
    await other.close()

    // The sign-in page uses the device's choice and has its own switch.
    const signedOut = await browser.newContext({viewport: {width: 1280, height: 860}})
    await signedOut.addInitScript(() => localStorage.setItem('twstock:theme', 'light'))
    const login = await signedOut.newPage()
    await login.goto(base + '/')
    await login.locator('.auth-shell').waitFor()
    assert.equal(await login.evaluate(() => document.documentElement.dataset.theme), 'light')
    await login.locator('.auth-theme .theme-toggle').click()
    assert.equal(await login.evaluate(() => document.documentElement.dataset.theme), 'dark')
    await signedOut.close()

    // Leave the fixture account dark for the next run.
    await page.goto(base + '/')
    await page.locator('.topbar').waitFor()
    await pick('深色')
    await device.close()
    assert.deepEqual(errors, [])
    console.log('theme switch ok')
  } catch (e) {
    console.error(e)
    process.exitCode = 1
  } finally {
    await browser.close()
  }
})()
