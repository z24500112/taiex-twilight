import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chipDayNet } from '../src/chip-history.ts'

const windows = (net) => [{ period: 1, net_shares: net, status: net == null ? 'missing_data' : 'complete' }, { period: 5, net_shares: 9e9, status: 'complete' }]
const point = { date: '2026-12-18', foreign: windows(6_480_000), trust: windows(-2_788_000), broker: windows(2_548_000) }

test('外資／投信／主力 read the 近1日 window under the panel\'s rounding', () => {
  assert.equal(chipDayNet('foreign_net', 6_480_117, point), 6_480_000)
  assert.equal(chipDayNet('trust_net', -2_788_631, point), -2_788_000)
  assert.equal(chipDayNet('broker_net', 2_548_581, point), 2_548_000)
})

test('the raw value stands in until the chips arrive, for a day without a window and for a provisional day', () => {
  assert.equal(chipDayNet('broker_net', 2_548_581, undefined), 2_548_581)
  assert.equal(chipDayNet('broker_net', 2_548_581, { ...point, broker: windows(null) }), 2_548_581)
  assert.equal(chipDayNet('foreign_net', 123, point, undefined, true), 123)
  assert.equal(chipDayNet('trust_net', null, undefined), null)
})

test('自營商 reads its whole-lot net', () => {
  assert.equal(chipDayNet('dealer_net', 881_056, point, { dealer_net: 881_056, dealer_net_lots: 881_000 }), 881_000)
  assert.equal(chipDayNet('dealer_net', 881_056, point, { dealer_net: 881_056 }), 881_056)
})
