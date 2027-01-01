// 通行密鑰 in a real browser, with a device the browser makes up: signing in,
// the reminder, 我的帳號, and confirming who it is. Serve the fixture first:
// PASSKEY_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestPasskeyPreview$' ./internal/httpapi
// node tests/browser/passkeys.cjs [<folder for screenshots>]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {chromium} = require('playwright')
const {layoutIssues} = require('./layout-checks.cjs')

const base = 'http://localhost:8081', shots = process.argv[2]
const password = 'CorrectHorse!Passkey'
const exact = name => ({name, exact: true})
const sizes = [[1440, 900], [1024, 768], [820, 1100], [390, 844], [360, 740]]

async function device(page, more = {}) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: false, ...more}})
  const on = enabled => cdp.send('WebAuthn.setAutomaticPresenceSimulation', {authenticatorId, enabled})
  return {
    /** The owner puts a finger on it while fn goes on. */
    async touch(fn) { await on(true); try { return await fn() } finally { await on(false) } },
    kept: async () => (await cdp.send('WebAuthn.getCredentials', {authenticatorId})).credentials,
    owner: isUserVerified => cdp.send('WebAuthn.setUserVerified', {authenticatorId, isUserVerified}),
    off: () => cdp.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId}),
  }
}
const qa = async (method, url) => (await fetch(base + '/__qa/' + url, {method})).json()
const code = async name => (await qa('GET', 'code/' + name)).code

async function look(page, name, themes = ['dark', 'light']) {
  const issues = []
  for (const theme of themes) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t }, theme)
    for (const [width, height] of sizes) {
      await page.setViewportSize({width, height})
      await page.waitForTimeout(120)
      for (const issue of await page.evaluate(layoutIssues, {theme})) issues.push(`${name} ${theme} ${width}: ${JSON.stringify(issue)}`)
      if (shots) await page.screenshot({path: path.join(shots, `${name}-${theme}-${width}.png`)})
    }
  }
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await page.setViewportSize({width: 1440, height: 900})
  return issues
}

async function byPassword(page, name) {
  await page.getByLabel('帳號或 Email').fill(name)
  await page.getByLabel('密碼', {exact: true}).fill(password)
  await page.getByRole('button', exact('登入')).click()
  await page.getByLabel('六位數驗證碼').fill(await code(name))
  await page.getByRole('button', exact('驗證並登入')).click()
  await page.locator('.sidebar').waitFor()
}
async function account(page, tab) {
  await page.locator('.account-trigger').click()
  await page.getByRole('tab', exact(tab)).click()
}
async function signOut(page) {
  // As the button of the sidebar does, without hunting for it at every width.
  await page.evaluate(async () => { const me = await (await fetch('/api/v1/auth/me')).json(); await fetch('/api/v1/auth/logout', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf}, body: '{}'}) })
  await page.goto(base)
  await page.getByRole('button', exact('使用通行密鑰登入')).waitFor()
}

