import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compareValues, defaultTripColumns, isTradeValue, normalizeTripColumns, shownValue, tradeValue, tradeValueKeys, tripColumnLabels, tripHeading, tripOwnKeys } from '../src/backtest-columns.ts'

// 回測結果's round trips with the columns a member arranges (user, 2026-12-31).
test('the values are the ones the site works out, each with its name here and in the file', () => {
  const go = readFileSync(new URL('../../internal/research/trade_values.go', import.meta.url), 'utf8')
  const listed = go.match(/var TradeValueFields = \[\]string\{([\s\S]*?)\n\}/)[1].replace('ForeignTrustID(5, false)', '"foreign_trust_capital5"')
  assert.deepEqual([...listed.matchAll(/"([a-z0-9_]+)"/g)].map(m => m[1]), [...tradeValueKeys])
  const text = readFileSync(new URL('../../internal/httpapi/backtest_trade_values.go', import.meta.url), 'utf8')
  for (const key of tradeValueKeys) {
    // The file says the unit in the heading, the page in the cell.
    const name = text.match(new RegExp(`"${key}":\\s+\\{"([^"]+)"`))?.[1]
    assert.equal(name?.replace(/（(億元|張|百分點)）$/, ''), tripColumnLabels[key].replace('（僅供參考）', ''), key)
  }
  for (const key of tripOwnKeys) assert.match(text, new RegExp(`"${key}":\\s+\\{\\{Key:`), key)
})

test('the report keeps its columns until the member turns others on', () => {
  assert.deepEqual(defaultTripColumns.filter(c => c.visible).map(c => c.key), [...tripOwnKeys])
  assert.equal(defaultTripColumns.length, tripOwnKeys.length + tradeValueKeys.length)
  assert.ok(defaultTripColumns.length <= 40, 'the server keeps no more')
  for (const c of defaultTripColumns) { assert.match(c.key, /^[a-z0-9_]{1,32}$/); assert.ok(tripColumnLabels[c.key]); assert.ok(tripHeading(c.key).length <= 12, tripHeading(c.key)) }
  assert.equal(new Set(defaultTripColumns.map(c => tripHeading(c.key))).size, defaultTripColumns.length)
  // A saved arrangement keeps its order; what it does not know comes after, as by default.
  const saved = normalizeTripColumns([{ key: 'boll_position', visible: true }, { key: 'return', visible: false }, { key: 'gone', visible: true }])
  assert.deepEqual(saved.slice(0, 3), [{ key: 'boll_position', visible: true }, { key: 'return', visible: false }, { key: 'entry', visible: true }])
  assert.equal(saved.length, defaultTripColumns.length)
  assert.deepEqual(normalizeTripColumns(null), defaultTripColumns)
  assert.equal(isTradeValue('entry'), false)
  assert.equal(isTradeValue('k'), true)
})

test('a value is found by its stock and signal, and rows without one come last either way', () => {
  const all = { fields: ['boll_position', 'k'], last: '2026-10-30', values: { '2330|2026-01-05': [2.5, null], '2330|2026-01-06T10:30': [0, 50] } }
  assert.equal(tradeValue(all, 'boll_position', '2330', '2026-01-05'), 2.5)
  assert.equal(tradeValue(all, 'k', '2330', '2026-01-05'), null)
  assert.equal(tradeValue(all, 'boll_position', '2330', '2026-01-06T10:30'), 0)
  assert.equal(tradeValue(all, 'per', '2330', '2026-01-05'), null)
  assert.equal(tradeValue(all, 'k', '1101', '2026-01-05'), null)
  assert.equal(tradeValue(null, 'k', '2330', '2026-01-05'), null)
  const order = desc => [3, null, -1, 10, null].sort((a, b) => compareValues(a, b, desc))
  assert.deepEqual(order(true), [10, 3, -1, null, null])
  assert.deepEqual(order(false), [-1, 3, 10, null, null])
  assert.deepEqual(['2026-01-05', '2026-01-02'].sort((a, b) => compareValues(a, b, false)), ['2026-01-02', '2026-01-05'])
})

test('each value is shown in its unit', () => {
  const text = (key, v) => shownValue(key, v).text
  assert.equal(text('boll_position', null), '—')
  assert.equal(text('boll_position', 2.104), '+2.10')
  assert.equal(text('boll_position', -11.4), '-11.40')
  assert.equal(shownValue('boll_position', 11.4).note, '收盤在上軌之上')
  assert.equal(shownValue('boll_position', -11.4).note, '收盤在下軌之下')
  assert.equal(shownValue('boll_position', 10).note, undefined)
  assert.deepEqual(shownValue('large_holder_change400', -.001), { text: '0.00', note: '百分點；公布時間未驗證，僅供參考' })
  assert.equal(shownValue('osc', .1).tone, 'up')
  assert.equal(shownValue('margin_change', -3).tone, 'down')
  assert.equal(shownValue('per', 15).tone, undefined)
  assert.equal(text('boll_position', .001), '0.00')
  assert.equal(text('ma20_slope', .012345), '+1.235%')
  assert.equal(text('bias', -.0512), '-5.12%')
  assert.equal(text('bandwidth_lower', .2134), '21.34%')
  assert.equal(shownValue('bandwidth_lower', .2134).level.className, 'bandwidth-level bandwidth-extreme')
  assert.equal(shownValue('bandwidth', .2134).level, undefined)
  assert.equal(text('k', 72.25), '72.3')
  assert.equal(text('volume_ratio', 1.854), '1.85 倍')
  assert.equal(text('trust_days', 5), '買 5 天')
  assert.equal(text('trust_days', -2), '賣 2 天')
  assert.equal(text('trust_days', 0), '0 天')
  assert.equal(text('market_value', 25.93e12), '259,300 億')
  assert.equal(text('market_value', 3.456e9), '34.6 億')
  assert.equal(text('amount', 1.2345e8), '1.23 億')
  assert.equal(text('margin_change', -1234), '-1,234 張')
  assert.equal(text('revenue_yoy', .5), '+50.00%')
  for (const key of tradeValueKeys) assert.ok(text(key, 1), key)
})
