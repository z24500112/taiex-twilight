import test from 'node:test'
import assert from 'node:assert/strict'
import {behindText, earlierDay, fieldNames, isReady, shortDay} from '../src/readiness.ts'

const late = (more = {}) => ({start: '2026-12-01', end: '2026-12-22', wanted: '', complete: '2026-12-21', items: [{id: 'broker', name: '主力買賣超', fields: [], days: []}], ...more})

test('a day of a source in words', () => {
  const day = {date: '2026-12-22', have: 965, expected: 2742, state: 'importing'}
  assert.equal(behindText(day), '12/22 匯入中，目前 965／2,742 檔')
  assert.equal(behindText({...day, have: 0, state: 'waiting', due_at: '2026-12-22T21:10:00+08:00'}), '12/22 還沒有資料，預計 21:10 開始匯入')
  assert.equal(behindText({...day, date: '2026-01-05', state: 'finished'}), '1/5 匯入已結束但不完整，目前 965／2,742 檔')
  assert.equal(behindText({...day, have: 0, state: 'unknown'}), '12/22 還沒有資料')
  assert.equal(behindText({...day, have: 1, expected: 2, state: 'importing'}), '12/22 匯入中，目前 1／2 項')
  assert.equal(shortDay('2026-02-03'), '2/3')
})

test('when to ask, and the day to offer instead', () => {
  assert.equal(isReady(late()), false)
  assert.equal(isReady(late({items: []})), true)
  assert.equal(isReady(late({items: [], wanted: '2026-12-22'})), false)
  assert.equal(earlierDay(late(), false), '2026-12-21')
  assert.equal(earlierDay(late({complete: ''}), false), '')
  // A range that starts after the last complete day has none to end at.
  assert.equal(earlierDay(late({start: '2026-12-22'}), true), '')
  assert.equal(earlierDay(late({start: '2026-12-22'}), false), '2026-12-21')
  assert.equal(earlierDay(late({start: '2026-12-21'}), true), '2026-12-21')
})

test('the conditions are named once each', () => {
  assert.deepEqual(fieldNames({fields: ['主力近5日（張） · 精算', '主力近5日（張）', '融資餘額']}), ['主力近5日（張）', '融資餘額'])
  assert.deepEqual(fieldNames({fields: null}), [])
})
