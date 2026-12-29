import {after, beforeEach, test} from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

// The page's side of a script's calculation (src/pine-engine.ts) without a
// browser: the worker behind each frame is played by hand.
const later = globalThis.setTimeout
/** Nothing has been said for a while: a busy computer takes its time. */
let said = 0
async function settled() {
  for (let before = -1; before !== said;) {
    before = said
    await new Promise(resolve => later(resolve, 50))
  }
}
const workers = [], ports = []
const stand = (name, value) => Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
WebAssembly.Suspending = class {}
WebAssembly.promising = () => {}
stand('localStorage', {getItem: () => null})
stand('fetch', async path => new Response(path.includes('rust') ? 'rust' : path.endsWith('.wasm') ? 'wasm' : 'js',
  {headers: {'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript'}}))
stand('document', {
  querySelector: () => null,
  createElement: () => {
    said++
    const frame = {setAttribute() {}, remove() {}, contentWindow: {async postMessage(blob, _, [port]) {
      const worker = {engine: await blob.text(), got: [], say: (...all) => all.forEach(m => {said++; port.postMessage(m)})}
      said++
      workers.push(worker)
      ports.push(port)
      port.onmessage = ({data}) => {
        said++
        worker.got.push(data)
        if (data.kind === 'prepare') port.postMessage({kind: 'reply', id: data.id, value: {inputs: [], props: [], meta: {}}})
        if (data.kind === 'dispose') port.close()
      }
      port.postMessage({kind: 'connected'})
    }}}
    return frame
  },
  body: {appendChild: frame => later(() => frame.onload(), 0)},
})
const bundled = await build({entryPoints: [process.env.PINE_PAGE_ENGINE ?? fileURLToPath(new URL('../src/pine-engine.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', external: ['openpinescript'], logLevel: 'error'})
const {createPineEngine} = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'))

const bar = (time, close = time, forming = false) => ({time, closeTime: time + 1, open: 1, high: 99, low: 0, close, volume: 1, ...forming && {forming}})
const bars = (...times) => times.map(t => bar(t))
const model = tag => ({kind: 'model', value: {tag, series: [], inputs: [], props: [], priceLines: [], labels: [], lines: [], boxes: [], fills: [], tables: []}}), done = {kind: 'done', goesOn: true}, ends = {kind: 'done', goesOn: false}
const refused = {kind: 'error', message: 'not supported yet: x'}
/** What a worker was told to calculate: `run` or `on` (goes on), with the closes. */
const told = worker => worker.got.filter(m => m.kind !== 'module' && m.kind !== 'prepare').map(m =>
  m.kind === 'execute' ? 'run ' + m.request.bars.map(b => b.close) + (m.request.replay ? ' replay' : '') + (m.request.inputs?.len ? ' len ' + m.request.inputs.len : '')
    : m.kind === 'bars' ? (m.tail ? 'on ' : 'bars ') + m.bars.map(b => b.close) + (m.reason ? ' ' + m.reason : '') : m.kind)

let engine, prepared
async function open() {
  workers.length = 0
  engine = createPineEngine(async () => null)
  await settled()
  prepared = await engine.prepare('//@version=6\nindicator("t")', 'a')
  await settled()
}
beforeEach(async () => {
  engine?.terminate()
  await open()
})
after(() => {engine.terminate(); for (const port of ports) port.close()})
/** A script on a chart. */
function apply(mode, now, more = {}) {
  const chart = {now, shown: [], change(next, reason) {chart.now = next; chart.session.notifyBars(reason); return settled()}}
  const note = kind => value => chart.shown.push(kind + (value.tag ?? value.message))
  chart.session = engine.execute({prepared, market: {symbol: '2330', timeframe: '1D', symbolInfo: {}}, bars: now, getBars: () => chart.now, inputs: {}, props: {},
    mode, historyState: 'complete', ...more}, {onModel: note(''), onError: note('error '), onAlert: note('alert '), onDone() {}})
  return chart
}

test('a worker with a calculation under way takes no other chart', async () => {
  const one = apply('live', [bar(1), bar(2, 2, true)])
  await settled()
  const [worker] = workers
  worker.say(model('one'), done)
  await settled()
  await one.change([bar(1), bar(2, 3)])
  await one.change([bar(1), bar(2, 3), bar(3, 4, true)])
  worker.say(model('one again'), done)
  await settled()
  one.session.stop()
  const two = apply('live', [bar(1, 50), bar(2, 51, true)])
  await settled()
  assert.equal(workers.length, 2)
  worker.say(model('one at last'), done)
  workers[1].say(model('two'), done)
  await settled()
  assert.deepEqual(two.shown, ['two'])
  // One that is done with its own does.
  two.session.stop()
  apply('static', bars(1, 2))
  await settled()
  assert.equal(workers.length, 2)
  assert.deepEqual(told(workers[1]), ['run 50,51', 'run 1,2'])
})

test('a live chart: one update at a time, the last one of each bar', async () => {
  const chart = apply('live', [bar(1), bar(2, 2, true)])
  await settled()
  const [worker] = workers
  // While the history is under way as well.
  await chart.change([bar(1), bar(2, 2.1, true)])
  await chart.change([bar(1), bar(2, 2.2, true)])
  assert.deepEqual(told(worker), ['run 1,2'])
  worker.say(model('history'), done)
  await settled()
  assert.deepEqual(told(worker).slice(1), ['on 2.2'])
  // The bar ends and others open: none of them is left out, nor how it ended.
  await chart.change([bar(1), bar(2, 2.3, true)])
  await chart.change([bar(1), bar(2, 2.4, true)])
  await chart.change([bar(1), bar(2, 2.5), bar(3, 3, true)])
  await chart.change([bar(1), bar(2, 2.5), bar(3, 3.1, true)])
  await chart.change([bar(1), bar(2, 2.5), bar(3, 3.2), bar(4, 4, true)])
  assert.equal(told(worker).length, 2)
  worker.say(model('a'), {kind: 'alert', value: {message: 'a'}}, done)
  await settled()
  assert.deepEqual(told(worker).slice(2), ['on 2.4'])
  worker.say(model('b'), done)
  await settled()
  assert.deepEqual(told(worker).slice(3), ['on 2.5,3.1'])
  worker.say(model('c'), done)
  await settled()
  assert.deepEqual(told(worker).slice(4), ['on 3.2,4'])
  worker.say(model('d'), done)
  await settled()
  assert.deepEqual(chart.shown, ['history', 'a', 'alert a', 'b', 'c', 'd'])
  assert.equal(told(worker).length, 5)
})

test('a live chart: a strategy meets every price, those that wait too', async () => {
  const chart = apply('live', [bar(1), bar(2, 2, true)]), every = {...done, everyUpdate: true}
  await settled()
  const [worker] = workers
  await chart.change([bar(1), bar(2, 9, true)])
  await chart.change([bar(1), bar(2, 2.2, true)], 'secondary')
  await chart.change([bar(1), bar(2, 2.3), bar(3, 3, true)])
  worker.say(model('history'), every)
  await settled()
  worker.say(model('a'), every)
  await settled()
  worker.say(model('b'), every)
  await settled()
  assert.deepEqual(told(worker), ['run 1,2', 'on 9', 'on 2.2 secondary', 'on 2.3,3'])
  worker.say(model('c'), every)
  await settled()
  assert.deepEqual(chart.shown, ['history', 'a', 'b', 'c'])
  assert.equal(workers.length, 1)
})

test('a live chart: other settings take the place of the updates that wait', async () => {
  const chart = apply('live', [bar(1), bar(2, 2, true)])
  await settled()
  const [worker] = workers
  worker.say(model('history'), done)
  await settled()
  await chart.change([bar(1), bar(2, 2.1, true)])
  await chart.change([bar(1), bar(2, 2.2, true)])
  chart.session.update({len: 5}, {})
  await chart.change([bar(1), bar(2, 2.3, true)])
  assert.deepEqual(told(worker), ['run 1,2', 'on 2.1'])
  // Its alert was raised, what it drew is of the settings before.
  worker.say(model('old'), {kind: 'alert', value: {message: 'old'}}, done)
  await settled()
  assert.deepEqual(told(worker).slice(2), ['run 1,2.2 len 5'])
  worker.say(model('new'), done)
  await settled()
  assert.deepEqual(told(worker).slice(3), ['on 2.3'])
  worker.say(model('newer'), done)
  await settled()
  assert.deepEqual(chart.shown, ['history', 'alert old', 'new', 'newer'])
})

test('a live chart: the JavaScript engine is given every update', async () => {
  const chart = apply('live', [bar(1), bar(2, 2, true)])
  await settled()
  const [worker] = workers
  await chart.change([bar(1), bar(2, 2.1, true)])
  worker.say(model('history'), ends)
  await settled()
  await chart.change([bar(1), bar(2, 2.2, true)])
  await settled()
  const js = workers[1]
  assert.equal(js.engine, 'js')
  js.say(model('history'))
  await settled()
  await chart.change([bar(1), bar(2, 2.2), bar(3, 3, true)])
  assert.deepEqual(told(js), ['run 1,2', 'bars 1,2.1', 'bars 1,2.2', 'bars 1,2.2,3'])
  js.say(model('a'), model('b'), model('c'))
  await settled()
  assert.deepEqual(chart.shown, ['history', 'c'])
})

test('bar replay that begins while the script calculates shows nothing of the bars it hides', async () => {
  const chart = apply('static', bars(1, 2, 3))
  await settled()
  const [worker] = workers
  await chart.change(bars(1), 'stockReplay')
  await chart.change(bars(1, 2))
  assert.deepEqual(told(worker), ['run 1,2,3'])
  worker.say(model('all'), ends)
  await settled()
  assert.deepEqual(told(worker).slice(1), ['run 1,2 replay'])
  worker.say(model('two'), done)
  await chart.change(bars(1, 2, 3))
  assert.deepEqual(told(worker).slice(2), ['on 2,3'])
  // It ends at once: the chart is as it was.
  await chart.change(bars(1, 2, 3, 4), 'stockReset')
  worker.say(model('three'), done)
  await settled()
  assert.deepEqual(told(worker).slice(3), ['run 1,2,3,4'])
  worker.say(model('four'), ends)
  await settled()
  assert.deepEqual(chart.shown, ['two', 'four'])
})

test('a setting that changes with bars on their way', async () => {
  const chart = apply('static', bars(1, 2, 3))
  await settled()
  const [worker] = workers
  await chart.change(bars(1), 'stockReplay')
  chart.session.update({len: 5}, {})
  worker.say(model('all'), ends)
  await settled()
  assert.deepEqual(told(worker).slice(1), ['run 1 replay len 5'])
  await chart.change(bars(1, 2))
  chart.session.update({len: 6}, {})
  worker.say(model('five'), done)
  await settled()
  assert.deepEqual(told(worker).slice(2), ['run 1,2 replay len 6'])
  worker.say(model('six'), done)
  await settled()
  assert.deepEqual(chart.shown, ['six'])
})

test('the JavaScript engine takes over with the bars that came meanwhile', async () => {
  const chart = apply('static', bars(1, 2, 3))
  await settled()
  await chart.change(bars(1), 'stockReplay')
  workers[0].say(refused)
  await settled()
  assert.equal(workers[1].engine, 'js')
  assert.deepEqual(told(workers[1]), ['run 1 replay'])
  workers[1].say(model('one'), {kind: 'done'})
  await settled()
  await chart.change(bars(1, 2))
  assert.deepEqual(told(workers[1]).slice(1), ['bars 1,2'])
  workers[1].say(model('two'), {kind: 'done'})
  await settled()
  assert.deepEqual(chart.shown, ['one', 'two'])
})

test('and goes on from the run before, where the Rust engine does not', async () => {
  const chart = apply('static', bars(1), {stockReplay: true})
  await settled()
  workers[0].say(model('one'), ends)
  await settled()
  await chart.change(bars(1, 2))
  const js = workers[1]
  await chart.change(bars(1, 2, 3))
  assert.deepEqual(told(js), ['run 1 replay'])
  js.say(model('one'), {kind: 'done'})
  await settled()
  assert.deepEqual(told(js).slice(1), ['bars 1,2,3'])
  js.say(model('three'), {kind: 'done'})
  await settled()
  assert.deepEqual(chart.shown, ['one', 'three'])
  // An update it says it cannot take.
  const other = apply('static', bars(1), {stockReplay: true, market: {symbol: '2317', timeframe: '1D', symbolInfo: {}}})
  await settled()
  const rust = workers.at(-1)
  rust.say(model('one'), done)
  await settled()
  await other.change(bars(1, 2))
  await other.change(bars(1, 2, 3))
  assert.deepEqual(told(rust).slice(-1), ['on 1,2'])
  rust.say(refused)
  await settled()
  assert.deepEqual(told(workers.at(-1)), ['run 1 replay'])
  workers.at(-1).say(model('one'), {kind: 'done'})
  await settled()
  assert.deepEqual(told(workers.at(-1)).slice(1), ['bars 1,2,3'])
})

test('a chart nobody replays is kept to go on from once its bars go on', async () => {
  const chart = apply('static', bars(1))
  await settled()
  const [worker] = workers
  worker.say(model('one'), ends)
  await settled()
  await chart.change(bars(1, 2))
  worker.say(model('two'), done)
  await settled()
  await chart.change(bars(1, 2, 3))
  assert.deepEqual(told(worker), ['run 1', 'run 1,2 replay', 'on 2,3'])
})

test('a result is kept with the bars it is of', async () => {
  const chart = apply('static', bars(1, 2, 3))
  await settled()
  const [worker] = workers
  await chart.change(bars(1, 2, 3, 4))
  worker.say(model('three'), ends)
  await settled()
  const again = apply('static', bars(1, 2, 3, 4))
  await settled()
  assert.deepEqual(again.shown, [])
  worker.say(model('four'), ends)
  await settled()
  const last = apply('static', bars(1, 2, 3, 4))
  await settled()
  assert.deepEqual(last.shown, ['four'])
})

test('so has the JavaScript engine, where it knows them', async () => {
  // The same bars once more while it calculates; then others.
  for (const [more, expected] of [[bars(1, 2, 3), ['three']], [bars(1, 2, 3, 4), []]]) {
    engine.terminate()
    await open()
    const chart = apply('static', bars(1, 2, 3))
    await settled()
    workers[0].say(refused)
    await settled()
    await chart.change(more)
    workers[1].say(model('three'), {kind: 'done'})
    await settled()
    const again = apply('static', more)
    await settled()
    assert.deepEqual(again.shown, expected)
  }
})

test('a kept result whose chart is replayed is calculated on the bars of the replay', async () => {
  apply('static', bars(1, 2, 3))
  await settled()
  workers[0].say(model('three'), ends)
  await settled()
  const again = apply('static', bars(1, 2, 3))
  await settled()
  assert.deepEqual(again.shown, ['three'])
  await again.change(bars(1), 'stockReplay')
  await settled()
  assert.deepEqual(told(workers.at(-1)).slice(-1), ['run 1 replay'])
})

test('whatever starts a calculation, it has the bars of the chart as they are then', async () => {
  // Older bars come and nobody is told; then the script gets another setting, or is asked
  // for what it never answered, or for what the chart shows.
  for (const [act, expected, more] of [
    [session => session.update({len: 5}, {}), 'run 0,1,2,3 len 5'],
    [session => {void session.getContext('plots')}, 'run 0,1,2,3'],
    [session => session.setVisibleRange({left: 1, right: 2}), 'run 0,1,2,3', {prepared: {...prepared, reactsToViewport: true}}],
  ]) {
    engine.terminate()
    await open()
    const own = {prepared: {...prepared, ...more && {reactsToViewport: true}}}
    apply('static', bars(1, 2, 3), own)
    await settled()
    workers[0].say(model('three'), ends)
    await settled()
    const kept = apply('static', bars(1, 2, 3), own)
    await settled()
    assert.deepEqual(kept.shown, ['three'])
    await kept.change(bars(0, 1, 2, 3), 'backfill')
    act(kept.session)
    await settled()
    assert.deepEqual(told(workers.at(-1)).filter(m => m.startsWith('run')).slice(-1), [expected])
  }
  // The first one of a session as well.
  for (const mode of ['static', 'live']) {
    apply(mode, bars(5, 6, 7), {bars: bars(5, 6)})
    await settled()
    assert.deepEqual(told(workers.at(-1)), ['run 5,6,7'])
  }
})

test('and so has a JavaScript engine that was kept with its result', async () => {
  for (const [now, reason, act, expected] of [
    [bars(0, 1, 2, 3), 'backfill', session => session.update({len: 5}, {}), ['update', 'bars 0,1,2,3']],
    [bars(1), 'stockReplay', () => {}, ['bars 1 stockReset']],
  ]) {
    engine.terminate()
    await open()
    const first = apply('static', bars(1, 2, 3))
    await settled()
    workers[0].say(refused)
    await settled()
    const js = workers[1]
    js.say(model('three'), {kind: 'done'})
    await settled()
    first.session.stop()
    const kept = apply('static', bars(1, 2, 3))
    await settled()
    js.got.length = 0
    await kept.change(now, reason)
    act(kept.session)
    await settled()
    assert.deepEqual(told(js), expected)
  }
})

test('every calculation has its limit of time', async t => {
  engine.terminate()
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  await open()
  for (const [mode, more] of [['static', {stockReplay: true}], ['live', {}]]) {
    const chart = apply(mode, bars(1), more)
    await settled()
    const worker = workers.at(-1)
    worker.say(model('one'), done)
    await settled()
    await chart.change(bars(1, 2))
    await chart.change(bars(1, 2, 3))
    t.mock.timers.tick(100_000)
    worker.say(model('two'), done)
    await settled()
    // The next one has all of it again.
    t.mock.timers.tick(100_000)
    await settled()
    assert.deepEqual(chart.shown, ['one', 'two'])
    t.mock.timers.tick(30_000)
    await settled()
    assert.deepEqual(chart.shown, ['one', 'two', 'error Pine 執行逾時，已停止該腳本'])
    chart.session.stop()
  }
  // So has the JavaScript engine for new settings, whatever came of those before.
  const js = apply('static', bars(1), {market: {symbol: '2454', timeframe: '1D', symbolInfo: {}}})
  await settled()
  workers.at(-1).say(refused)
  await settled()
  t.mock.timers.tick(100_000)
  js.session.update({len: 5}, {})
  t.mock.timers.tick(100_000)
  await settled()
  assert.deepEqual(js.shown, [])
  t.mock.timers.tick(30_000)
  await settled()
  assert.deepEqual(js.shown, ['error Pine 執行逾時，已停止該腳本'])
  js.session.stop()
  // What waits for its next bar does not.
  const idle = apply('live', bars(1), {market: {symbol: '2317', timeframe: '1D', symbolInfo: {}}})
  await settled()
  workers.at(-1).say(model('one'), done)
  await settled()
  t.mock.timers.tick(500_000)
  await settled()
  assert.deepEqual(idle.shown, ['one'])
})

test('a clock that is set does not end a calculation', async t => {
  // As one is by the network, or by a computer that wakes up.
  const chart = apply('static', bars(1))
  await settled()
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 600_000)
  workers[0].say({kind: 'read', id: 1, resource: 'symbol', args: ['2317']})
  await settled()
  assert.equal(workers[0].got.at(-1).kind, 'data')
  workers[0].say(model('one'), ends)
  await settled()
  assert.deepEqual(chart.shown, ['one'])
})

test('a script on a chart of minutes gets the bars TradingView gives it, and goes on with those that come', async () => {
  const minute = 60_000, start = Date.parse('2026-11-01T09:00:00+08:00')
  // A bar every minute, day and night: the 10,000th from the end is of Thursday 2026-11-05.
  const all = Array.from({length: 16_000}, (_, i) => bar(start+i*minute)), from = Date.parse('2026-11-02T00:00:00+08:00')
  const chart = apply('live', all, {market: {symbol: '2330', timeframe: '1', symbolInfo: {}}})
  await settled()
  const worker = workers.at(-1), {bars: given} = worker.got.find(m => m.kind === 'execute').request
  assert.equal(given[0].time, from)
  assert.equal(given.at(-1).time, all.at(-1).time)
  worker.say(model('a'), done)
  await settled()
  await chart.change([...all, bar(all.at(-1).time+minute, 7)])
  const on = worker.got.at(-1)
  assert.deepEqual([on.kind, on.tail, on.bars.map(b => b.time)], ['bars', true, [all.at(-1).time, all.at(-1).time+minute]])
})

test('what an update changes of the model: the chart has the whole one, and writes on none but its own', async () => {
  const now = [bar(1), bar(2, 5, true)], given = []
  const session = engine.execute({prepared, market: {symbol: '2330', timeframe: '1D', symbolInfo: {}}, bars: now, getBars: () => now, inputs: {}, props: {}, mode: 'live', historyState: 'complete'},
    {onModel(value) {given.push(value); value.series[0].paneId = 'price'}, onError: assert.fail, onDone() {}})
  await settled()
  const worker = workers.at(-1), points = (...values) => values.map((value, time) => ({time, value})), first = model('a')
  first.value.series = [{id: 's', paneId: 'unrouted', points: points(1, 2)}]
  worker.say(first, done)
  await settled()
  const change = async (close, patch) => {now[1] = bar(2, close, true); session.notifyBars(); await settled(); worker.say({kind: 'model', patch}, done); await settled()}
  await change(6, {o: {series: {i: [[0, {o: {points: {a: [1, 0, [{time: 1, value: 3}]]}}}]]}}})
  await change(7, null)
  await change(8, {o: {tag: {v: 'b'}, series: {i: [[0, {o: {points: {a: [2, 0, [{time: 2, value: 4}]]}}}]]}}})
  assert.deepEqual(given.map(m => [m.tag, m.series[0].points.map(p => p.value).join(' ')]), [['a', '1 2'], ['a', '1 3'], ['a', '1 3'], ['b', '1 3 4']])
  assert.equal(new Set(given.map(m => m.series[0])).size, 4)
  session.stop()
})
