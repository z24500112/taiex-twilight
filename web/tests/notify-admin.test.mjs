import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cellBadges, methodText, noFilter, outcomeText, recordSource, recordsPath, stateText } from '../src/notify-admin.ts'
import { deviceState } from '../src/notifications.ts'

test('a binding, a way and a member say how they are', () => {
  assert.deepEqual(['stopped', 'off', 'failing', 'ok', 'new'].map(state => stateText({ state, failures: 3 })[0]), ['管理員已停用', '系統已停用', '最近 3 次失敗', '正常', '尚未送過'])
  const count = more => ({ kind: 'telegram', members: 2, total: 3, ok: 3, failing: 0, off: 0, stopped: 0, ...more })
  assert.deepEqual(methodText(count({ members: 0, total: 0, ok: 0 })), ['沒有人綁定', ''])
  assert.deepEqual(methodText(count({})), ['3 個可用', 'completed'])
  assert.deepEqual(methodText(count({ ok: 1, off: 1, stopped: 1 })), ['1 個可用、1 個系統停用、1 個管理員停用', 'waiting'])
  assert.deepEqual(methodText(count({ ok: 0, off: 3 })), ['0 個可用、3 個系統停用', 'failed'])
  const binding = (kind, state, failures = 0) => ({ kind, state, failures })
  const member = { bindings: [binding('browser', 'failing', 2), binding('browser', 'ok'), binding('browser', 'ok'), binding('discord', 'stopped')] }
  assert.deepEqual(cellBadges(member, 'browser').map(b => b.text), ['正常 2 個', '最近 2 次失敗'])
  assert.deepEqual(cellBadges(member, 'telegram'), [])
  assert.equal(deviceState({ stopped: true, disabled_at: '2026-12-26', last_error: '', failures: 0 }), '管理員已停用')
})

test('a record says what it is about, which way it went and how it was taken', () => {
  const record = more => ({ rule_name: '', task: null, source: 'rule', ways: ['browser'], outcome: 'ok', sent: 2, failed: 0, ...more })
  assert.equal(recordSource(record({ rule_name: '急漲' })), '規則「急漲」')
  assert.equal(recordSource(record({ source: 'screening', task: { kind: 'screening', run: 1 } })), '快速選股完成')
  assert.equal(recordSource(record({ source: 'pine_notify', ways: ['mail'] })), 'Pine 腳本通知的信件')
  assert.deepEqual(outcomeText(record({})), ['送達 2／2', 'completed'])
  assert.deepEqual(outcomeText(record({ outcome: 'partial', failed: 1 })), ['送達 2／3', 'waiting'])
  assert.deepEqual(outcomeText(record({ outcome: 'failed', sent: 0, failed: 1 })), ['送達 0／1', 'failed'])
  assert.deepEqual(outcomeText(record({ outcome: 'none', sent: 0, ways: [] })), ['沒有可送的裝置', ''])
  assert.deepEqual(['ok', 'failed', 'pending'].map(outcome => outcomeText(record({ outcome, ways: ['mail'] }))[0]), ['已寄出', '寄信失敗', '等待寄出'])
  assert.equal(recordsPath(noFilter, 1), '/admin/notify/records?page=1')
  assert.equal(recordsPath({ ...noFilter, user: '3', way: 'mail', q: ' 台積電 ' }, 2), '/admin/notify/records?user=3&way=mail&q=' + encodeURIComponent('台積電') + '&page=2')
})
