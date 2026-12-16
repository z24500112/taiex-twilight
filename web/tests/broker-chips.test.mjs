import { test } from 'node:test'
import assert from 'node:assert/strict'
import { truncatedPercent } from '../src/broker-chips.ts'

test('籌碼 percentages are cut to two decimals like the broker app', () => {
 // 7717 on 2026-12-16: 165 of 5212 lots, 967 of 15665, 5212 of 24,800.
 assert.equal(truncatedPercent(165 / 5212), '3.16%')
 assert.equal(truncatedPercent(967 / 15665), '6.17%')
 assert.equal(truncatedPercent(5212 / 24800), '21.01%')
 assert.equal(truncatedPercent(15665 / 24800), '63.16%')
 assert.equal(truncatedPercent(0.0029), '0.29%')
 assert.equal(truncatedPercent(-165 / 5212), '-3.16%')
 assert.equal(truncatedPercent(null), '—')
 assert.equal(truncatedPercent(Number.NaN), '—')
})
