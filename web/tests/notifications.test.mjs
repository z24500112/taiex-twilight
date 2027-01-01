import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botTokenError, deliverySource, missingKinds, taskKinds, taskWaits, resultLabel, webhookError, browserLabel, testSteps, deliveryFromURL, deviceState, draftError, draftOf, fromTemplate, keyBytes, newDraft, presets, pushSupport, render,
  sameDraft, sampleMessage, scanTimes, templateError, universeOf, wire, withUniverse } from '../src/notifications.ts'
import { clean, describe, groupRoot } from '../src/conditions.ts'
import { ruleTemplates, templateDraft, templateGroups } from '../src/notify-templates.ts'

test('a new rule starts from the Bollinger breakout and validates', () => {
  const d = newDraft()
  assert.equal(draftError(d), '')
  assert.deepEqual(d.definition.condition.children[0], presets[0].condition)
  assert.equal(presets[0].condition.op, 'cross_up')
  assert.equal(presets[0].condition.right.field, 'boll_upper')
  // A preset is copied, not shared.
  d.definition.condition.children[0].op = 'lt'
  assert.equal(presets[0].condition.op, 'cross_up')
})

test('draft errors speak the member\'s words', () => {
  const d = newDraft()
  const cases = [
    [{ ...d, name: '  ' }, '請填寫規則名稱'],
    [{ ...d, interval_minutes: 2 }, '請選擇掃描頻率'],
    [{ ...d, start_time: '08:59' }, '時段須在 09:00～13:30 之間，開始不晚於結束'],
    [{ ...d, end_time: '13:31' }, '時段須在 09:00～13:30 之間，開始不晚於結束'],
    [{ ...d, start_time: '11:00', end_time: '10:00' }, '時段須在 09:00～13:30 之間，開始不晚於結束'],
    [{ ...d, title_template: '' }, '請填寫通知標題'],
    [{ ...d, body_template: '{股價}' }, '通知內容的「{股價}」不是可用的代入欄位'],
    [{ ...d, definition: { ...d.definition, markets: [] } }, '請至少選擇一個市場'],
  ]
  for (const [draft, message] of cases) assert.equal(draftError(draft), message)
  assert.equal(templateError('通知內容', '字'.repeat(301), 300), '通知內容最多 300 個字')
})

test('render fills placeholders as the server does', () => {
  const m = sampleMessage('布林上軌突破')
  assert.equal(render('{規則名稱}', m), '布林上軌突破')
  assert.equal(render('{時間} 新符合 {檔數} 檔：{名單}', m), '10:12 新符合 3 檔：2330 台積電、2317 鴻海、2454 聯發科')
  assert.equal(render('{第一檔} {第一檔價格} {第一檔漲跌幅}', m), '2330 台積電 1085 +3.25%')
  assert.equal(render('{未知}', m), '{未知}')
  const many = { ...m, hits: Array.from({ length: 7 }, (_, i) => ({ symbol: String(1000 + i), name: '股' + i })) }
  assert.equal(render('{名單}', many), '1000 股0、1001 股1、1002 股2、1003 股3、1004 股4…')
})

test('scan times follow the interval from the start', () => {
  assert.deepEqual(scanTimes({ interval_minutes: 15, start_time: '09:30', end_time: '10:00' }), ['09:30', '09:45', '10:00'])
  assert.equal(scanTimes({ interval_minutes: 1, start_time: '09:00', end_time: '13:30' }).length, 271)
  assert.deepEqual(scanTimes({ interval_minutes: 5, start_time: '11:00', end_time: '10:00' }), [])
})

test('scope and template round trips', () => {
  const d = newDraft().definition
  const u = { markets: ['twse'], symbols: ['2330'], include_etf: true, watch_only: true, watch_group_ids: [3] }
  const next = withUniverse({ ...d, capital_tiers: ['large'] }, u)
  assert.deepEqual(universeOf(next), u)
  assert.equal(next.capital_tiers, undefined)
  assert.deepEqual(next.condition, d.condition)
  const t = fromTemplate({ markets: ['tpex'], symbols: [], include_etf: false, watch_only: false, condition: { op: 'and', children: [] }, sort_capital: true, descending: false })
  assert.deepEqual(t.sort, { field: 'change_rate' })
  assert.equal(t.descending, false)
  assert.deepEqual(t.markets, ['tpex'])
})