;(async () => {
  if (shots) fs.mkdirSync(shots, {recursive: true})
  const browser = await chromium.launch({headless: true, executablePath: process.env.CHART_QA_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'}), issues = [], name = 'passkey_' + Date.now().toString(36)
  const context = await browser.newContext({locale: 'zh-TW', viewport: {width: 1440, height: 900}}), page = await context.newPage()
  const failures = []
  page.setDefaultTimeout(10000)
  // A made-up device answers the list at the field at once, before the button
  // can be pressed: the list is off but where it is what is tried.
  await context.addInitScript(() => { if (window.PublicKeyCredential && sessionStorage.getItem('qa:list') !== 'on') PublicKeyCredential.isConditionalMediationAvailable = async () => false })
  page.on('pageerror', e => failures.push(String(e)))
  await qa('POST', 'member/' + name)
  const phone = await device(page)
  await page.goto(base)
  const button = page.getByRole('button', exact('使用通行密鑰登入'))
  await button.waitFor()
  assert.equal(await page.getByLabel('帳號或 Email').getAttribute('autocomplete'), 'username webauthn')
  issues.push(...await look(page, 'login'))

  // Nothing to sign in with yet: the browser says no, and the page says why.
  await phone.touch(async () => { await button.click(); await page.getByRole('alert').waitFor() })
  assert.match(await page.getByRole('alert').textContent(), /沒有完成驗證/)

  // The password still works, and then the reminder comes.
  await byPassword(page, name)
  const reminder = page.getByRole('dialog', {name: '下次用指紋或臉部登入？'})
  await reminder.waitFor()
  issues.push(...await look(page, 'reminder'))
  await phone.owner(false)
  await phone.touch(async () => { await reminder.getByRole('button', exact('現在設定')).click(); await reminder.getByRole('alert').waitFor() })
  assert.match(await reminder.getByRole('alert').textContent(), /沒有建立通行密鑰/)
  issues.push(...await look(page, 'reminder-failed', ['dark']))
  await phone.owner(true)
  await phone.touch(async () => { await reminder.getByRole('button', exact('現在設定')).click(); await reminder.waitFor({state: 'detached'}) })
  assert.match(await page.locator('.toast').textContent(), /通行密鑰已設定/)
  const [made] = await phone.kept()
  assert.equal(made.rpId, 'localhost')
  assert.equal(made.isResidentCredential, true)

  // Signed in by one press, without the reminder.
  await signOut(page)
  await phone.touch(async () => { await button.click(); await page.locator('.sidebar').waitFor() })
  assert.match(await page.locator('.account-trigger').textContent(), /驗收會員/)
  await page.waitForTimeout(800)
  assert.equal(await reminder.count(), 0)
  // And from the browser's list at the field, without a press on the page.
  await signOut(page)
  await page.evaluate(() => sessionStorage.setItem('qa:list', 'on'))
  await phone.touch(async () => { await page.goto(base); await page.locator('.sidebar').waitFor() })
  await page.evaluate(() => sessionStorage.removeItem('qa:list'))

  // 我的帳號: what there is, its name, and a second device.
  await account(page, '通行密鑰')
  const panel = page.locator('.passkeys'), row = panel.locator('.passkey-item')
  await row.first().waitFor()
  assert.match(await row.first().textContent(), /目前登入使用/)
  issues.push(...await look(page, 'panel'))
  await panel.getByRole('button', {name: /^更改/}).click()
  await panel.getByLabel('名稱', {exact: true}).fill('我的手機（一個刻意取得很長很長，用來檢查換行的名稱，最多四十個字）')
  issues.push(...await look(page, 'rename', ['dark']))
  await panel.getByLabel('名稱', {exact: true}).fill('我的手機')
  await panel.getByRole('button', exact('儲存名稱')).click()
  await row.getByText('我的手機').waitFor()
  // The same device has one already.
  await phone.touch(async () => { await panel.getByRole('button', exact('新增通行密鑰')).click(); await panel.getByRole('alert').waitFor() })
  assert.match(await panel.getByRole('alert').textContent(), /已經有暮盤的通行密鑰/)
  // Another one, a while after signing in: who it is, and a press of its own.
  await qa('POST', 'later')
  await panel.getByRole('button', exact('新增通行密鑰')).click()
  const confirmKey = page.getByRole('button', exact('用通行密鑰確認'))
  await confirmKey.waitFor()
  issues.push(...await look(page, 'confirm'))
  await page.getByRole('button', exact('改用密碼和驗證碼')).click()
  issues.push(...await look(page, 'confirm-password'))
  await panel.getByLabel('目前密碼').fill('wrong wrong wrong')
  await panel.getByLabel('六位數驗證碼').fill('000000')
  await panel.getByRole('button', exact('確認身分')).click()
  await panel.getByRole('alert').waitFor()
  await page.getByRole('button', exact('改用通行密鑰')).click()
  await phone.touch(async () => { await confirmKey.click(); await panel.getByRole('button', exact('建立通行密鑰')).waitFor() })
  issues.push(...await look(page, 'create', ['dark']))
  await phone.off()
  const key = await device(page, {transport: 'usb'})
  await key.touch(async () => { await panel.getByRole('button', exact('建立通行密鑰')).click(); await panel.getByLabel('名稱', {exact: true}).waitFor() })
  assert.equal(await panel.getByLabel('名稱', {exact: true}).inputValue(), '安全金鑰')
  await panel.getByRole('button', exact('儲存名稱')).click()
  await page.waitForFunction(() => document.querySelectorAll('.passkey-item .passkey-text').length === 2)
  issues.push(...await look(page, 'two'))

  // Codes anew, by the passkey alone.
  await page.getByRole('tab', exact('兩步驟驗證')).click()
  await page.getByRole('button', exact('重新產生備援碼')).click()
  await key.touch(async () => { await confirmKey.click(); await page.locator('.otp-code-list li').first().waitFor() })
  assert.equal(await page.locator('.otp-code-list li').count(), 10)
  await page.getByLabel('我已將備援碼保存到安全的位置').check()
  await page.getByRole('button', exact('完成')).click()
  // A new address, by the passkey: the address itself is still looked at first.
  await page.getByRole('tab', exact('基本資料')).click()
  await page.getByRole('button', exact('新增 Email')).click()
  await confirmKey.waitFor()
  issues.push(...await look(page, 'email', ['dark']))
  await confirmKey.click()
  assert.equal(await page.getByLabel('Email 六位數驗證碼').count(), 0)
  await page.getByLabel('要驗證的 Email').fill(name + '@example.com')
  await key.touch(async () => { await confirmKey.click(); await page.getByLabel('Email 六位數驗證碼').waitFor() })
  await page.getByRole('button', exact('取消申請')).click()
  // 修改密碼 leads to the passkeys.
  await page.getByRole('tab', exact('修改密碼')).click()
  await page.getByRole('button', exact('檢查通行密鑰')).click()
  await row.nth(1).waitFor()

  // Taken away, after being asked; Esc is for the question, not for the drawer.
  const question = page.getByRole('dialog', {name: /^移除「/})
  await panel.getByRole('button', exact('移除「我的手機」')).click()
  await question.waitFor()
  issues.push(...await look(page, 'remove', ['dark']))
  await page.keyboard.press('Escape')
  await question.waitFor({state: 'detached'})
  assert.equal(await panel.count(), 1)
  await panel.getByRole('button', exact('移除「我的手機」')).click()
  await question.getByRole('button', exact('移除')).click()
  await page.waitForFunction(() => document.querySelectorAll('.passkey-item').length === 1)
  assert.match(await panel.getByRole('status').textContent(), /已移除「我的手機」/)
  await panel.getByRole('button', exact('移除「安全金鑰」')).click()
  await question.getByRole('button', exact('移除')).click()
  await panel.getByText('還沒有設定通行密鑰。').waitFor()
  await page.keyboard.press('Escape')
  await panel.waitFor({state: 'detached'})

  // A passkey the site no longer has; then 「不再提醒」 is kept.
  await signOut(page)
  if ((await key.kept()).length) {
    await key.touch(async () => { await button.click(); await page.getByRole('alert').waitFor() })
    assert.match(await page.getByRole('alert').textContent(), /已經從暮盤移除|沒有完成驗證/)
  }
  await key.off()
  const laptop = await device(page)
  await page.goto(base)
  await byPassword(page, name)
  await reminder.getByRole('button', exact('下次再說')).click()
  await signOut(page)
  await byPassword(page, name)
  await reminder.getByRole('button', exact('不再提醒')).click()
  await signOut(page)
  await byPassword(page, name)
  await page.waitForTimeout(1200)
  assert.equal(await reminder.count(), 0)
  await laptop.off()
  await signOut(page)

  // What an administrator sees of it, and resets with one.
  const desk = await device(page)
  await byPassword(page, 'keys_admin')
  await desk.touch(async () => { await reminder.getByRole('button', exact('現在設定')).click(); await reminder.waitFor({state: 'detached'}) })
  const menu = page.locator('aside.sidebar')
  while (!await menu.getByRole('button', exact('會員管理')).count()) await menu.locator('[aria-expanded="false"]').last().click()
  await menu.getByRole('button', exact('會員管理')).click()
  await page.getByRole('columnheader', exact('通行密鑰')).waitFor()
  await page.locator('tr', {hasText: name}).getByRole('button', exact('管理')).click()
  await page.getByLabel('異動／重設原因').fill('手機遺失')
  await page.getByRole('button', exact('重設會員 OTP 驗證器')).click()
  await confirmKey.scrollIntoViewIfNeeded()
  issues.push(...await look(page, 'admin', ['dark']))
  await desk.touch(async () => { await confirmKey.click(); await page.getByLabel('OTP 重設連結').waitFor() })

  // At another address, and in a browser without them.
  const other = await context.newPage()
  await other.goto('http://127.0.0.1:8081')
  await other.getByRole('link', exact(base)).waitFor()
  assert.equal(await other.getByRole('button', exact('使用通行密鑰登入')).count(), 0)
  issues.push(...await look(other, 'elsewhere', ['dark', 'light']))
  const plain = await (await browser.newContext()).newPage()
  await plain.addInitScript(() => { delete window.PublicKeyCredential })
  await plain.goto(base)
  await plain.getByRole('button', exact('登入')).waitFor()
  await plain.waitForTimeout(600)
  assert.equal(await plain.getByRole('button', exact('使用通行密鑰登入')).count(), 0)

  await browser.close()
  assert.deepEqual(failures, [])
  console.log(issues.length ? issues.join('\n') : 'no layout issues')
  console.log('passkeys: ok')
})().catch(e => { console.error(e); process.exit(1) })
