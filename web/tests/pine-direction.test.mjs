import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { pineDmi } from '../src/pine-direction.ts'

// TradingView's ta.dmi(14, 14) on 2330, read from the native captures of the
// ta-oscillators probe. ADX starts from the average of its first 14 samples,
// which are fractions: only a compensated sum gives TradingView's first value
// on the 10, 15 and 30 minute charts.
const testdata = new URL('../../testdata/', import.meta.url)
const index = JSON.parse(readFileSync(new URL('pine-tv-taiwan-v6-ta-oscillators-20261203.json', testdata)))

test('ta.dmi returns the native plus, minus and ADX bits from 2021 on every captured timeframe', () => {
  const differences = {}
  for (const capture of index.captures) {
    const native = JSON.parse(gunzipSync(readFileSync(new URL(capture.file, testdata))))
    const names = native.titles ?? native.study.plots.map(plot => plot.title ?? plot.id)
    const [high, low, close, plus, minus, adx] = ['P:high', 'P:low', 'P:close', 'T:dmi plus', 'T:dmi minus', 'T:dmi adx']
      .map(title => names.indexOf(title) + 1)
    let state
    native.rows.forEach((row, i) => {
      state = pineDmi(state, row[high], row[low], i ? native.rows[i - 1][close] : NaN, 14, 14)
      if (row[0] < Date.UTC(2021, 0, 1) / 1000) return
      for (const [name, column] of [['plus', plus], ['minus', minus], ['adx', adx]]) {
        const expected = row[column] ?? NaN
        if (!Object.is(expected, state[name])) differences[`${capture.resolution} ${name}`] = (differences[`${capture.resolution} ${name}`] ?? 0) + 1
      }
    })
  }
  assert.deepEqual(differences, {})
})
