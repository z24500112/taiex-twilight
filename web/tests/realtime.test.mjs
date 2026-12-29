import test from 'node:test'
import assert from 'node:assert/strict'
import {awaitsOfficialDay,currentQuotes,taipeiDate} from '../src/realtime.ts'
test('live views require today exchange date, ignoring recently fetched previous trades',()=>{
 const rows=[
 {symbol:'new',trading_date:'2026-11-06',source_time:'2026-11-05T16:00:00Z',close:100,change_rate:0},
 {symbol:'old',trading_date:'2026-11-05',source_time:'2026-11-05T15:59:59Z',fetched_at:'2026-11-06T09:00:00+08:00'},
 {symbol:'mismatch',trading_date:'2026-11-06',source_time:'2026-11-05T15:59:59Z'},
 {symbol:'bad',trading_date:'2026-11-06',source_time:'bad'},
 {symbol:'future',trading_date:'2026-11-07',source_time:'2026-11-07T09:00:00+08:00'}]
 assert.deepEqual(currentQuotes(rows,'2026-11-06'),[rows[0]])
 assert.deepEqual(currentQuotes(rows.slice(0,1),'2026-11-07'),[])
 assert.equal(taipeiDate('2026-11-05T16:00:00Z'),'2026-11-06')
 assert.equal(currentQuotes(rows,'2026-11-06')[0].change_rate,0)
})

test('a stock reads today from the live feed between the close and its official prices',()=>{
 const closed={open:false,closed:true,date:'2026-12-29'},today='2026-12-29',before='2026-12-28'
 const quote={trading_date:today,source_time:'2026-12-29T13:30:00+08:00',close:1500}
 assert.equal(awaitsOfficialDay(closed,before,today,[quote]),true)
 // Quotes that are still being read do not send the page to yesterday first.
 assert.equal(awaitsOfficialDay(closed,before,today,undefined),true)
 // The official prices are in: the day is theirs.
 assert.equal(awaitsOfficialDay(closed,today,today,[quote]),false)
 // In the session the minute view alone reads today, as before.
 assert.equal(awaitsOfficialDay({open:true,closed:false,date:today},before,today,[quote]),false)
 assert.equal(awaitsOfficialDay({open:false,date:today},before,today,[quote]),false)
 // No trade today, or yesterday's quote: the last official day stays.
 assert.equal(awaitsOfficialDay(closed,before,today,[]),false)
 assert.equal(awaitsOfficialDay(closed,before,today,[{...quote,close:null}]),false)
 assert.equal(awaitsOfficialDay(closed,before,today,[{...quote,trading_date:before,source_time:'2026-12-28T13:30:00+08:00'}]),false)
 // Past midnight the answer read before it no longer speaks of today.
 assert.equal(awaitsOfficialDay(closed,before,'2026-12-30',[quote]),false)
 assert.equal(awaitsOfficialDay(null,before,today,[quote]),false)
 assert.equal(awaitsOfficialDay(closed,'',today,[quote]),false)
})
