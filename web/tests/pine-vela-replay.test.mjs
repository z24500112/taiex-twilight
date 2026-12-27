import {test} from 'node:test'
import assert from 'node:assert/strict'
import {velaMethods} from './helpers/vela-chart.mjs'
import {pineVelaCompatibility} from '../pine-vela-build.ts'
import {pineVelaReplay} from '../pine-vela-replay-build.ts'

const Chart = velaMethods([pineVelaCompatibility(), pineVelaReplay()],
  ['replayStart', 'replayStep', 'completeReveal', 'endReplay', 'restartBarConsumers', 'stockModeOf', 'reexecuteIndicators', 'executeIndicator'])

/** A chart of the bars 1 to 5 with one script, and what its session is told. */
function chartOf(live, reactsToViewport = false) {
  const chart = new Chart(), told = []
  const start = request => {
    told.push(`${request.mode} ${request.getBars().map(b => b.time)}${request.stockReplay ? ' replay' : ''}`)
    return {stop: () => told.push('stop'), notifyBars: reason => told.push(`${reason ?? 'bars'} ${chart.bars.map(b => b.time)}`)}
  }
  const record = {id: 'a', prepared: {reactsToViewport}, engine: {capabilities: {streaming: true}, execute: start}}
  const nothing = () => {}
  Object.assign(chart, {config: {live, market: {}}, generation: 0, replayQueue: null, replayDepth: null, historyState: 'complete',
    registry: {all: () => [record], get: () => record}, handles: new Map([['a', {}]]), events: {emit: nothing},
    setBarSeries(bars) {chart.rawBars = chart.bars = bars},
    applyBar(bar) {chart.setBarSeries([...chart.bars, bar]); record.session.notifyBars()},
    market: () => ({}), startLive: () => told.push('live again')})
  for (const name of ['settleFormingBar', 'dropTickFetches', 'clearReplayTimer', 'stopLive', 'prefetchTicks', 'blankIndicatorVisuals', 'restartNativeIndicators',
    'restartChartTypeEngine', 'setLoading', 'currentVisibleRange', 'emitContextChanged', 'canHeal', 'healGap', 'barIntervalMs']) chart[name] = nothing
  chart.replayTickFetches = new Map()
  chart.setBarSeries([1, 2, 3, 4, 5].map(time => ({time})))
  chart.executeIndicator('a', {})
  return {chart, told, news: () => told.splice(0)}
}

test('a live chart is static while it is replayed, and live again behind that', async () => {
  const {chart, news} = chartOf(true)
  assert.deepEqual(news(), ['live 1,2,3,4,5'])
  await chart.replayStart({from: 3})
  assert.deepEqual(news(), ['stop', 'static 1,2,3 replay'])
  chart.replayStep()
  assert.deepEqual(news(), ['bars 1,2,3,4'])
  await chart.replayStart({from: 2})
  assert.deepEqual(news(), ['stockReplay 1,2'])
  chart.endReplay('stopped', {restore: true, resume: true})
  assert.deepEqual(news(), ['stop', 'live 1,2,3,4,5', 'live again'])
})

test('also behind one that was played to its last bar', async () => {
  const {chart, news} = chartOf(true)
  await chart.replayStart({from: 4})
  news()
  chart.replayStep()
  assert.deepEqual(news(), ['bars 1,2,3,4,5', 'stop', 'live 1,2,3,4,5', 'live again'])
})

test('a session that is static anyway stays', async () => {
  for (const [live, viewport] of [[false, false], [true, true]]) {
    const {chart, news} = chartOf(live, viewport)
    assert.deepEqual(news(), ['static 1,2,3,4,5'])
    await chart.replayStart({from: 3})
    chart.replayStep()
    chart.endReplay('stopped', {restore: true, resume: false})
    assert.deepEqual(news(), ['stockReplay 1,2,3', 'bars 1,2,3,4', 'stockReset 1,2,3,4,5'])
    await chart.replayStart({from: 4})
    chart.replayStep()
    chart.endReplay('stopped', {restore: true, resume: false})
    assert.deepEqual(news(), ['stockReplay 1,2,3,4', 'bars 1,2,3,4,5', ...live ? ['live again'] : []])
  }
})
