import test from 'node:test'
import assert from 'node:assert/strict'
import {attachMarginRatio, highLabel, layoutHighLabels, marginTrend, ratioText, signedPoints} from '../src/margin-ratio.ts'

// 3324's 1,750 high on 2026-09-24: 6,969 lots of margin and 205 of short
// against 93,076,837 issued shares.
const high = {date: '2026-09-24', price: 1750, margin_ratio: 6969000 / 93076837 * 100, short_ratio: 205000 / 93076837 * 100, confirmed_on: '2026-10-01', counted: true}

test('a swing high is labelled with its margin and short ratios', () => {
  assert.equal(highLabel(high), '資 7.49%｜券 0.22%')
  assert.equal(ratioText(null), '—')
  assert.equal(ratioText(12), '12.00%')
})

test('the ratio\'s move over 20 trading days: a fall is relatively safe', () => {
  const down = marginTrend({margin_ratio: 4.963, baseline_ratio: 6.387})
  assert.deepEqual(down, {points: -1.43, label: '下降，相對安全', tone: 'down'})
  assert.equal(signedPoints(down.points), '-1.43')
  const up = marginTrend({margin_ratio: 6.51, baseline_ratio: 6.12})
  assert.deepEqual(up, {points: 0.39, label: '上升，需留意', tone: 'up'})
  assert.equal(signedPoints(up.points), '+0.39')
  // A move the shown ratios do not show is flat.
  assert.deepEqual(marginTrend({margin_ratio: 6.121, baseline_ratio: 6.119}), {points: 0, label: '持平', tone: ''})
  assert.equal(signedPoints(0), '0.00')
  assert.equal(marginTrend({margin_ratio: 6, baseline_ratio: null}), null)
  assert.equal(marginTrend(undefined), null)
  assert.equal(signedPoints(null), '—')
})

test('the panel reads each day\'s ratios and average high', () => {
  const points = new Map([['2026-09-24', {close: 1}], ['2026-09-25', {close: 2}]])
  const out = attachMarginRatio(points, [{date: '2026-09-24', margin_ratio: 7.49, short_ratio: 0.22, average_high: 7.8, level: 'danger'}])
  assert.deepEqual(out.get('2026-09-24'), {close: 1, marginRatio: 7.49, shortRatio: 0.22, marginAverageHigh: 7.8, marginLevel: 'danger'})
  assert.deepEqual(out.get('2026-09-25'), {close: 2})
  assert.equal(attachMarginRatio(points, []), points)
  assert.equal(attachMarginRatio(points, [{date: '2026-09-24'}]).get('2026-09-24').marginRatio, null)
})

test('high labels: counted highs only, a second line when crowded, none when both are taken', () => {
  const plot = {left: 10, right: 900, top: 20}
  const x = {a: 100, b: 130, c: 160, d: 400}
  const highs = ['a', 'b', 'c', 'd'].map(date => ({...high, date}))
  highs.push({...high, date: 'e', counted: false})
  const labels = layoutHighLabels(highs, d => x[d] ?? null, () => 200, plot)
  assert.deepEqual(labels.map(l => [l.key, l.y]), [['a', 192], ['b', 178], ['d', 192]])
  assert.equal(labels[0].text, '資 7.49%｜券 0.22%')
  // Kept inside the plot.
  const edge = layoutHighLabels([{...high, date: 'z'}], () => 895, () => 5, plot)[0]
  assert.ok(edge.x + edge.width <= 900 && edge.y >= 30)
  assert.deepEqual(layoutHighLabels(highs, () => null, () => 200, plot), [])
  // A label moves up past the visible high's mark, or is left out.
  const mark = {x: 380, y: 183, width: 80, height: 20}
  assert.deepEqual(layoutHighLabels([highs[3]], d => x[d], () => 200, plot, [mark]).map(l => l.y), [178])
  // Covered on both lines: beside the mark, right or else left of it.
  const tall = {x: 380, y: 160, width: 80, height: 40}
  assert.deepEqual(layoutHighLabels([highs[3]], d => x[d], () => 200, plot, [tall]).map(l => [l.x, l.y]), [[466, 184]])
  const right = layoutHighLabels([highs[3]], d => x[d], () => 200, {...plot, right: 500}, [tall])
  assert.deepEqual(right.map(l => [Math.round(l.x), l.y]), [[281, 184]])
  assert.deepEqual(layoutHighLabels([highs[3]], d => x[d], () => 200, {...plot, left: 300, right: 500}, [tall]), [])
})
