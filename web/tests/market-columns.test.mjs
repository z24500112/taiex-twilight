import test from 'node:test'
import assert from 'node:assert/strict'
import {compactMarketColumns, defaultMarketColumns, dropIndex, marketColumnKeys, marketColumnLabels, moveMarketColumn, normalizeMarketColumns, sameMarketColumns, showMarketColumn, visibleMarketColumns} from '../src/market-columns.ts'

test('the chip columns and 外投本比 are one list, all shown by default, and the valuation waits to be picked', () => {
  assert.equal(defaultMarketColumns.length, 20)
  assert.deepEqual(defaultMarketColumns.filter(c => !c.visible).map(c => marketColumnLabels[c.key]), ['低於合理價', '本益比位置', '預估盈餘年增', '目標價 90 天', '權益報酬率'])
  assert.deepEqual(visibleMarketColumns(defaultMarketColumns).map(k => marketColumnLabels[k]), [
    '市場', '收盤價', '漲跌', '投信 5 日／股本', '主力 5 日／股本', '外資 5 日買超／股本', '400 張大戶週增減', '1000 張大戶週增減',
    '外投 1 日／股本', '外投 5 日／股本', '外投 10 日／股本', '外投 20 日／股本', '籌碼訊號', '短線方向', '%短線方向'])
  // The stock column is not one of them: it is always first.
  assert.ok(!marketColumnKeys.includes('stock'))
  assert.ok(compactMarketColumns.every(k => marketColumnKeys.includes(k)))
})

test('a saved arrangement keeps its order, drops what the page no longer has and adds new columns', () => {
  const saved = [{key: 'ft5', visible: true}, {key: 'gone', visible: true}, {key: 'close', visible: false}, {key: 'ft5', visible: false}, {key: 'market', visible: 'yes'}]
  const list = normalizeMarketColumns(saved)
  assert.deepEqual(list.slice(0, 2), [{key: 'ft5', visible: true}, {key: 'close', visible: false}])
  assert.equal(list.length, 20)
  assert.deepEqual(list.slice(2).map(c => c.key), marketColumnKeys.filter(k => k !== 'ft5' && k !== 'close'))
  // A column added since shows as the default does.
  assert.ok(list.slice(2).every(c => c.visible === !c.key.startsWith('val_')))
  for (const bad of [null, 'x', {}, [], [{key: 'nope', visible: true}]]) assert.ok(sameMarketColumns(normalizeMarketColumns(bad), defaultMarketColumns))
})

test('columns move, hide and show', () => {
  let list = moveMarketColumn(defaultMarketColumns, 8, 0)
  assert.deepEqual(list.slice(0, 2).map(c => c.key), ['ft1', 'market'])
  assert.equal(moveMarketColumn(list, 0, 99), list)
  list = moveMarketColumn(list, 0, 14)
  assert.equal(list[14].key, 'ft1')
  list = showMarketColumn(list, 'trust5', false)
  assert.ok(!visibleMarketColumns(list).includes('trust5'))
  assert.equal(visibleMarketColumns(list).length, 14)
  assert.ok(visibleMarketColumns(showMarketColumn(list, 'trust5', true)).includes('trust5'))
  assert.ok(!sameMarketColumns(list, defaultMarketColumns))
})

test('a dragged row lands after the rows whose middle the pointer has passed', () => {
  const rows = [0, 1, 2, 3].map(i => ({top: i * 40, bottom: i * 40 + 36}))
  // Row 0 dragged down past the middle of row 1 (y 58) takes its place.
  assert.equal(dropIndex(rows, 0, 50), 0)
  assert.equal(dropIndex(rows, 0, 60), 1)
  assert.equal(dropIndex(rows, 0, 200), 3)
  // Row 3 dragged up into the upper half of row 2 takes row 2's place.
  assert.equal(dropIndex(rows, 3, 95), 2)
  assert.equal(dropIndex(rows, 3, -10), 0)
})
