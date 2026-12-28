import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Worker} from 'node:worker_threads'
import {workerBundle} from '../pine-worker-build.ts'

// What TradingView made of each update of a bar (testdata/live-20261228/README.md): the
// same updates in the same order, and every line the script logged.
let bundle
before(async () => { bundle = new TextDecoder().decode(await workerBundle()) })
const file = name => readFileSync(new URL('../../testdata/live-20261228/' + name, import.meta.url), 'utf8')
/** Every step is the chart's bars; the lines logged up to each. */
function logged(source, steps) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));` + bundle, {eval: true, stdout: true})
    worker.stdout.resume()
    const lines = [], timer = setTimeout(() => end(Error('no answer')), 60_000)
    let at = 0
    const end = error => { clearTimeout(timer); void worker.terminate(); if (error) reject(error); else resolve(lines) }
    worker.on('error', end)
    worker.on('message', m => {
      if (m.kind === 'error' || m.kind === 'fatal') end(Error(m.message))
      else if (m.kind === 'logs') lines.push(...m.value.map(l => l.text.replace(/^\[.*?\]:? ?/, '')))
      else if (m.kind === 'read') worker.postMessage({kind: 'data', id: m.id, value: []})
      else if (m.kind === 'model') {
        // The lines come right behind the model.
        if (++at === steps.length) setTimeout(end, 50)
        else worker.postMessage({kind: 'bars', bars: steps[at]})
      }
    })
    worker.postMessage({kind: 'execute', source, instanceId: 't', request: {mode: 'live', bars: steps[0], historyState: 'complete', market: {symbol: 'TWSE:2330', timeframe: '5',
      symbolInfo: {ticker: '2330', tickerid: 'TWSE:2330', prefix: 'TWSE', type: 'stock', currency: 'TWD', mintick: 5, pricescale: 1, minmove: 5, pointvalue: 1, timezone: 'Asia/Taipei', session: '0900-1330'}}}})
  })
}
const rows = name => file(name + '-live.csv').split('\n').slice(1).filter(Boolean).map(line => line.slice(line.indexOf(',"') + 2).replace(/"\s*$/, ''))
const read = row => { const [time, closeTime, open, high, low, close, volume, state] = row.split('|')[1].split(',').map(Number); return {bar: {time, closeTime, open, high, low, close, volume}, over: !!(state & 2)} }
/** The chart after each update of a capture: its history first. A bar outside the window
 *  has only its last row; it was still open before that. */
function updates(name) {
  const today = Date.UTC(2026, 11, 28), all = rows(name).map(row => ({...read(row), base: /BASE/.test(row)}))
  let chart = all.filter(x => x.bar.time < today).map(x => x.bar)
  const steps = [chart]
  for (const x of all.filter(x => x.bar.time >= today)) for (const over of x.base ? [false, true] : [x.over]) {
    chart = [...chart.filter(b => b.time < x.bar.time).map(({forming, ...b}) => b), {...x.bar, ...(!over && {forming: true})}]
    steps.push(chart)
  }
  return steps
}
for (const [name, from, uneven] of [['series', 'series', [33]], ['drawings', 'drawings'], ['orders', 'series'], ['orders-tick', 'orders-tick']])
  test(`every update of a five-minute bar as on TradingView: ${name}`, async () => {
    const got = await logged(file(name + '.pine'), updates(from)), want = rows(name)
    assert.equal(got.length, want.length)
    // The captured bars are not all TradingView had: averages settle on the first day.
    for (const [i, row] of want.entries()) if (i > 45) {
      const cut = line => line.split(',').map((v, k) => uneven?.includes(k) ? '' : v).join(',')
      assert.equal(cut(got[i]), cut(row), `line ${i}`)
    }
  })
test('an update takes back what was done to every older drawing, as on TradingView', async () => {
  const want = file('drawing-rollback-live.txt').split('# sampled')[0].split('\n').filter(line => line.startsWith('DR6|'))
  const minute = 60_000, first = +want[0].split('|')[1].split(',')[0]
  const bar = (time, i) => ({time, closeTime: time + minute, open: 100, high: 110, low: 90, close: 100 + i % 7, volume: 1 + i})
  // It was added while a bar was open, which its first run took for history.
  let chart = [...Array.from({length: 30}, (_, i) => bar(first + (i - 30) * minute, i)), {...bar(first, 0), close: 99, forming: true}]
  const steps = [chart]
  for (const [i, line] of want.entries()) {
    const [time, , , over] = line.split('|')[1].split(',').map(Number)
    chart = [...chart.filter(b => b.time < time).map(({forming, ...b}) => b), {...bar(time, i), ...(!over && {forming: true})}]
    steps.push(chart)
  }
  assert.deepEqual(await logged(file('drawing-rollback.pine'), steps), want)
})
