import {test} from 'node:test'
import assert from 'node:assert/strict'
import {navigationWindow,dragWindow,zoomWindow,horizontalDrag,brushWindow} from '../src/chart-navigation.ts'
import {minuteViewport} from '../src/intraday.ts'
import {chipReason} from '../src/chip-history.ts'

test('drag direction, threshold and boundaries retain span',()=>{
 const view={total:1500,start:600,count:100}
 assert.deepEqual(dragWindow(view,100,1000),{total:1500,start:590,count:100})
 assert.equal(dragWindow(view,-100,1000).start,610)
 assert.equal(dragWindow(view,999999,1000).start,0)
 assert.equal(dragWindow(view,-999999,1000).start,1400)
 assert.equal(horizontalDrag(6,0),false)
 assert.equal(horizontalDrag(7,1),true)
 assert.equal(horizontalDrag(7,20),false)
})
test('wheel preserves cursor anchor within one candle and clamps ten to all',()=>{
 const view={total:1500,start:600,count:126}
 for(const fraction of [0,.15,.5,.9,1]){
  const next=zoomWindow(view,fraction,-100)
  assert.ok(next.count<view.count)
  assert.ok(Math.abs(next.start+fraction*next.count-(view.start+fraction*view.count))<=.5)
  assert.ok(zoomWindow(view,fraction,100).count>view.count)
 }
 let next=view
 for(let i=0;i<50;i++)next=zoomWindow(next,.5,-100)
 assert.equal(next.count,10)
 for(let i=0;i<100;i++)next=zoomWindow(next,.5,100)
 assert.equal(next.count,1500);assert.equal(next.start,0)
 assert.deepEqual(navigationWindow(3,100,10),{total:3,start:0,count:3})
 assert.deepEqual(navigationWindow(0,100,10),{total:0,start:0,count:0})
})
test('minute viewport preserves gap edges, follows latest at fixed span and maps new intervals by time',()=>{
 const points=Array.from({length:40},(_,i)=>({start:new Date(Date.UTC(2026,10,11,1,i)).toISOString(),bar:i===15?null:{date:'2026-11-11'}}))
 const state={start:points[15].start,end:points[29].start,follow:false,count:15,interval:1}
 assert.deepEqual(minuteViewport(points,'2026-11-11',state,1,false),{start:15,count:15,total:40})
 assert.deepEqual(minuteViewport(points,'2026-11-11',{...state,follow:true},1,false),{start:25,count:15,total:40})
 const coarser=points.filter((_,i)=>i%2===0)
 assert.equal(minuteViewport(coarser,'2026-11-11',state,5,false).count,7)
 assert.equal(minuteViewport(points,'2026-11-11',state,1,true).start,15)
 const tiny=minuteViewport(points,'2026-11-11',{start:points[15].start,end:points[24].start,follow:false},1,false)
 assert.equal(points.slice(tiny.start,tiny.start+tiny.count).filter(p=>p.bar).length,9)
 assert.deepEqual(minuteViewport([],'2026-11-11',null,1,false),{start:0,count:0,total:0})
})
test('daily chip reasons distinguish missing observations, provisional day and historical shares',()=>{
 assert.equal(chipReason({status:'missing_data',missing_dates:['2026-11-09']}),'缺少 1 個交易日資料')
 assert.equal(chipReason({status:'complete',missing_dates:[]},true),'當日正式籌碼尚未公布')
 assert.equal(chipReason({status:'missing_shares',missing_dates:[]}),'缺少當日有效發行股數')
 assert.equal(chipReason({status:'not_applicable',missing_dates:[]}),'股本比例不適用')
})

 test('brush is inclusive, reversible and preserves one-bar ranges after refresh',()=>{
 const v={total:100,start:10,count:20}
 assert.deepEqual(brushWindow(v,.1,.49),{total:100,start:12,count:8})
 assert.deepEqual(brushWindow(v,.49,.1),brushWindow(v,.1,.49))
 assert.deepEqual(brushWindow(v,.12,.14),{total:100,start:12,count:1})
 assert.deepEqual(brushWindow(v,-10,10),v)
 assert.equal(navigationWindow(200,50,1).count,1)
 const points=Array.from({length:20},(_,i)=>({start:new Date(Date.UTC(2026,10,11,1,i)).toISOString(),bar:{date:'2026-11-11'}}))
 const state={start:points[10].start,end:points[10].start,count:1,interval:1,follow:false}
 assert.deepEqual(minuteViewport(points,'2026-11-11',state,1,false),{start:10,count:1,total:20})
 })