test('a draft compares and goes out without the editor\'s keys', () => {
  const d = newDraft()
  const edited = { ...d, definition: { ...d.definition, condition: groupRoot(d.definition.condition) } }
  assert.ok(sameDraft(d, edited, clean))
  assert.ok(!JSON.stringify(wire(edited, clean)).includes('_key'))
  assert.ok(!sameDraft(d, { ...edited, interval_minutes: 1 }, clean))
  assert.deepEqual(Object.keys(draftOf(d)), ['name', 'enabled', 'definition', 'interval_minutes', 'start_time', 'end_time', 'title_template', 'body_template', 'channels'])
})

test('browser helpers', () => {
  assert.match(pushSupport({ isSecureContext: false }), /https/)
  assert.match(pushSupport({ isSecureContext: true, navigator: {} }), /不支援/)
  assert.equal(pushSupport({ isSecureContext: true, navigator: { serviceWorker: {} }, PushManager: {}, Notification: {} }), '')
  assert.equal(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Windows Edge')
  assert.equal(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'), 'Windows Chrome')
  const key = keyBytes('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8')
  assert.equal(key.length, 65)
  assert.equal(key[0], 4)
  assert.equal(deliveryFromURL('/?notify_delivery=12', 'https://stock.example.com'), 12)
  assert.equal(deliveryFromURL('/?symbol=2330', 'https://stock.example.com'), 0)
  assert.equal(deviceState({ disabled_at: '2026-12-21', last_error: '推播服務回應訂閱已失效', failures: 0 }), '已停用：推播服務回應訂閱已失效')
  assert.equal(deviceState({ disabled_at: null, last_error: '', failures: 0, last_success_at: null }), '尚未送過')
})

test('通知測試 checks each step after the one before it', () => {
  const device = {id: 1, endpoint: 'https://push.example/1', label: 'Windows Chrome', created_at: '', updated_at: '', last_success_at: null, failures: 0, last_error: '', disabled_at: null}
  const base = {unsupported: '', permission: 'granted', device, sent: null, received: null, shown: null}
  const states = facts => testSteps({...base, ...facts}).map(s => s.state).join(' ')
  assert.equal(states({}), 'ok ok ok todo todo todo')
  assert.equal(states({sent: 'sending'}), 'ok ok ok wait todo todo')
  assert.equal(states({sent: {ok: true}, received: 'waiting'}), 'ok ok ok ok wait todo')
  assert.equal(states({sent: {ok: true}, received: 'yes'}), 'ok ok ok ok ok todo')
  assert.equal(states({sent: {ok: true}, received: 'yes', shown: 'yes'}), 'ok ok ok ok ok ok')
  const no = testSteps({...base, sent: {ok: true}, received: 'yes', shown: 'no'})
  assert.equal(no[5].state, 'fail')
  assert.match(no[5].note, /Windows 設定 › 系統 › 通知/)
  // A failing step leaves the ones after it to wait for it.
  const denied = testSteps({...base, permission: 'denied', sent: {ok: true}})
  assert.deepEqual(denied.map(s => s.state), ['ok', 'fail', 'todo', 'todo', 'todo', 'todo'])
  assert.match(denied[1].note, /網站設定把「通知」改為允許/)
  assert.equal(denied[3].note, '前一步通過後才會檢查')
  // The way to enable it is the button above the test, in 通知方式 › 瀏覽器推播.
  assert.match(testSteps({...base, device: null})[2].note, /還沒登記：按上方「在這個瀏覽器啟用通知」/)
  assert.match(testSteps({...base, permission: 'default'})[1].note, /按上方「在這個瀏覽器啟用通知」/)
  assert.match(testSteps({...base, device: {...device, disabled_at: '2026-12-19', last_error: '410'}})[2].note, /推播已停用/)
  assert.match(testSteps({...base, sent: {ok: false, error: '404'}})[3].note, /推播服務沒有收下：404/)
  assert.match(testSteps({...base, sent: {ok: true}, received: 'timeout'})[4].note, /30 秒內沒有收到/)
  assert.match(testSteps({...base, unsupported: '這個瀏覽器不支援網頁推播'})[0].note, /不支援/)
})

test('Telegram and Discord: what a member pastes, and the kinds a rule picks', () => {
  const token = '123456789:' + 'A'.repeat(35)
  assert.equal(botTokenError(token), '')
  assert.match(botTokenError(''), /請貼上/)
  assert.match(botTokenError('123:abc'), /格式不對/)
  const hook = 'https://discord.com/api/webhooks/123456789012345678/' + 'h'.repeat(68)
  assert.equal(webhookError(hook), '')
  assert.equal(webhookError(hook + '?thread_id=123456789012345678'), '')
  for (const bad of ['', 'discord.com/api/webhooks/123456789012345678/' + 'h'.repeat(68), 'https://discord.com/api/webhooks/1/x', hook + '/x', hook + '#x'])
    assert.notEqual(webhookError(bad), '', bad)
  const channel = {id: 1, kind: 'telegram', via: 'site', label: 'Telegram・小明', hint: '', created_at: '', last_success_at: null, failures: 0, last_error: '', disabled_at: null}
  assert.deepEqual(missingKinds(['browser', 'telegram', 'discord'], 0, [channel]), ['browser', 'discord'])
  assert.deepEqual(missingKinds(['telegram'], 1, [{...channel, disabled_at: '2026-12-19'}]), ['telegram'])
  assert.equal(resultLabel({kind: 'discord', label: ''}), 'Discord')
  // A rule from before Telegram and Discord goes to the browsers; the kinds keep their order.
  const rule = newDraft()
  delete rule.channels
  assert.deepEqual(draftOf(rule).channels, ['browser'])
  assert.deepEqual(draftOf({...newDraft(), channels: ['discord', 'browser']}).channels, ['browser', 'discord'])
  assert.match(draftError({...newDraft(), channels: []}), /至少選一個通知管道/)
})

test('a delivery says what it is about', () => {
  const from = d => deliverySource({ rule_id: null, rule_name: '', ...d })
  assert.deepEqual(['connected', 'removed'].map(stage => from({ task: { kind: 'ai', run: 3, stage } })), ['AI 接上', 'AI 中斷連線'])
  assert.deepEqual(['connected', 'removed'].map(stage => from({ task: { kind: 'passkey', run: 0, stage } })), ['新增通行密鑰', '移除通行密鑰'])
  assert.equal(from({ rule_id: 3, rule_name: '急漲' }), '規則「急漲」')
  assert.equal(from({}), '測試通知')
  assert.equal(from({ rule_name: '管理員測試通知' }), '管理員測試通知')
  // A deleted rule leaves its name.
  assert.equal(from({ rule_name: '急漲' }), '規則「急漲」')
  assert.equal(from({ task: { kind: 'backtest', run: 5 } }), '策略回測完成')
  assert.equal(from({ task: { kind: 'screening', run: 5, failed: true } }), '快速選股沒有完成')
  assert.equal(from({ task: { kind: 'closure', run: 0, date: '2027-01-01' } }), '股市休市')
  assert.equal(from({ task: { kind: 'industry_flow', run: 0, date: '2027-01-04' } }), '產業連續流入')
  assert.equal(from({ task: { kind: 'later', run: 5 } }), '任務完成')
  // The choices the server takes (internal/notify/tasks.go).
  assert.deepEqual(taskKinds.map(t => t.kind), ['screening', 'backtest', 'pine_notify', 'disposition', 'reminder', 'closure', 'industry_flow'])
  assert.deepEqual(taskWaits.map(w => w[0]), [0, 30, 60, 300])
})

test('every ready rule is one the page can save as it is', () => {
  assert.equal(new Set(ruleTemplates.map(t => t.id)).size, ruleTemplates.length)
  assert.equal(new Set(ruleTemplates.map(t => t.name)).size, ruleTemplates.length)
  for (const t of ruleTemplates) {
    const draft = templateDraft(t, ['browser', 'telegram'])
    assert.equal(draftError(draft), '', t.name)
    assert.deepEqual([draft.enabled, draft.channels, draft.definition.watch_only], [true, ['browser', 'telegram'], t.group === 'watch'], t.name)
    // The editor keeps its condition as it is, so the page knows the rule again.
    assert.deepEqual(clean(groupRoot(draft.definition.condition)), clean(draft.definition.condition), t.name)
    assert.ok(!/undefined|NaN/.test(describe(t.condition, [])), t.name)
  }
  assert.deepEqual([...new Set(ruleTemplates.map(t => t.group))], templateGroups.map(g => g.id))
  assert.deepEqual(templateDraft(ruleTemplates[0], []).channels, ['browser'])
  // Taking a template over leaves the template itself alone.
  templateDraft(ruleTemplates[0]).definition.condition.children.pop()
  assert.equal(ruleTemplates[0].condition.children.length, 3)
})
