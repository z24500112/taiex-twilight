import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callsPath, countText, isLive, noCalls, scopeName, scopes, stateReason, stateText } from '../src/ai-connections.ts'
import { exampleGroups, firstExamples, needText } from '../src/ai-examples.ts'
import { guides, guideOf, localConfig, siteName, wayRows, wayWords } from '../src/ai-guides.ts'

test('every state of a connection has words, and what is wrong says what to do', () => {
 const now = Date.parse('2026-12-28T00:00:00Z')
 assert.deepEqual(stateText({ state: 'expiring', expires_at: '2026-12-30T12:00:00Z' }, now), ['3 天後到期', 'waiting'])
 assert.deepEqual(stateText({ state: 'expiring', expires_at: '2026-12-28T00:00:01Z' }, now), ['1 天後到期', 'waiting'])
 for (const [state, live] of Object.entries({ ok: true, waiting: true, idle: true, expiring: true, expired: false, changed: false, closed: false, revoked: false })) {
  const c = { state, kind: 'key', expires_at: null, revoke_reason: '由管理員中斷' }
  assert.equal(isLive(c), live)
  assert.ok(stateText(c)[0])
  assert.equal(!!stateReason(c), !live, state)
 }
 assert.match(stateReason({ state: 'expired', kind: 'login', revoke_reason: '' }), /重新登入/)
 assert.equal(stateReason({ state: 'revoked', kind: 'login', revoke_reason: '由管理員中斷' }), '由管理員中斷')
 assert.equal(countText(0), '還沒有 AI 接進暮盤')
 assert.equal(countText(3), '目前有 3 個 AI 接進暮盤')
 assert.deepEqual(scopes.map(s => s.id), ['read', 'run', 'manage', 'admin'])
 assert.equal(scopeName('manage'), '刪除與分享')
})

test('a filter that is empty is left out of the address', () => {
 assert.equal(callsPath('/ai/calls', noCalls, 2), '/ai/calls?page=2')
 assert.equal(callsPath('/admin/ai/calls', { ...noCalls, user: '5', q: ' 台積電 ' }, 1), '/admin/ai/calls?page=1&user=5&q=' + encodeURIComponent('台積電'))
})

test('the guide has every AI, and no step leaves the address or the key out', () => {
 assert.deepEqual(guides.map(g => g.id), ['claude', 'chatgpt', 'gemini', 'antigravity', 'claude-code', 'grok', 'muse', 'local', 'other'])
 const c = { url: 'https://stock.example/mcp', key: 'mpk_example' }
 for (const g of guides) {
  assert.equal(guideOf(g.id), g)
  assert.ok(g.steps.length >= 3 && g.plan && g.phone && g.after, g.id)
  const pasted = g.steps.flatMap(s => s.copy ?? []).map(x => x.value(c)).join('\n')
  assert.ok(pasted.includes(c.url), g.id + ' never gives the address')
  assert.equal(pasted.includes(c.key), g.by === 'key', g.id)
  // Those that sign in end on this site's own page.
  assert.equal(g.steps.some(s => s.text.includes('同意並接上')), g.by === 'login', g.id)
  for (const s of g.steps) {
   assert.doesNotMatch(s.text, /undefined|null/)
   if (s.link) assert.match(s.link.url, /^https:\/\/(claude\.ai|chatgpt\.com|gemini\.google\.com|antigravity\.google|grok\.com)\//)
   const picture = s.picture?.(c)
   if (picture) assert.ok(picture.title && picture.rows.length && (picture.title === siteName || picture.rows.some(r => r.focus)), g.id)
  }
 }
 assert.deepEqual(JSON.parse(localConfig(c)), { mcpServers: { mupan: { url: c.url, headers: { Authorization: 'Bearer mpk_example' } } } })
})

// 外掛程式 or MCP (user, 2026-12-29).
test('the AIs that take a plugin have its steps, and the page tells both ways apart', () => {
  const plugin = {name: 'mupan', version: '1.0.0', updated: '2026-12-29', marketplace: 'https://x.test/plugins/marketplace.json', files: {claude: '/a', chatgpt: '/b', antigravity: '/c'}, manuals: []}
  const c = {url: 'https://x.test/mcp', key: '', plugin}
  assert.deepEqual(guides.filter(g => g.plugin).map(g => g.id), ['claude', 'chatgpt', 'antigravity', 'claude-code'])
  for (const g of guides.filter(g => g.plugin)) {
    const p = g.plugin
    assert.equal(g.by, 'login', g.id)
    assert.ok(p.plan && p.phone && p.after && p.renew && p.twice, g.id)
    // Each gets the plugin one way: a file, or the marketplace. All sign in on the site.
    const files = p.steps.map(s => s.download).filter(Boolean), lines = p.steps.flatMap(s => s.copy ?? []).map(x => x.value(c))
    assert.ok(files.length === 1 && plugin.files[files[0]] || lines.some(l => l.includes(plugin.marketplace)), g.id)
    assert.ok(p.steps.some(s => s.text.includes('同意並接上')), g.id)
    // The bare address is the other way's.
    assert.ok(!lines.includes(c.url), g.id)
    for (const line of [...lines, ...p.renewCopy ?? []]) assert.ok(!line.includes('&&') && !line.includes('\n'), line)
  }
  // A file with a connection in it is 「僅限桌面版」 to ChatGPT (user, 2026-12-30):
  // there the page advises the connection, and says so beside the plugin.
  assert.deepEqual(guides.filter(g => g.plugin?.only).map(g => g.id), ['chatgpt'])
  assert.match(guideOf('chatgpt').plugin.only, /僅限桌面版/)
  assert.match(guideOf('chatgpt').about, /網頁版和應用程式都能用/)
  assert.match(wayWords.choose, /用 ChatGPT.*選 MCP/)
  assert.match(guideOf('chatgpt').steps[0].detail, /先移除/)
  assert.ok(wayWords.mcp && wayWords.plugin && wayWords.choose)
  assert.equal(new Set(wayRows.map(r => r.name)).size, wayRows.length)
  const row = wayRows.find(r => r.name === '哪些 AI 能用')
  for (const g of guides.filter(g => g.plugin)) assert.ok(row.plugin.includes(g.name), g.name)
  for (const g of guides.filter(g => !g.plugin && g.id !== 'other')) assert.ok(row.mcp.includes(g.name), g.name)
})

// 可以請 AI 做什麼 (user, 2026-12-29).
test('the examples say what to ask, the most wanted first', () => {
  assert.deepEqual(exampleGroups.slice(0, 2).map(g => g.name), ['優化策略', '優化選股條件'])
  const all = exampleGroups.flatMap(g => g.items)
  assert.equal(new Set(all.map(x => x.name)).size, all.length)
  assert.equal(new Set(all.map(x => x.say)).size, all.length)
  for (const x of all) {
    assert.ok(x.say.length >= 12 && x.say.length <= 110 && x.get && needText[x.needs], x.name)
    // What makes, changes or runs something needs the second permission; no promise of a gain.
    assert.ok(x.needs === 'run' || !/存成|回測看|各跑|設定|寫一個|自動選股/.test(x.say), x.name)
    assert.doesNotMatch(x.say + x.get, /保證|穩賺|必漲|一定會賺/, x.name)
  }
  assert.deepEqual(firstExamples, exampleGroups.slice(0, 4).map(g => g.items[0]))
  // Better figures of the past are proved on days nobody tuned for.
  assert.match(firstExamples[0].say, /驗證/)
})
