import {test} from 'node:test'
import assert from 'node:assert/strict'
import {trendPath, trendScale, trendValues} from '../src/chip-trend.ts'

test('the running sum starts on the first day on screen and breaks over a missing day', () => {
 const values = [100, -50, 30, null, 20, -10]
 assert.deepEqual(trendValues(values, 0, 6, 'cumulative'), [100, 50, 80, null, 100, 90])
 // Scrolled: the sum starts again from the new first day.
 assert.deepEqual(trendValues(values, 2, 6, 'cumulative'), [30, null, 50, 40])
 assert.deepEqual(trendValues(values, 1, 3, 'off'), [null, null])
})

test('the five-day average reads the days before the screen and needs all five', () => {
 const values = [10, 20, 30, 40, 50, 60, null, 80, 90, 100, 110, 120]
 // From the sixth day on screen: (20+30+40+50+60)/5 = 40.
 assert.deepEqual(trendValues(values, 5, 6, 'ma5'), [40])
 assert.deepEqual(trendValues(values, 0, 5, 'ma5'), [null, null, null, null, 30])
 // A missing day leaves the five averages over it without a point.
 assert.deepEqual(trendValues(values, 6, 12, 'ma5'), [null, null, null, null, null, 100])
})

test('the scale is the largest size on screen, 1 when there is none', () => {
 assert.equal(trendScale([3, -8, null, 5]), 8)
 assert.equal(trendScale([0, null]), 1)
 assert.equal(trendScale([]), 1)
 assert.equal(trendPath([1, null, 2, 3], i => i * 10, v => v), 'M0.00,1.00M20.00,2.00L30.00,3.00')
})
