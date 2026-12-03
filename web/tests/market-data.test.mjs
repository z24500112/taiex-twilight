import {test} from 'node:test'
import assert from 'node:assert/strict'
import {marketTimeline,marketTechnicalRows,preserveMarketRange} from '../src/market-data.ts'
const bar=(start,extra={})=>({product:'TX',contract:'202611',trading_date:'2026-11-11',session:'day',start,end:new Date(Date.parse(start)+60000).toISOString(),open:10,high:12,low:9,close:11,volume:2,source:'official',missing:[],forming:false,rollover:false,revision:1,...extra})
test('minute gaps keep their actual positions and reset indicators',()=>{const rows=marketTimeline([bar('2026-11-11T00:45:00Z'),bar('2026-11-11T00:48:00Z')],'1');assert.equal(rows.length,4);assert.equal(rows[1].close,null);assert.equal(rows[2].volume,null);assert.equal(marketTechnicalRows(rows,false)[3].reset,true)})
test('normal overnight boundaries are not filled with fake K bars',()=>{const rows=marketTimeline([bar('2026-11-10T20:59:00Z',{session:'night'}),bar('2026-11-11T00:45:00Z')],'1');assert.equal(rows.length,2)})
test('refresh anchors history while latest follows; single-bar selections survive',()=>{const rows=[bar('2026-11-11T00:45:00Z'),bar('2026-11-11T00:46:00Z'),bar('2026-11-11T00:47:00Z')];assert.deepEqual(preserveMarketRange({last:rows[1].start,count:1,follow:false},rows),{start:1,count:1});assert.deepEqual(preserveMarketRange({last:rows[1].start,count:1,follow:true},rows),{start:2,count:1})})
import {technicalSeries} from '../src/technical.ts'
import {remapMarketSelection} from '../src/market-data.ts'
import {marketVolume,marketVolumeLabel} from '../src/market-data.ts'
test('future volume means stay in contracts and never inherit a different contract',()=>{const rows=Array.from({length:20},(_,i)=>bar(new Date(Date.parse('2026-11-11T00:45:00Z')+i*60000).toISOString(),{volume:i+1}));const v=technicalSeries(marketTechnicalRows(rows,false)).get(rows.at(-1).start);assert.equal(v.volume,20);assert.equal(v.volumeMean,18);assert.equal(v.volumeMean20,10.5);assert.equal(v.volumeRatio,20/18*100);rows.push(bar('2026-11-11T01:05:00Z',{contract:'202612',volume:100}));assert.equal(technicalSeries(marketTechnicalRows(rows,false)).get(rows.at(-1).start).volumeMean,null)})
test('period changes remap a fixed time or clear an unavailable selection',()=>{const rows=[bar('2026-11-11T00:45:00Z',{end:'2026-11-11T00:50:00Z'})];assert.equal(remapMarketSelection('2026-11-11T00:47:00Z',rows),rows[0].start);assert.equal(remapMarketSelection('2026-10-11T00:47:00Z',rows),null)})

test('indices use shares converted to lots, including daily fractions and genuine zero',()=>{
 assert.equal(marketVolume(bar('2026-11-11T01:00:00Z',{product:'TAIEX',volume:null,market_volume:1234567})),1234.567)
 assert.equal(marketVolume(bar('2026-11-11T01:00:00Z',{product:'TPEX',market_volume:0})),0)
 assert.equal(marketVolume(bar('2026-11-11T01:00:00Z',{product:'TAIEX'})),null)
 assert.equal(marketVolume(bar('2026-11-11T01:00:00Z')),2)
 assert.equal(marketVolumeLabel(false),'市場成交量（張）')
})
test('gap placeholders never borrow index quantities from the following bar',()=>{
 const rows=marketTimeline([bar('2026-11-11T01:00:00Z',{product:'TPEX',market_volume:1000}),bar('2026-11-11T01:02:00Z',{product:'TPEX',market_volume:9000,market_amount:80000,market_volume_source:'official'})],'1')
 assert.equal(rows[1].market_volume,null);assert.equal(rows[1].market_amount,null);assert.equal(rows[1].market_volume_source,undefined)
})
test('index volume warmup is independent of price continuity and uses lots',()=>{
 const rows=Array.from({length:25},(_,i)=>bar(new Date(Date.parse('2026-11-11T01:00:00Z')+i*60000).toISOString(),{product:'TAIEX',volume:null,market_volume:1000*(i+1),activity_missing:[]}))
 rows[10].market_volume=null;rows[10].activity_missing=['市場成交量缺少連續觀測']
 const points=technicalSeries(marketTechnicalRows(rows,false))
 assert.equal(points.get(rows[10].start).volume,null)
 assert.equal(points.get(rows[14].start).volumeMean,null)
 assert.equal(points.get(rows[15].start).volumeMean,14)
 assert.equal(points.get(rows[19].start).middle,11)
})
