import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checks, crossing, firedAt, replaySummary } from '../src/rule-replay.ts'
import { ruleTemplates } from '../src/notify-templates.ts'

const fields = [{ id: 'close', name: '收盤價', unit: '元' }, { id: 'sma', name: '簡單移動平均線 SMA', unit: '元' }, { id: 'change_rate', name: '來源當日漲跌幅', unit: '小數比例' }, { id: 'squeeze', name: '布林帶寬壓縮', unit: '布林值' }]

test('each condition says what it asks and what it found', () => {
  const c = { op: 'and', children: [{ op: 'cross_up', left: { field: 'close' }, right: { field: 'sma', period: 20 } }, { op: 'gte', left: { field: 'change_rate' }, right: { value: 0.02 } },
    { op: 'count', window: 10, count: 1, children: [{ op: 'eq', left: { field: 'squeeze' }, right: { value: true } }] },
    { op: 'or', children: [{ op: 'gt', left: { field: 'close' }, right: { value: 100 } }, { op: 'lt', left: { field: 'close' }, right: { value: 50 } }] }] }
  const judged = { op: 'and', result: null, children: [{ op: 'cross_up', result: true, left: 102.5, right: 101.234 }, { op: 'gte', result: false, left: 0.0123, right: 0.02 },
    { op: 'count', result: false, left: 0, right: 1 }, { op: 'or', result: true, children: [{ op: 'gt', result: true, left: 102.5, right: 100 }, { op: 'lt', result: null, reason: '收盤價缺漏；其他' }] }] }
  assert.deepEqual(checks(c, judged, fields), [
    { text: '收盤價 向上交叉 簡單移動平均線 SMA(20)', result: true, found: '收盤價 102.5，簡單移動平均線 SMA(20) 101.23', depth: 0 },
    { text: '來源當日漲跌幅 大於等於 2%', result: false, found: '來源當日漲跌幅 1.23%', depth: 0 },
    { text: '近 10 天至少 1 天：布林帶寬壓縮 等於 是', result: false, found: '目前 0 天', depth: 0 },
    { text: '任一項成立即可', result: true, found: '', depth: 0, group: 'or' },
    { text: '收盤價 大於 100', result: true, found: '收盤價 102.5', depth: 1 },
    { text: '收盤價 小於 50', result: null, found: '收盤價缺漏', depth: 1 }])
  // Before a trade there is nothing to say of any.
  assert.ok(checks(c, { op: '', result: null, reason: '還沒有成交' }, fields).every(x => x.result === null))
  for (const t of ruleTemplates) assert.ok(checks(t.condition, undefined, []).length >= 1, t.name)
})

test('the first scan that matches tells, once a day', () => {
  const scan = status => ({ status })
  assert.equal(firedAt([scan('unknown'), scan('unmatched'), scan('matched'), scan('matched')]), 2)
  assert.equal(firedAt([scan('unmatched')]), -1)
  const day = (fired, source = 'sampled') => ({ date: '', source, scans: 1, matched: 0, fired })
  assert.equal(replaySummary({ days: [day({}), day(null), day(null, 'none')] }), '最近 2 個交易日，有 1 天會發通知。')
  assert.equal(replaySummary({ days: [day(null)] }), '最近 1 個交易日，一次都不會發通知。')
  assert.equal(replaySummary({ days: [day(null, 'none')] }), '這段期間沒有分鐘資料，無法回放。')
  assert.equal(crossing(ruleTemplates.find(t => t.id === 'ma20_up').condition), true)
  assert.equal(crossing(ruleTemplates.find(t => t.id === 'jump5').condition), false)
})
