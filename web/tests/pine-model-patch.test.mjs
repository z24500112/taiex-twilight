import {test} from 'node:test'
import assert from 'node:assert/strict'
import {handedOut, patched, unpacked} from '../src/pine-model-patch.ts'
import {rustEngine} from '../src/pine-rust-engine.ts'

const frozen = value => { if (value && typeof value === 'object') Object.values(value).forEach(frozen); return Object.freeze(value) }
const before = frozen({id: 'x', title: 't', series: [{id: 'a', paneId: 'unrouted', points: [{time: 1, value: 1}, {time: 2, value: 2}], style: {color: '#fff'}}, {id: 'b', points: []}],
  labels: [{text: 'x'}, {text: 'y'}, {text: 'z'}], tables: []})

test('a patch makes the next model of the one before, and shares what stays', () => {
  assert.equal(patched(before, null), before)
  const next = patched(before, {o: {title: {v: 'u'}, series: {i: [[0, {o: {points: {a: [1, 0, [{time: 2, value: 3}, {time: 3, value: null}]]}}}]]}, labels: {a: [1, 1, []]}}})
  assert.deepEqual(next, {...before, title: 'u', series: [{...before.series[0], points: [{time: 1, value: 1}, {time: 2, value: 3}, {time: 3, value: null}]}, before.series[1]],
    labels: [{text: 'x'}, {text: 'z'}]})
  assert.equal(next.series[1], before.series[1])
  assert.equal(next.series[0].points[0], before.series[0].points[0])
  assert.deepEqual(patched([1, 2, 3], {a: [0, 2, [0, 1]]}), [0, 1, 2, 3])
  assert.deepEqual(patched([1, 2], {a: [0, 0, []]}), [])
  assert.equal(patched({a: 1}, {v: null}), null)
})

test('the chart writes on what it is given, but for the points', () => {
  const given = handedOut(before)
  assert.deepEqual(given, before)
  given.id = 'y'; given.series[0].paneId = 'price'; given.series[0].style.color = '#000'; given.labels[0].paneId = 'price'
  assert.equal(given.series[0].points, before.series[0].points)
  assert.equal(before.series[0].paneId, 'unrouted')
})

test('the points of a long series come as columns', () => {
  const told = array => Buffer.from(array.buffer).toString('base64')
  const time = told(new Float64Array([5, 6, 7])), value = (...values) => told(new Float64Array(values))
  const model = {series: [{points: {$points: {time, value: value(1, NaN, -0), color: told(new Uint16Array([2, 0, 1])), colors: ['#fff', '#000']}}},
    {points: {$points: {time: 0, value: value(Infinity, 2, 3)}}}, {points: [{time: 1, value: null}]}], inputs: [null, 'x']}
  for (const native of [Uint8Array.fromBase64, undefined]) {
    Uint8Array.fromBase64 = native
    assert.deepEqual(unpacked(structuredClone(model)), {series: [{points: [{time: 5, value: 1, color: '#000'}, {time: 6, value: null}, {time: 7, value: -0, color: '#fff'}]},
      {points: [{time: 5, value: Infinity}, {time: 6, value: 2}, {time: 7, value: 3}]}, {points: [{time: 1, value: null}]}], inputs: [null, 'x']})
  }
  assert.deepEqual(patched([{time: 1, value: 1}], unpacked({a: [1, 0, {$points: {time, value: value(1, 2, 3)}}]})).map(p => p.time), [1, 5, 6, 7])
})

// The engine itself (PINE_HOST: a pine-host of this source): what the page puts together is
// the model it would have been told whole, on a live chart and on one that is replayed.
const host = process.env.PINE_HOST
for (const mode of ['live', 'static']) test('put together, every update is the whole model: ' + mode, {skip: !host && 'PINE_HOST'}, async () => {
  const minute = 60_000, start = Date.parse('2026-12-28T09:00:00+08:00')
  const bar = (i, close = 100 + i * 7 % 13, forming = false) => ({time: start + i * minute, closeTime: start + (i + 1) * minute, open: 100 + i % 5, high: 120, low: 90, close, volume: 10 + i, ...forming && {forming}})
  const source = `//@version=6
strategy("all of it", overlay=true, max_labels_count=20, calc_on_every_tick=true)
a = ta.sma(close, 5)
plot(a, "a", color.from_gradient(close, 100, 113, color.red, color.lime))
b = plot(ta.ema(close, 9), "b", offset=2, show_last=80), c = plot(bar_index % 9 == 0 ? na : low, "c", color.new(color.blue, 50))
fill(b, c, color=close > open ? color.new(color.green, 80) : na)
plotshape(close > a, "up", shape.triangleup, location.belowbar, color.green)
plotcandle(open, high, low, close, "k", color=close > open ? color.red : color.green)
bgcolor(close > 110 ? color.new(color.yellow, 90) : na)
barcolor(close > 111 ? color.purple : na)
hline(105, "h")
if bar_index % 4 == 0
    label.new(bar_index, high, str.tostring(close))
if bar_index % 5 == 0
    line.new(bar_index - 3, low, bar_index, close)
if bar_index % 6 == 0
    strategy.entry("L", strategy.long)
if bar_index % 6 == 4
    strategy.close("L")
var t = table.new(position.top_right, 1, 1)
table.cell(t, 0, 0, str.tostring(close))`
  const all = Array.from({length: 100}, (_, i) => bar(i)), live = mode === 'live'
  const updates = live ? [[bar(99, 108, true)], [bar(99, 101, true)], [bar(99, 104), bar(100, 112, true)], [bar(100, 112, true)], [bar(100, 90), bar(101), bar(102, 111, true)]]
    : [[all[99], bar(100)], [bar(100), bar(101), bar(102)], [bar(102)]]
  const run = async args => {
    const engine = rustEngine(host, ['--whole-context', '--goes-on', ...args]), models = [], sizes = []
    let known, heard
    engine.on('message', m => {
      if (m.kind === 'read') engine.postMessage({kind: 'data', id: m.id, value: []})
      if (m.kind === 'error') heard(Error(m.message))
      if (m.kind === 'model') {
        sizes.push(JSON.stringify(m).length)
        known = 'patch' in m ? patched(known, unpacked(m.patch)) : unpacked(m.value)
        models.push(handedOut(known))
      }
      if (m.kind === 'done') heard()
    })
    const say = m => new Promise((resolve, reject) => { heard = error => error ? reject(error) : resolve(); engine.postMessage(m) })
    try {
      await say({kind: 'execute', source, instanceId: 'x', request: {mode, ...!live && {replay: true}, bars: live ? [...all.slice(0, 99), bar(99, 100, true)] : all, historyState: 'complete',
        market: {symbol: 'TWSE:2330', timeframe: '1', symbolInfo: {ticker: '2330', tickerid: 'TWSE:2330', prefix: 'TWSE', type: 'stock', currency: 'TWD', mintick: 1, pricescale: 1, minmove: 1, pointvalue: 1, timezone: 'Asia/Taipei', session: '0900-1330'}}}})
      for (const bars of updates) await say({kind: 'bars', bars})
    } finally { engine.terminate() }
    return {models, sizes}
  }
  const [whole, parts] = await Promise.all([run([]), run(['--patches'])])
  assert.equal(whole.models.length, updates.length + 1)
  assert.deepEqual(parts.models, whole.models)
  assert.ok(whole.models[0].series.length > 4 && whole.models.at(-1).labels.length && whole.models.at(-1).trades.length)
  assert.ok(parts.sizes[0] < whole.sizes[0] && parts.sizes[1] < whole.sizes[1] / 4, parts.sizes + ' / ' + whole.sizes)
})
