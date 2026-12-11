import test from 'node:test'
import assert from 'node:assert/strict'
import { chartTimeline, containingBar, timeIndex, heatColor, intervals, selectedMinuteBar } from '../src/intraday.ts'
import { withLiveDay } from '../src/chart.ts'
const rows = ['09:00', '09:05', '09:10'].map((t, i) => ({ start: `2026-11-04T${t}:00+08:00`, end: `2026-11-04T09:${String((i + 1) * 5).padStart(2, '0')}:00+08:00` }))
test('time-based selection survives period changes and respects half-open buckets', () => {
  assert.equal(containingBar(rows, '2026-11-04T09:04:59+08:00'), 0)
  assert.equal(containingBar(rows, '2026-11-04T09:05:00+08:00'), 1)
  assert.equal(containingBar(rows, '2026-11-03T09:05:00+08:00'), -1)
  assert.equal(containingBar([], rows[0].start), -1)
  assert.equal(timeIndex(rows, '2026-11-04T09:07:00+08:00', true), 1)
  assert.equal(timeIndex(rows, '2026-11-04T09:07:00+08:00'), 1)
})
test('heatmap preserves neutral, missing, rise and fall; saturates only colour', () => {
  assert.notEqual(heatColor(0), heatColor(null))
  assert.notEqual(heatColor(5), heatColor(-5))
  assert.equal(heatColor(10), heatColor(20))
  // White labels keep 4.5:1 on the deepest red and green.
  const lum = c => { const [r, g, b] = c.match(/\d+/g).map(Number).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4 }); return .2126 * r + .7152 * g + .0722 * b }
  for (const n of [10, -10, 5, -5]) assert.ok(1.05 / (lum(heatColor(n)) + .05) >= 4.5, `${n} ${heatColor(n)}`)
  assert.equal(heatColor('bad'), heatColor(null))
  assert.deepEqual(intervals, [1, 5, 10, 15, 30, 60])
})
test('outages and session changes interrupt charts without invented OHLC',()=>{
  const bars=[{start:'2026-11-04T09:00:00+08:00',end:'2026-11-04T09:01:00+08:00',date:'2026-11-04',session:'regular'}, {start:'2026-11-04T09:03:00+08:00',end:'2026-11-04T09:04:00+08:00',date:'2026-11-04',session:'regular'}]
  const points=chartTimeline(bars)
  assert.equal(points.length,3);assert.equal(points[1].bar,null);assert.equal(points[2].index,1)
  // A minute the server certifies as quiet (nothing traded) does not interrupt the line;
  // an unobserved one does, and so does a new day whatever the flag says.
  const quiet=[{...bars[0]},{...bars[1],gap_before:false}]
  assert.deepEqual(chartTimeline(quiet).map(p=>p.index),[0,1])
  assert.deepEqual(chartTimeline([{...bars[0]},{...bars[1],gap_before:true}]).map(p=>p.index),[0,-1,1])
  const nextDay={start:'2026-11-05T09:00:00+08:00',end:'2026-11-05T09:01:00+08:00',date:'2026-11-05',session:'regular',gap_before:false}
  assert.deepEqual(chartTimeline([...quiet,nextDay]).map(p=>p.index),[0,1,-1,2])
})
test('live day overlay never replaces official or historical data',()=>{
  const history=[{date:'2026-11-03',close:100}],quote={trading_date:'2026-11-04',close:101,total_volume:1500}
  const live=withLiveDay(history,quote,'2026-11-04','2026-11-04')
  assert.equal(history.length,1);assert.equal(live.at(-1).provisional,true)
  assert.equal(live.at(-1).volume,1500)
  assert.equal(withLiveDay(history,quote,'2026-11-03','2026-11-04'),history)
  const official=[...history,{date:'2026-11-04',close:102}]
  assert.equal(withLiveDay(official,quote,'2026-11-04','2026-11-04'),official)
})

test('prior-day warmup does not become the current minute quote before new data arrives',()=>{
 const old={date:'2026-11-05',start:'2026-11-05T13:30:00+08:00',end:'2026-11-05T13:31:00+08:00',close:100}
 assert.equal(selectedMinuteBar([old],'2026-11-06',0,null),undefined)
 assert.equal(selectedMinuteBar([old],'2026-11-06',0,old.start),undefined)
 const current={date:'2026-11-06',start:'2026-11-06T09:00:00+08:00',end:'2026-11-06T09:01:00+08:00',close:101}
 assert.equal(selectedMinuteBar([old,current],'2026-11-06',1,null),current)
 assert.equal(selectedMinuteBar([old,current],'2026-11-06',1,'2026-11-06T09:02:00+08:00'),undefined)
 assert.equal(selectedMinuteBar([old],'2026-11-05',0,null),old)
})
