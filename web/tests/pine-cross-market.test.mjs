import assert from 'node:assert/strict'
import test from 'node:test'
import { PineEngine } from '@luxalgo/vela-pinets'
import { createPineFeed } from '../src/pine-feed.ts'

const date = '2024-04-02'
const open = Date.parse(date + 'T09:00:00+08:00')
const ms = 60_000

// Independent hand-calculated synthetic tapes. Each 15-minute bar closes on
// the third 5-minute bar; 2330 and 0050 deliberately have different prices.
function minutes(symbol, interval) {
  const offset = symbol === '2330' ? 10 : 100
  const count = interval / 5
  return Array.from({length: 9 / count}, (_, index) => {
    const start = open + index * interval * ms
    const first = offset + index * count, last = first + count - 1
    return { start: new Date(start).toISOString(), end: new Date(start + interval * ms).toISOString(),
      date, session: 'regular', open: first, high: last, low: first, close: last, volume: count,
      missing: false, forming: false }
  })
}
async function run(timeframe, source) {
  const reads = []
  const feed = createPineFeed(date, async path => {
    const url = new URL(path, 'http://localhost')
    const symbol = url.pathname.split('/').at(-1)
    if (url.pathname.startsWith('/instruments/')) return {symbol, name: symbol, kind: 'stock', market: 'twse'}
    if (url.pathname.startsWith('/realtime/candles/')) {
      const tf = Number(url.searchParams.get('interval'))
      assert.equal(url.searchParams.get('date'), date)
      reads.push([symbol,tf])
      return {items: minutes(symbol, tf)}
    }
    throw new Error(path)
  })
  const cfg = {symbol:'TWSE:0050', timeframe}
  const bars = await feed.load(cfg)
  const engine = new PineEngine()
  const prepared = await engine.prepare(source, 'cross-market-fixture')
  let session
  try {
    await new Promise((resolve, reject) => {
      session = engine.execute({bars, prepared, mode:'static', market:{...cfg, symbolInfo:feed.symbolInfo(cfg)},
        fetchSeries:(symbol, tf, range) => feed.loadRange({symbol, timeframe:tf}, range)},
        {onModel() {}, onError:reject, onDone:resolve})
    })
    const ctx = await session.getContext(['plots'])
    return {plots:ctx.plots, reads}
  } finally {
    session?.stop()
    feed.destroy()
  }
}

test('raw Pine v6 evaluates a two-bar SMA on the requested ticker before merging 15m into 5m', async () => {
  const {plots, reads} = await run('5', [
    '//@version=6', 'indicator("cross-stock average")',
    'plot(request.security("TWSE:2330", "15", ta.sma(close, 2), lookahead=barmerge.lookahead_off), "average")',
  ].join('\n'))
  assert.deepEqual(reads, [['0050',5], ['2330',15]])
  assert.deepEqual(plots.average.map(p => p.time), Array.from({length:9}, (_, i) => open + i * 5 * ms))
  assert.deepEqual(plots.average.map(p => Number.isFinite(p.value) ? p.value : null),
    [null, null, null, null, null, 13.5, 13.5, 13.5, 16.5])
})

test('raw Pine v6 lower_tf returns the requested ticker intrabars in chronological order', async () => {
  const {plots, reads} = await run('15', [
    '//@version=6', 'indicator("cross-stock intrabars")',
    'inside = request.security_lower_tf("TWSE:2330", "5", close)',
    'plot(array.size(inside), "count")', 'plot(array.first(inside), "first")', 'plot(array.last(inside), "last")',
  ].join('\n'))
  assert.deepEqual(reads, [['0050',15], ['2330',5]])
  assert.deepEqual(plots.count.map(p => p.value), [3,3,3])
  assert.deepEqual(plots.first.map(p => p.value), [10,13,16])
  assert.deepEqual(plots.last.map(p => p.value), [12,15,18])
})

