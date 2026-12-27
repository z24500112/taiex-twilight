import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {workerBundle} from '../pine-worker-build.ts'

// A chart that goes on (a live one, and bar replay): with every bar that comes a script
// has what it has on all these bars from the first one on. A script of a few lines for
// each: pine-rs/tools/going-js-errors.txt.
let bundle
before(async () => { bundle = new TextDecoder().decode(await workerBundle()) })
const minute = 60_000, open = Date.UTC(2025, 1, 3, 1), hour = n => open + n * 60 * minute
/** The bars of a stock, of so many minutes each, that open before a time. */
function bars(ticker, length, to, forming = false) {
  const out = [], own = ticker.includes('2330') ? 3 : 11
  for (let time = open; time <= to; time += length * minute) {
    const closes = Array.from({length}, (_, i) => 100 + ((time - open) / minute + i) * own % 97)
    out.push({time, closeTime: time + length * minute, open: closes[0], high: Math.max(...closes), low: Math.min(...closes), close: closes.at(-1), volume: length})
  }
  if (forming && out.at(-1).closeTime > to) out.at(-1).forming = true
  return out
}
const info = ticker => ({ticker: ticker.split(':').at(-1), tickerid: ticker, prefix: ticker.split(':')[0], type: 'stock', currency: 'TWD', timezone: 'Etc/UTC', session: '24x7', mintick: 0.01})
/** Talks with the engine: `said` hears every message and answers with others; `more` is
 *  said right behind the start. */
function talk(source, request, said, ...more) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));` + bundle, {eval: true, stdout: true})
    worker.stdout.resume()
    const end = (error, value) => { clearTimeout(timer); void worker.terminate(); if (error) reject(error); else resolve(value) }
    const timer = setTimeout(() => end(Error('no answer')), 30_000), post = m => worker.postMessage(m)
    worker.on('error', end)
    worker.on('message', m => { if (m.kind === 'error' || m.kind === 'fatal') end(Error(m.message)); else said(m, post, value => end(null, value)) })
    post({kind: 'execute', source: '//@version=6\nindicator("t")\n' + source, instanceId: 't', request: {historyState: 'complete',
      market: {symbol: 'TWSE:2330', timeframe: '60', symbolInfo: info('TWSE:2330')}, ...request}})
    more.forEach(post)
  })
}
/** What the market says, as it is at a moment, or with all there is. */
function answer({id, resource, args: [ticker, tf, range = {}]}, now) {
  const value = resource === 'symbol' ? info(ticker) : resource !== 'bars' ? []
    : bars(ticker, Number(tf), now ?? hour(4000), now !== undefined)
      .filter(b => b.time >= (range.from ?? 0) && b.time <= (range.to ?? Infinity)).slice(-(range.limit ?? 1e9))
  return {kind: 'data', id, value}
}
/** The plots after each step, a list of the chart's bars. `live`: requests read the market
 *  at that moment, in replay all there is. */
function calculate(source, mode, ends) {
  const steps = ends.map(end => bars('TWSE:2330', 60, end, mode === 'live')), frames = []
  return talk(source, {mode, bars: steps[0]}, (m, post, done) => {
    if (m.kind === 'read') post(answer(m, mode === 'live' ? ends[frames.length] : undefined))
    else if (m.kind === 'model') {
      frames.push(m.value.series.map(s => s.points.map(p => p.value)))
      if (frames.length === steps.length) done(frames)
      else post({kind: 'bars', bars: steps[frames.length]})
    }
  })
}
/** Step by step the script has what it has at once. */
async function goesOn(source, mode, ends) {
  const frames = await calculate(source, mode, ends)
  for (const [i, end] of ends.entries()) assert.deepEqual(frames[i], (await calculate(source, mode, [end]))[0], `${mode}, step ${i}`)
}
// The open bar twice, its end with another, then two at once.
const live = [hour(10) + 10 * minute, hour(10) + 40 * minute, hour(11) + 10 * minute, hour(13) + 20 * minute]
const replayed = [hour(10), hour(11), hour(13), hour(14)]

test('a request in a request goes on with the chart\'s own bars', async () => {
  const source = `plot(request.security("TWSE:2317", "60", request.security("TWSE:2330", "60", close)))
plot(request.security("TWSE:2317", "60", request.security("TWSE:2330", "60", ta.sma(close, 3))))
plot(request.security("TWSE:2330", "60", close))`
  await goesOn(source, 'live', live)
  await goesOn(source, 'static', replayed)
})

test('a script that ran twice for its data keeps no request at the start of the replay', () => goesOn(`
s = ticker.new(syminfo.prefix, syminfo.ticker, session.regular, adjustment.splits)
plot(request.security(s, timeframe.period, close + 1, gaps = barmerge.gaps_on))
plot(request.security(s, timeframe.period, close + 1))
plot(request.splits(syminfo.tickerid, splits.numerator))`, 'static', replayed))

test('a requested bar that went on behind the replay is all there once the replay shows it', () => goesOn(`
minutes() => request.security_lower_tf(syminfo.tickerid, "10", close + 0)
plot(request.security("TWSE:2317", timeframe.period, minutes().size()))
plot(request.security("TWSE:2317", timeframe.period, minutes().sum()))
plot(request.security("TWSE:2317", timeframe.period, math.sum(minutes().size(), 3)))`, 'static', replayed))

test('calc_bars_count is what lower bars begin with, for a price as for an expression', async () => {
  for (const [mode, ends] of [['live', live], ['static', replayed]]) for (const frame of await calculate(`
plot(request.security_lower_tf(syminfo.tickerid, "10", close, calc_bars_count = 4).size())
plot(request.security_lower_tf(syminfo.tickerid, "10", close + 0, calc_bars_count = 4).size())
[a, b] = request.security_lower_tf(syminfo.tickerid, "10", [open, close], calc_bars_count = 4)
[c, d] = request.security_lower_tf(syminfo.tickerid, "10", [open + 0, close + 0], calc_bars_count = 4)
plot(a.sum() + b.sum())
plot(c.sum() + d.sum())`, mode, ends)) {
    assert.deepEqual(frame[0], frame[1], mode)
    assert.deepEqual(frame[2], frame[3], mode)
  }
})

test('new settings leave nothing of the calculation they cut short', async () => {
  const source = `n = input.int(5, "length")
if bar_index % 200 == 0 or barstate.islast
    log.info("length " + str.tostring(n))
plot(n)
plot(request.security("TWSE:2317", "60", close))`
  for (const mode of ['static', 'live']) {
    const all = bars('TWSE:2330', 60, hour(3000)), told = [], models = []
    await talk(source, {mode, bars: all}, (m, post, done) => {
      if (m.kind === 'read') post(answer(m))
      else if (m.kind === 'logs') {
        if (m.replace) told.length = 0
        told.push(...m.value.map(l => l.text.replace(/^\[.*?\]:? /, '')))
      } else if (m.kind === 'model') {
        models.push(m.value.series[0].points.at(-1).value)
        if (models.at(-1) === 9) setTimeout(done, 200)
      }
    }, {kind: 'update', inputs: {length: 9}})
    assert.deepEqual([models, new Set(told), told.length], [[9], new Set(['length 9']), 16], mode)
  }
})
