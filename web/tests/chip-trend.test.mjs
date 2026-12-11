import {test} from 'node:test'
import assert from 'node:assert/strict'
import {holdingLots, holdingRange, holdingRatio, runningSum, trendPath, trendScale} from '../src/chip-trend.ts'

test('the 主力 running sum starts on the first day on screen and breaks over a missing day', () => {
 const values = [100, -50, 30, null, 20, -10]
 assert.deepEqual(runningSum(values, 0, 6), [100, 50, 80, null, 100, 90])
 // Scrolled: the sum starts again from the new first day.
 assert.deepEqual(runningSum(values, 2, 6), [30, null, 50, 40])
 assert.equal(trendScale([3, -8, null, 5]), 8)
 assert.equal(trendScale([0, null]), 1)
})

test('a holdings line spans the days on screen with a tenth to spare', () => {
 assert.deepEqual(holdingRange([100, null, 200, 150]), {low: 90, high: 210})
 assert.equal(holdingRange([null, null]), null)
 // A flat line gets a little room.
 assert.deepEqual(holdingRange([500, 500]), {low: 495, high: 505})
 assert.equal(trendPath([1, null, 2, 3], i => i * 10, v => v), 'M0.00,1.00M20.00,2.00L30.00,3.00')
})

test('holdings read to the share, with their share of the stock', () => {
 // 3324 on 2026-11-06, as the 籌碼K線 app shows it.
 assert.equal(holdingLots(38007.747), '38,007.747')
 assert.equal(holdingLots(null), '—')
 assert.equal(holdingRatio(2947.421, 93_800_000)?.toFixed(1), '3.1')
 assert.equal(holdingRatio(5388.248, 93_800_000)?.toFixed(1), '5.7')
 assert.equal(holdingRatio(1, 0), null)
})
