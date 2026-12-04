import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {internalPineTickerID, nativePineTickerID} from '../src/pine-tickers.ts'

// The chart-type ticker IDs that TradingView logged for TWSE_DLY:2330
// (testdata/pine-tv-taiwan-v6-chart-tickers-20261204.json), in the probe's order.
test('chart-type ticker IDs keep the native number format of their inputs', () => {
  const evidence = JSON.parse(readFileSync(new URL('../../testdata/pine-tv-taiwan-v6-chart-tickers-20261204.json', import.meta.url), 'utf8'))
  const internal = ['renko-atr-10', 'renko-50-wicks-ohlc', 'linebreak-3', 'kagi-3', 'pnf-hl-10-3', 'pnf-close-atr-14-3']
    .map(style => 'TWSE_DLY:2330;' + style)
  assert.deepEqual(internal.map(id => nativePineTickerID(id)), evidence.logs.map(entry => entry.text))
  for (const id of internal) assert.equal(internalPineTickerID(nativePineTickerID(id)), id)
  assert.match(nativePineTickerID('TWSE:2330;renko-2.5'), /"boxSize":2\.5,/)
})
