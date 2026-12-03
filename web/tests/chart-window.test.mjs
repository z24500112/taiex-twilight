import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  candleWindow, latestViewport, resolveViewport, viewportAtStart, panViewport,
  resizeViewport, firstMonthIndex, monthViewport, revealDate, scrollbarStart, scrollbarOffset, scrollbarGeometryReady,
} from '../src/chart-window.ts'
import { candleAverages, MOVING_AVERAGES, movingAverage, quoteFields, candleSelectionReducer, emptySelection } from '../src/chart.ts'

function rows(count, start = '2021-01-01', spacing = 1) {
  const initial = Date.parse(start + 'T00:00:00Z')
  return Array.from({ length: count }, (_, i) => ({
    date: new Date(initial + i * spacing * 86400000).toISOString().slice(0, 10),
    open: i + 1, high: i + 2, low: i, close: i + 1,
    volume: (i + 1) * 1000 + 123, change: 1, market: 'twse',
  }))
}
test('initial six-month viewport ends at latest, and half-page panning reaches both history edges', () => {
  const source = rows(1400)
  let state = latestViewport(source, 126)
  assert.deepEqual(resolveViewport(source, state), { start: 1274, end: 1400, count: 126, maxStart: 1274 })
  state = panViewport(source, state, -1)
  assert.equal(resolveViewport(source, state).start, 1211)
  assert.equal(state.followLatest, false)
  for (let i = 0; i < 30; i++) state = panViewport(source, state, -1)
  assert.equal(resolveViewport(source, state).start, 0)
  for (let i = 0; i < 30; i++) state = panViewport(source, state, 1)
  assert.equal(resolveViewport(source, state).end, 1400)
  assert.equal(state.followLatest, true)
})
test('year-month jump centers and selects the first available date, without inventing missing months', () => {
  const source = rows(1200).filter(row => !row.date.startsWith('2022-02'))
  const initial = latestViewport(source, 126)
  const jumped = monthViewport(source, initial, '2022-09')
  assert.ok(jumped)
  assert.equal(jumped.date, '2022-09-01')
  assert.equal(jumped.viewport.followLatest, false)
  const view = resolveViewport(source, jumped.viewport, jumped.date)
  const target = source.findIndex(row => row.date === jumped.date)
  assert.equal(target - view.start, 63)
  assert.equal(monthViewport(source, initial, '2022-02'), null)
  assert.equal(monthViewport(source, initial, '2025-01'), null)
  assert.equal(monthViewport(source, initial, '2022-13'), null)
  assert.equal(firstMonthIndex(source, '2022-1'), -1)
  assert.equal(resolveViewport(source, initial).end, source.length)
  const earliest = monthViewport(source, initial, '2021-01')
  assert.equal(resolveViewport(source, earliest.viewport, earliest.date).start, 0)
  const last = monthViewport(source, initial, source.at(-1).date.slice(0, 7))
  const lastView = resolveViewport(source, last.viewport, last.date)
  assert.ok(source.findIndex(row => row.date === last.date) < lastView.end)
})
test('span changes retain the visible right edge when enough history exists', () => {
  const source = rows(1400)
  let state = viewportAtStart(source, 126, 500, false)
  const end = resolveViewport(source, state).end
  for (const count of [21, 63, 126, 252]) {
    state = resizeViewport(source, state, count)
    assert.equal(resolveViewport(source, state).end, end)
    assert.equal(state.count, count)
  }
  const overview = resizeViewport(source, state, 1260)
  assert.equal(resolveViewport(source, overview).start, 0)
})
test('prepending old history and appending new quotes preserve a historical date anchor', () => {
  const source = rows(800)
  const state = viewportAtStart(source, 126, 200, false)
  const before = resolveViewport(source, state)
  const expanded = [...rows(30, '2020-12-01'), ...rows(900)]
  const after = resolveViewport(expanded, state)
  assert.equal(expanded[after.start].date, source[before.start].date)
  assert.equal(expanded[after.end - 1].date, source[before.end - 1].date)
  assert.equal(after.start, before.start + 30)
  const following = latestViewport(source, 126)
  assert.equal(resolveViewport(expanded, following).end, expanded.length)
  const frozen = viewportAtStart(source, 126, 800, false)
  assert.equal(expanded[resolveViewport(expanded, frozen, source.at(-1).date).end - 1].date, source.at(-1).date)
})
test('a removed anchor clamps safely, and data inserted within a window keeps a fixed date visible', () => {
  const source = rows(200, '2021-01-01', 2)
  const state = viewportAtStart(source, 20, 30, false)
  const fixed = source[45].date
  const extra = source.slice(30, 40).map(row => ({ ...row, date: new Date(Date.parse(row.date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10) }))
  const expanded = [...source, ...extra].sort((a, b) => a.date.localeCompare(b.date))
  const view = resolveViewport(expanded, state, fixed)
  const index = expanded.findIndex(row => row.date === fixed)
  assert.ok(index >= view.start && index < view.end)
  const missing = source.filter(row => row.date !== state.anchorDate)
  const reconciled = resolveViewport(missing, state)
  assert.equal(missing[reconciled.start].date, source[31].date)
})
test('keyboard selection crosses viewport boundaries and selects the correct global candle', () => {
  const source = rows(500)
  const state = viewportAtStart(source, 21, 200, false)
  const previous = revealDate(source, state, source[199].date)
  assert.equal(resolveViewport(source, previous, source[199].date).start, 199)
  const next = revealDate(source, state, source[221].date)
  const view = resolveViewport(source, next, source[221].date)
  assert.equal(view.end, 222)
  const fields = quoteFields(source[view.end - 1])
  assert.equal(fields.find(field => field.key === 'close').value, '222.00')
  assert.equal(fields.find(field => field.key === 'volume').value, '222.123')
  const focus = candleSelectionReducer(emptySelection, { type: 'focus', date: source[221].date })
  assert.deepEqual(candleSelectionReducer(focus, { type: 'focus', date: source[221].date }), focus)
})
test('empty and short histories have safe windows and disabled scrolling', () => {
  assert.deepEqual(resolveViewport([], latestViewport([], 126)), { start: 0, end: 0, count: 0, maxStart: 0 })
  for (const n of [1, 5, 20]) {
    const source = rows(n)
    const state = latestViewport(source, 126)
    const view = resolveViewport(source, state)
    assert.deepEqual(view, { start: 0, end: n, count: n, maxStart: 0 })
    assert.equal(resolveViewport(source, panViewport(source, state, -1)).start, 0)
  }
  assert.equal(candleWindow(10, 0, 500).count, 1)
  assert.equal(candleWindow(10, NaN, -10).start, 0)
})
test('native scrollbar coordinates map to global window positions without overflow', () => {
  for (const total of [0, 1, 100, 1400]) for (const span of [21, 126, 1260]) {
    const view = candleWindow(total, span, 0)
    for (const start of [0, Math.floor(view.maxStart / 2), view.maxStart]) {
      const pixels = scrollbarOffset(start, view.maxStart, 9234)
      assert.equal(scrollbarStart(pixels, 9234, view.maxStart), start)
    }
    assert.equal(scrollbarStart(-100, 9234, view.maxStart), 0)
    assert.equal(scrollbarStart(999999, 9234, view.maxStart), view.maxStart)
  }
  assert.equal(scrollbarStart(NaN, 0, 0), 0)
})
test('all six moving averages use complete warmup and source history outside the visible window', () => {
  const source = rows(500)
  assert.deepEqual(MOVING_AVERAGES.map(ma => ma.period), [5, 10, 20, 60, 120, 240])
  for (const { period } of MOVING_AVERAGES) {
    const averages = candleAverages(source, period)
    assert.equal(averages.get(source[period - 2].date), null)
    assert.equal(averages.get(source[period - 1].date), (period + 1) / 2)
    assert.equal(averages.get(source[259].date), 260 - (period - 1) / 2)
    const view = resolveViewport(source, viewportAtStart(source, 21, 259, false))
    assert.equal(averages.get(source[view.start].date), 260 - (period - 1) / 2)
    const withGap = source.map((row, i) => ({ ...row, close: i === 100 ? null : row.close }))
    const gap = candleAverages(withGap, period)
    assert.equal(gap.get(source[100 + period - 1].date), null)
    assert.equal(gap.get(source[100 + period].date), 101 + period - (period - 1) / 2)
  }
})
test('an unavailable candle high does not remove an otherwise valid close from the average', () => {
  const source = rows(300)
  source[230] = { ...source[230], high: null, close: 1000 }
  const average = candleAverages(source, 20).get(source[240].date)
  const expected = source.slice(221, 241).reduce((sum, row) => sum + row.close, 0) / 20
  assert.ok(Math.abs(average - expected) < 1e-10)
  assert.deepEqual(movingAverage([1, Infinity, 3, 4, 5], 3), [null, null, null, null, 4])
})

test('resize-generated scroll events are ignored until the scrollbar geometry is synchronized', () => {
  const source = rows(1400)
  const state = latestViewport(source, 126)
  const view = resolveViewport(source, state)
  assert.equal(scrollbarGeometryReady(900, 10000, 900, 1400, 126), true)
  // The viewport shrank but the spacer still has its old width; this is not a user pan.
  assert.equal(scrollbarGeometryReady(300, 10000, 900, 1400, 126), false)
  assert.equal(scrollbarGeometryReady(300, 10000, 300, 1400, 126), false)
  assert.equal(scrollbarGeometryReady(300, 3333, 300, 1400, 126), true)
  const target = scrollbarOffset(view.start, view.maxStart, 3333 - 300)
  assert.equal(scrollbarStart(target, 3333 - 300, view.maxStart), view.start)
  assert.equal(scrollbarGeometryReady(300, 3333, 300, 1500, 126), false)
  assert.equal(scrollbarGeometryReady(300, 3333, 300, 1400, 21), false)
})
