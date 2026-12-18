import test from 'node:test'
import assert from 'node:assert/strict'
import {bandwidthLevel, bandwidthOverLower, bandwidthText} from '../src/bandwidth.ts'
import {daytradeColumnKeys, daytradeColumnLabels, defaultDaytradeColumns, normalizeDaytradeColumns} from '../src/daytrade-columns.ts'
import {visibleMarketColumns} from '../src/market-columns.ts'

test('布林帶寬（下軌） is the bands\' width over the lower band, in percent', () => {
  assert.equal(bandwidthOverLower(110, 100), 10)
  assert.equal(bandwidthOverLower(105, 100), 5)
  // A lower band at or below zero leaves it unknown.
  assert.equal(bandwidthOverLower(10, 0), null)
  assert.equal(bandwidthOverLower(10, -1), null)
  assert.equal(bandwidthOverLower(null, 100), null)
})

test('the color scale: ≤5 綠底白字, 5.01～9.99 綠字, 10～19.99 紅字, ≥20 紅底白字 可做逆勢', () => {
  const name = v => bandwidthLevel(v)?.className.split(' ')[1]
  for (const [value, want] of [[0, 'bandwidth-tight'], [5, 'bandwidth-tight'], [5.004, 'bandwidth-tight'], [5.01, 'bandwidth-narrow'], [9.99, 'bandwidth-narrow'],
    [9.996, 'bandwidth-wide'], [10, 'bandwidth-wide'], [19.99, 'bandwidth-wide'], [20, 'bandwidth-extreme'], [57.3, 'bandwidth-extreme']]) {
    assert.equal(name(value), want, String(value))
  }
  assert.equal(bandwidthLevel(20).note, '可做逆勢')
  assert.equal(bandwidthLevel(19.99).note, '')
  assert.equal(bandwidthLevel(null), null)
  // The value is judged as it reads.
  assert.equal(bandwidthText(5.004), '5.00')
  assert.equal(bandwidthText(9.996), '10.00')
  assert.equal(bandwidthText(null), '—')
})

test('the 當沖 columns: both 布林帶寬, the international one off until turned on', () => {
  assert.deepEqual(visibleMarketColumns(defaultDaytradeColumns).map(k => daytradeColumnLabels[k]), [
    '收盤價', '成交張數', '近 3 日平均週轉率', '當日週轉率', '月線斜率', 'MACD 訊號線', 'OSC', '布林位階', '布林帶寬（下軌）', '下一個交易日'])
  assert.ok(daytradeColumnKeys.includes('bandwidth'))
  // A saved arrangement keeps its order and gets the columns added since as their default says.
  const list = normalizeDaytradeColumns([{key: 'osc', visible: true}, {key: 'gone', visible: true}, {key: 'close', visible: false}])
  assert.deepEqual(list.slice(0, 2), [{key: 'osc', visible: true}, {key: 'close', visible: false}])
  assert.equal(list.length, daytradeColumnKeys.length)
  assert.deepEqual(list.find(c => c.key === 'bandwidth'), {key: 'bandwidth', visible: false})
  assert.deepEqual(normalizeDaytradeColumns('x'), defaultDaytradeColumns)
})
