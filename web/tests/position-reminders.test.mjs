import test from 'node:test'
import assert from 'node:assert/strict'
import {heldParts, reminderState, ruleWords, wireRule} from '../src/position-reminders.ts'

const fields = [{id: 'close', name: '收盤價', unit: '元'}], condition = {op: 'gt', left: {field: 'close'}, right: {value: 100}}
const day = {date: '2026-12-24', days: 5, close: 101, return: .01, drawdown: 0}
test('a rule in words, and the parts of it that held', () => {
  assert.equal(ruleWords({days: 5}, fields), '進場後第 5 個交易日')
  assert.match(ruleWords({days: 5, op: 'and', condition}, fields), /^進場後第 5 個交易日 且 收盤價 大於 100/)
  assert.match(ruleWords({days: 5, op: 'or', condition}, fields), / 或 /)
  assert.equal(heldParts({days: 5, op: 'or', condition}, day, fields), '已到第 5 天')
  assert.match(heldParts({days: 9, op: 'or', condition}, {...day, condition: true}, fields), /^條件成立：收盤價/)
})
test('where it stands', () => {
  const r = {hit: null, enabled: true, rule: {days: 8}, last: day}
  assert.deepEqual(reminderState(r, true), {text: '還有 3 個交易日', tone: 'wait'})
  assert.equal(reminderState({...r, enabled: false}, true).text, '已暫停'); assert.equal(reminderState(r, false).text, '已暫停')
  assert.equal(reminderState({...r, hit: {date: '2026-12-24'}}, false).text, '12/24 已提醒')
  assert.equal(reminderState({...r, last: {...day, problem: '這天沒有成交，條件不判斷'}}, true).tone, 'warn')
  assert.equal(reminderState({...r, last: null, rule: {condition}}, true).text, '等待條件成立')
})
test('only the part in use is saved', () => {
  assert.deepEqual(wireRule('days', 5, 'and', condition), {days: 5}); assert.deepEqual(wireRule('condition', 5, 'and', condition), {condition})
  assert.deepEqual(wireRule('both', 5, 'or', condition), {days: 5, op: 'or', condition})
})
