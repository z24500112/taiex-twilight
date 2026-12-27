import {test} from 'node:test'
import assert from 'node:assert/strict'
import {velaMethods} from './helpers/vela-chart.mjs'
import {pineVelaLoad} from '../pine-vela-load-build.ts'

const Chart = velaMethods([pineVelaLoad()], ['loadMarket', 'loadMarketInner', 'activateBarLayers', 'maybeAutoAddVolume', 'emitContextChanged'])
const View = velaMethods([pineVelaLoad()], ['setBars(bars, opts)'])
const turn = () => new Promise(resolve => setImmediate(resolve))

/** A chart whose feed answers when it is told to. */
function chartOf() {
  const chart = new Chart(), feed = [], facts = []
  Object.assign(chart, {config: {market: {symbol: 'A', timeframe: '1D', bars: 100}, volume: true}, generation: 1, volumeOptedOut: false, added: [],
    feed: {load: market => new Promise(resolve => feed.push(() => resolve([market.timeframe]))), symbolInfo: () => undefined},
    renderer: {setNativeData() {}, setVisibleRange() {}}, events: {emit: (...all) => chart.told.push(all)}, told: [],
    setBarSeries(bars) {chart.bars = bars}, qualifiedSymbol: () => chart.config.market.symbol, symbolFactsComing: () => true,
    dataControl: {symbolInfo: symbol => new Promise(resolve => facts.push(() => resolve({symbol})))}, addNativeIndicator: name => chart.added.push(name),
    registry: {get: () => ({session: {getContext() {}}})}, contextEmitAt: new Map()})
  for (const name of ['syncSymbolFacts', 'completeHistory', 'endLoad', 'marketUnavailable', 'setVisibleRangePreset']) chart[name] = () => {}
  /** Another timeframe or symbol, as setMarket() loads it. */
  const change = market => { chart.generation++; Object.assign(chart.config.market, market); return chart.loadMarket(chart.generation, {firstLoad: false}) }
  const answer = async list => { for (const reply of list.splice(0)) reply(); await turn(); await turn() }
  return {chart, change, bars: () => answer(feed), facts: () => answer(facts)}
}

test('a timeframe chosen before the first bars has the volume', async () => {
  const {chart, change, bars, facts} = chartOf()
  void chart.loadMarket(1, {firstLoad: true})
  void change({timeframe: '1'})
  await bars()
  await facts()
  assert.deepEqual([chart.bars, chart.added], [['1'], ['volume']])
  // Once: another timeframe does not add it again.
  void change({timeframe: '5'})
  await bars()
  await facts()
  assert.deepEqual(chart.added, ['volume'])
})

test('so has another symbol, chosen before anything is known of the first', async () => {
  const {chart, change, bars, facts} = chartOf()
  void chart.loadMarket(1, {firstLoad: true})
  await bars()
  void change({symbol: 'B'})
  await bars()
  await facts()
  await facts()
  assert.deepEqual(chart.added, ['volume'])
})

test('the volume a member removed stays away', async () => {
  const {chart, change, bars, facts} = chartOf()
  void chart.loadMarket(1, {firstLoad: true})
  await bars()
  chart.volumeOptedOut = true
  await facts()
  void change({timeframe: '1'})
  await bars()
  await facts()
  assert.deepEqual(chart.added, [])
})

test('the first bars set the zoom, not the empty chart before them', () => {
  const view = new View(), done = []
  Object.assign(view, {bars: [], scene: {indicators: new Map()}, coords: {width: 900, setBars() {}}, scheduler: {invalidate() {}}, introPlayed: true, didInitialFit: false,
    fitContent: () => done.push('fit ' + view.bars.length), reframeKeepZoom: () => done.push('keep ' + view.bars.length)})
  view.setBars([])
  view.setBars([{time: 1}, {time: 2}])
  view.setBars([])
  view.setBars([{time: 1}])
  assert.deepEqual(done, ['fit 0', 'fit 2', 'keep 0', 'keep 1'])
})

test('what a script shows last is told, also within a second of what it showed before', t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1e12})
  const {chart} = chartOf()
  const heard = () => chart.told.splice(0).map(([, {id}]) => id)
  chart.emitContextChanged('a')
  assert.deepEqual(heard(), ['a'])
  t.mock.timers.tick(300)
  chart.emitContextChanged('a')
  chart.emitContextChanged('b')
  chart.emitContextChanged('a')
  assert.deepEqual(heard(), ['b'])
  t.mock.timers.tick(699)
  assert.deepEqual(heard(), [])
  t.mock.timers.tick(1)
  assert.deepEqual(heard(), ['a'])
  t.mock.timers.tick(5_000)
  assert.deepEqual(heard(), [])
})
