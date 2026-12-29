import {test} from 'node:test'
import assert from 'node:assert/strict'
import {scriptWindow} from '../src/pine-script-window.ts'

const day = 86_400_000, taipei = 8*3_600_000
/** Weekdays up to 2026-12-29 11:00 with a bar every `minutes` from 09:00 on, the last at 13:30. */
function chart(days, minutes, holidays = []) {
  const bars = [], last = Date.parse('2026-12-29T11:00:00+08:00')
  for (let d = Date.parse('2026-12-29T00:00:00+08:00') - (days-1)*day; d <= last; d += day) {
    const date = new Date(d+taipei)
    if (date.getUTCDay()%6 === 0 || holidays.includes(date.toISOString().slice(0,10))) continue
    for (let m = 540; m < 810; m += minutes) if (d+m*60_000 <= last) bars.push({time: d+m*60_000})
  }
  return bars
}
const begins = (bars, timeframe) => new Date(scriptWindow(timeframe).bars(bars)[0].time+taipei).toISOString().slice(0,16)

// TradingView's script on 2330 had 10,716 bars on 2026-12-29, from 2026-11-02 on.
test('a script begins with the week of the 10,000th bar from the end', () => {
  assert.equal(begins(chart(200, 1), '1'), '2026-11-02T09:00')
  // Monday 2026-10-26 was a holiday: 3324 began on the Tuesday.
  assert.equal(begins(chart(200, 1, ['2026-10-26', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']), '1'), '2026-10-27T09:00')
})

test('all bars where there are no more than 10,000, and of any other timeframe', () => {
  const few = chart(40, 1), many = chart(200, 1)
  assert.equal(scriptWindow('1').bars(few), few)
  for (const timeframe of ['5', '60', '1D', '1W']) assert.equal(scriptWindow(timeframe).bars(many), many)
  assert.deepEqual(scriptWindow('1').bars([]), [])
})

test('the window grows with the chart, and is put anew when its history is another', () => {
  const window = scriptWindow('1'), all = chart(200, 1), before = all.slice(0, -2000)
  const first = window.bars(before)[0].time
  assert.equal(window.bars(all)[0].time, first)
  window.reset()
  assert.ok(window.bars(all)[0].time > first)
  // A chart that began with fewer keeps all of them.
  const short = scriptWindow('1')
  short.bars(all.slice(-9_999))
  assert.equal(short.bars(all).length, all.length)
})
