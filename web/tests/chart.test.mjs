import { test } from 'node:test'
import assert from 'node:assert/strict'
import { movingAverage } from '../src/chart.ts'
test('moving average uses complete windows and keeps missing values unavailable', () => {
  assert.deepEqual(movingAverage([1, 2, 3, 4], 3), [null, null, 2, 3])
  assert.deepEqual(movingAverage([1, null, 3, 4, 5], 3), [null, null, null, null, 4])
  assert.deepEqual(movingAverage([0, 0, 3], 3), [null, null, 1])
})


import {
  changePercent, changeTone, formatChangePercent, formatLots, formatNetLots, formatInstitutionLots, formatPrice, formatSigned,
  quoteFields, plottableCandles, candleSelectionReducer, emptySelection, selectedCandleIndex,
  candleAtPoint, placeTooltip,
} from '../src/chart.ts'

test('price change uses the source comparison reference, including ex-dividend sessions', () => {
  assert.equal(changePercent(106, 6), 6)
  assert.equal(changePercent(97, -3), -3)
  assert.equal(changePercent(100, -5), -5 / 105 * 100)
  // A previous raw close of 100 is irrelevant when the source has a new reference of 95.
  assert.equal(formatChangePercent(95, 0), '0.00%')
  assert.equal(formatChangePercent(106, 6), '+6.00%')
  assert.equal(formatChangePercent(97, -3), '−3.00%')
  assert.equal(formatChangePercent(0, 0), '—')
  assert.equal(formatChangePercent(2, 3), '—')
  assert.equal(formatChangePercent(null, 0), '—')
  assert.equal(formatChangePercent(100, undefined), '—')
  assert.equal(formatChangePercent(Infinity, 1), '—')
})
test('quote formatting preserves zero, missing values and odd-lot volume', () => {
  assert.equal(formatLots(1234567), '1,234.567')
  assert.equal(formatLots(1000000), '1,000')
  assert.equal(formatLots(1), '0.001')
  assert.equal(formatLots(0), '0')
  for (const missing of [null, undefined, '', ' ', NaN, Infinity, -1]) assert.equal(formatLots(missing), '—')
  assert.equal(formatPrice(0), '0.00')
  assert.equal(formatPrice(null), '—')
  assert.equal(formatPrice('120.5'), '120.50')
  assert.equal(formatSigned(-0.00001), '0.00')
  assert.equal(formatSigned(-2), '−2.00')
  assert.equal(formatSigned(2), '+2.00')
  assert.equal(changeTone(null), 'muted')
  assert.equal(changeTone(0), 'muted')
  assert.equal(changeTone(1), 'up')
  assert.equal(changeTone(-1), 'down')
})
test('institutional and broker net lots retain signed selling, buying, zero and missing data', () => {
  assert.equal(formatNetLots(-1980000), '−1,980')
  assert.equal(formatNetLots(-486556), '−486.556')
  assert.equal(formatNetLots(486556), '+486.556')
  assert.equal(formatNetLots(-1), '−0.001')
  assert.equal(formatNetLots(0), '0')
  assert.equal(formatNetLots(-0), '0')
  for (const missing of [null, undefined, '', NaN, Infinity]) assert.equal(formatNetLots(missing), '—')
  assert.equal(formatLots(-1), '—', 'negative turnover volume remains invalid')
})
test('emerging quotes do not treat previous average as an opening price', () => {
  const fields = quoteFields({ date: '2026-10-27', open: 200, previous_average: 200, high: 110, low: 90, close: 100, volume: 1, change: null, market: 'emerging' })
  assert.equal(fields.find(f => f.key === 'open').value, '—')
  assert.equal(fields.find(f => f.key === 'previous_average').value, '200.00')
  assert.equal(fields.find(f => f.key === 'volume').value, '0.001')
  assert.equal(fields.find(f => f.key === 'change_percent').value, '—')
})
test('selection is tied to trading dates and survives a prepended history or corrected quote', () => {
  const rows = [{ date: '2026-10-23' }, { date: '2026-10-26' }, { date: '2026-10-27' }]
  let state = emptySelection
  assert.equal(selectedCandleIndex(rows, state), 2)
  state = candleSelectionReducer(state, { type: 'hover', date: rows[0].date })
  assert.equal(selectedCandleIndex(rows, state), 0)
  state = candleSelectionReducer(state, { type: 'leave' })
  assert.equal(selectedCandleIndex(rows, state), 2)
  state = candleSelectionReducer(state, { type: 'pin', date: rows[1].date })
  state = candleSelectionReducer(state, { type: 'hover', date: rows[0].date })
  state = candleSelectionReducer(state, { type: 'leave' })
  assert.equal(selectedCandleIndex(rows, state), 1)
  const refreshed = [{ date: '2026-10-22' }, ...rows]
  assert.equal(selectedCandleIndex(refreshed, state), 2)
  assert.equal(state.pinnedDate, '2026-10-26')
  state = candleSelectionReducer(state, { type: 'pin', date: rows[1].date })
  assert.deepEqual(state, emptySelection)
  state = candleSelectionReducer(state, { type: 'pin', date: rows[0].date })
  state = candleSelectionReducer(state, { type: 'clear' })
  assert.deepEqual(state, emptySelection)
})
test('removed dates or shortened windows never resolve an invalid candle index', () => {
  const rows = [{ date: '2026-10-27' }]
  let state = { hoverDate: null, pinnedDate: '2026-10-01' }
  assert.equal(selectedCandleIndex(rows, state), 0)
  state = candleSelectionReducer(state, { type: 'sync', dates: rows.map(r => r.date) })
  assert.deepEqual(state, emptySelection)
  assert.equal(selectedCandleIndex([], state), -1)
  state = candleSelectionReducer({ hoverDate: '2026-10-01', pinnedDate: null }, { type: 'sync', dates: [] })
  assert.deepEqual(state, emptySelection)
})
test('hit testing excludes axis gutters and bounds the last candle', () => {
  const bounds = { width: 900, height: 300, left: 12, right: 64, top: 20, bottom: 28 }
  assert.equal(candleAtPoint(12, 20, bounds, 10), 0)
  assert.equal(candleAtPoint(835, 200, bounds, 10), 9)
  assert.equal(candleAtPoint(836, 272, bounds, 10), 9)
  for (const [x, y] of [[0, 150], [850, 150], [400, 0], [400, 290], [NaN, 20]]) assert.equal(candleAtPoint(x, y, bounds, 10), null)
  assert.equal(candleAtPoint(20, 20, bounds, 0), null)
})
test('tooltip stays inside desktop and narrow canvases near all plot edges', () => {
  for (const canvas of [{ width: 990, height: 300 }, { width: 300, height: 300 }]) {
    const size = { width: 244, height: 260 }
    for (const x of [0, 12, canvas.width / 2, canvas.width]) for (const y of [0, 20, 150, 300]) {
      const p = placeTooltip({ x, y }, canvas, size)
      assert.ok(p.x >= 8 && p.x + size.width <= canvas.width - 8)
      assert.ok(p.y >= 8 && p.y + size.height <= canvas.height - 8)
    }
  }
  const left = placeTooltip({ x: 100, y: 20 }, { width: 990, height: 300 }, { width: 244, height: 220 })
  assert.ok(left.x > 100, 'left-side hover opens to the right')
  const right = placeTooltip({ x: 900, y: 20 }, { width: 990, height: 300 }, { width: 244, height: 220 })
  assert.ok(right.x + 244 < 900, 'right-side hover opens to the left')
})
test('unusable candle prices are skipped without losing missing volume or change', () => {
  const rows = plottableCandles([
    { date: 'a', open: 2, high: 3, low: 1, close: 2, volume: null, change: null },
    { date: 'zero', open: 0, high: 0, low: 0, close: 0, volume: 0, change: 0 },
    { date: 'b', open: 1, high: null, low: 1, close: 1, volume: 0, change: 0 },
    { date: 'c', open: 1, high: 2, low: 3, close: 2, volume: 0, change: 0 },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].volume, null)
  assert.equal(rows[0].change, null)
})


test('institution net shares round only after aggregation, symmetrically',()=>{
  for(const [shares,display] of [[400+400,'+1'],[1499,'+1'],[1500,'+2'],[-1500,'−2'],[-1499,'−1'],[-499,'0'],[499,'0'],[0,'0'],[null,'—']]){
    assert.equal(formatInstitutionLots(shares),display)
  }
})
