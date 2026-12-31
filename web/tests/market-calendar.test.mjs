import test from 'node:test'
import assert from 'node:assert/strict'
import {addDays,closureLabel,dayState,eventsShown,monthRange,readShown,saveShown,shiftMonth,shortDate,yearClosures} from '../src/market-calendar.ts'

test('a month is shown in whole weeks, Sunday first', () => {
  assert.deepEqual(monthRange('2027-01'), {from: '2026-12-27', to: '2027-02-06'})
  assert.deepEqual(monthRange('2026-02'), {from: '2026-02-01', to: '2026-02-28'})
  assert.equal(shiftMonth('2027-01', -1), '2026-12')
  assert.equal(shiftMonth('2026-12', 1), '2027-01')
  assert.equal(addDays('2024-02-28', 1), '2024-02-29')
  assert.equal(shortDate('2027-01-04'), '1/4（一）')
})

test('a cell calls a closed day what people do', () => {
  const name = (kind, name, more = {}) => closureLabel({date: '2027-01-01', open: false, kind, name, ...more})
  assert.equal(name('holiday', '中華民國開國紀念日（補假）'), '元旦（補假）')
  assert.equal(name('holiday', '孔子誕辰紀念日/ 教師節'), '教師節')
  assert.equal(name('holiday', '臺灣光復暨金門古寧頭大捷紀念日（補假）'), '光復節（補假）')
  assert.equal(name('new_year', '農曆除夕及春節'), '除夕及春節')
  assert.equal(name('disaster', '巴威颱風'), '巴威颱風')
  assert.equal(name('disaster', '天然災害', {open: true, expected: true}), '預計休市：天然災害')
  assert.equal(name('weekend', undefined), '')
  assert.equal(closureLabel({date: '2027-02-11', open: true, kind: 'open', name: '農曆春節後開始交易日'}), '')
  assert.equal(dayState({date: '2028-01-03', open: null}), '證交所還沒公布這一年的休市日')
  assert.equal(dayState({date: '2027-02-11', open: true, kind: 'open', name: '農曆春節後開始交易日'}), '正常交易（農曆春節後開始交易日）')
  assert.equal(dayState({date: '2027-01-02', open: false, kind: 'weekend'}), '週末，不開盤')
})

test('a year lists each closure once, with its weekdays and when trading resumes', () => {
  const day = (date, open, kind, name) => ({date, open, kind, name})
  const days = [
    day('2026-10-22', true), day('2026-10-23', false, 'disaster', '薔琵颱風'), day('2026-10-24', false, 'weekend'), day('2026-10-25', false, 'holiday', '臺灣光復暨金門古寧頭大捷紀念日'),
    day('2026-10-26', false, 'holiday', '臺灣光復暨金門古寧頭大捷紀念日（補假）'), day('2026-10-27', true), day('2026-10-31', false, 'weekend'), day('2026-11-01', false, 'weekend'), day('2026-11-02', true),
    day('2026-12-25', false, 'holiday', '行憲紀念日')]
  assert.deepEqual(yearClosures(days), [
    {from: '2026-10-23', to: '2026-10-26', reopens: '2026-10-27', days: 2, names: ['薔琵颱風', '光復節'], kinds: ['disaster', 'holiday']},
    {from: '2026-12-25', to: '2026-12-25', reopens: '', days: 1, names: ['行憲紀念日'], kinds: ['holiday']}])
})

test('what is shown besides the closures is remembered', () => {
  const kept = {}
  const storage = {getItem: k => kept[k] ?? null, setItem: (k, v) => { kept[k] = v }}
  assert.deepEqual(readShown(storage), ['expiry', 'report', 'dividend', 'conference'])
  saveShown(['report'], storage)
  assert.deepEqual(readShown(storage), ['report'])
  saveShown([], storage)
  assert.deepEqual(readShown(storage), [])
  kept[Object.keys(kept)[0]] = '{'
  assert.equal(readShown(storage).length, 4)
  const day = {date: '2027-01-11', open: true, events: [{kind: 'revenue', title: 'a'}, {kind: 'report', title: 'b'}, {kind: 'dividend', title: 'c'}]}
  assert.deepEqual(eventsShown(day, ['report']).map(e => e.title), ['a', 'b'])
  assert.deepEqual(eventsShown({date: '2027-01-12', open: true}, ['report']), [])
})
