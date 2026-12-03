import test from 'node:test'
import assert from 'node:assert/strict'
import {currentQuotes,taipeiDate} from '../src/realtime.ts'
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
