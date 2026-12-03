import { test } from 'node:test'
import assert from 'node:assert/strict'
import { visibleExtrema, layoutExtrema } from '../src/chart-extrema.ts'
import { extremaSeries } from '../src/echart-extrema.ts'
import { chartTimeline, intervals } from '../src/intraday.ts'
import { candleSelectionReducer, emptySelection } from '../src/chart.ts'
import { latestViewport, panViewport, resolveViewport, resizeViewport } from '../src/chart-window.ts'
import * as echarts from 'echarts/core'
import { CandlestickChart, CustomChart } from 'echarts/charts'
import { GridComponent, DataZoomComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'

const candle = (date, high, low, extra = {}) => ({ date, high, low, close: (high + low) / 2, ...extra })
test('visible extrema use wicks, exclude outside history and choose the latest equal price', () => {
  const rows = [candle('01', 999, 1), candle('02', 140, 67.3), candle('03', 120, 80), candle('04', 140, 67.3), candle('05', 888, 2)]
  assert.deepEqual(visibleExtrema(rows, 1, 4), [
    { kind: 'high', key: '04', index: 3, price: 140 }, { kind: 'low', key: '04', index: 3, price: 67.3 },
  ])
  assert.equal(visibleExtrema([candle('01', 100, 80, { ma20: 999, upper: 1000, lower: 1 })])[0].price, 100)
})
test('empty, invalid and no-trade rows are excluded without turning gaps into zero prices', () => {
  const invalid = [null, candle('01', 0, 0), candle('02', NaN, 2), candle('03', 4, null), candle('04', 10, 2, { close: null }),
    candle('05', Infinity, 10), candle('06', 10, 11), candle('07', 999, 1, { confirmed_no_trades: true })]
  assert.deepEqual(visibleExtrema(invalid), [])
  assert.deepEqual(visibleExtrema([]), [])
  assert.deepEqual(visibleExtrema([candle('01', 10, 2)], 1, 1), [])
  const values = visibleExtrema([...invalid, candle('08', '12.5', '8.25', { close: '10' })])
  assert.deepEqual(values.map(e => [e.key, e.price]), [['08', 12.5], ['08', 8.25]])
})
test('single and flat candles retain both markers; source corrections replace the extrema', () => {
  const rows = [candle('01', 20, 20, { source: 'sampled', missing: true, forming: true })]
  assert.deepEqual(visibleExtrema(rows).map(e => e.price), [20, 20])
  assert.deepEqual(visibleExtrema([candle('01', 22, 19, { source: 'official' })]).map(e => e.price), [22, 19])
})
test('panning, span changes and prepended history keep extrema tied to the visible dates, not the pinned cursor', () => {
  const rows = Array.from({ length: 10 }, (_, i) => candle(`2026-11-${String(i + 1).padStart(2, '0')}`, 20 + i, 10 + i))
  let viewport = latestViewport(rows, 4)
  const selected = candleSelectionReducer(emptySelection, { type: 'pin', date: rows[7].date })
  const inView = (data, state, pin = null) => { const view = resolveViewport(data, state, pin); return visibleExtrema(data, view.start, view.end) }
  assert.deepEqual(inView(rows, viewport, selected.pinnedDate).map(e => e.key), [rows[9].date, rows[6].date])
  viewport = panViewport(rows, viewport, -1)
  assert.deepEqual(inView(rows, viewport).map(e => e.key), [rows[7].date, rows[4].date])
  viewport = resizeViewport(rows, viewport, 2)
  const expected = inView(rows, viewport).map(e => [e.key, e.price])
  assert.deepEqual(expected, [[rows[7].date, 27], [rows[6].date, 16]])
  assert.deepEqual(inView([candle('2026-10-31', 999, 1), ...rows], viewport).map(e => [e.key, e.price]), expected)
})
test('all minute intervals retain explicit gap positions and never use a daily snapshot high', () => {
  for (const interval of intervals) {
    const time = minute => new Date(Date.UTC(2026, 10, 6, 1, minute)).toISOString()
    const bar = (minute, high, low) => ({ ...candle('2026-11-06', high, low), start: time(minute), end: time(minute + interval), session: 'regular', source: 'official', daily_high: 999 })
    const points = chartTimeline([bar(0, 150, 50), bar(interval, 140, 60), bar(interval * 3, 130, 70)])
    assert.equal(points[2].bar, null)
    const extrema = visibleExtrema(points.map(p => p.bar), 2, 4)
    assert.deepEqual(extrema.map(e => [e.index, e.key, e.price]), [[3, time(interval * 3), 130], [3, time(interval * 3), 70]])
  }
})
test('edge, same-price and small-range labels fit desktop and phone plots without overlapping', () => {
  for (const width of [200, 260, 691, 947, 1363]) {
    const plot = { x: 12, y: 20, width, height: 252 }
    for (const [hx, hy, lx, ly] of [[12, 20, 12, 20], [12 + width, 272, 12 + width, 272], [12, 20, 12 + width, 272], [100, 130, 100, 130], [100, 130, 101, 131]]) {
      const labels = layoutExtrema([
        { kind: 'high', key: '01', index: 0, price: 12345.6, x: hx, y: hy },
        { kind: 'low', key: '02', index: 1, price: 67.3, x: lx, y: ly },
      ], plot)
      for (const { box } of labels) {
        assert.ok(box.x >= plot.x && box.x + box.width <= plot.x + plot.width)
        assert.ok(box.y >= plot.y && box.y + box.height <= plot.y + plot.height)
      }
      const [a, b] = labels.map(l => l.box)
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y)
      assert.deepEqual(labels.map(l => l.leader[0]), [[hx, hy], [lx, ly]])
    }
  }
})

echarts.use([CandlestickChart, CustomChart, GridComponent, DataZoomComponent, SVGRenderer])
test('ECharts renders two silent wick labels inside the zoomed price plot and recomputes on resize', () => {
  const rows = [candle('01', 999, 1), candle('02', 140, 67.3), null, candle('04', 130, 75), candle('05', 888, 2)]
  const series = extremaSeries(visibleExtrema(rows, 1, 4))
  assert.equal(series.silent, true)
  assert.equal(series.tooltip.show, false)
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 900, height: 420 })
  try {
    chart.setOption({ animation: false, grid: { left: 12, right: 65, top: 25, height: 240 },
      xAxis: { type: 'category', data: ['01', '02', 'gap', '04', '05'] }, yAxis: { scale: true },
      dataZoom: [{ type: 'inside', startValue: 1, endValue: 3 }],
      series: [{ type: 'candlestick', data: rows.map(r => r ? [r.close, r.close, r.low, r.high] : [null, null, null, null]) }, series],
    })
    for (const width of [900, 390]) {
      chart.resize({ width, height: 420 })
      const svg = chart.renderToSVGString()
      assert.ok(svg.includes('高 140.00'), svg.match(/<text[^>]*>[^<]*<\/text>/g)?.join('\n'))
      assert.ok(svg.includes('低 67.30'))
      assert.ok(!svg.includes('高 999.00'))
    }
  } finally { chart.dispose() }
})
