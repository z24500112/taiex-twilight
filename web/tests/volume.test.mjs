import {test} from 'node:test'
import assert from 'node:assert/strict'
import {volumeSeries,volumeRatioMax} from '../src/volume.ts'
import {minuteTechnicalBars} from '../src/technical.ts'
import {intradayLayout} from '../src/intraday-layout.ts'
import fs from 'node:fs'
const bars=volumes=>volumes.map((volume,i)=>({key:String(i),volume}))
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`)

test('Go research and chart share inclusive volume parity fixtures',()=>{
 const cases=JSON.parse(fs.readFileSync(new URL('../../testdata/research-volume-parity.json',import.meta.url),'utf8'))
 for(const c of cases){
  const series=volumeSeries(c.rows)
  for(const [key,expected] of Object.entries(c.checks))for(const [field,value] of Object.entries(expected)){
   const actual=series.get(key)[field]
   if(value==null)assert.equal(actual,null,`${c.name} ${key} ${field}`)
   else close(actual,value)
  }
 }
})

test('inclusive 5/20 volume averages use all history; visible slicing cannot restart warmup',()=>{
 const points=volumeSeries(bars(Array.from({length:24},(_,i)=>(i+1)*1000)))
 assert.equal(points.get('3').volumeMean,null);assert.equal(points.get('18').volumeMean20,null)
 close(points.get('19').volumeMean,18000);close(points.get('19').volumeMean20,10500)
 const visible=[...points.values()].slice(19);close(visible[0].volumeRatio,20000/18000*100)
 close(visible[4].volumeMean,22000);close(visible[4].volumeMean20,14500)
 assert.ok(volumeRatioMax([null,100,450])>450);assert.ok(volumeRatioMax([])>100)
})
test('volume colours compare only adjacent observations, including zero and invalid gaps',()=>{
 const points=volumeSeries(bars([10,20,5,5,0,0,null,100,NaN,-1,300]))
 assert.deepEqual([...points.values()].map(p=>p.volumeTone),['flat','up','down','flat','down','flat','flat','flat','flat','flat','flat'])
 assert.equal(points.get('0').volumeComparisonReason,'前一根成交量資料不足')
 assert.equal(points.get('5').volumeComparisonReason,'');assert.equal(points.get('7').volumeMean,null)
 const zeros=volumeSeries(bars(Array(20).fill(0))).get('19')
 assert.equal(zeros.volumeMean,0);assert.equal(zeros.volumeMean20,0);assert.equal(zeros.volumeRatio,null);assert.equal(zeros.volumeReason,'五期平均成交量為零')
})
test('3324 volume decreases on Nov11 despite a rising price; raw precision retained',()=>{
 // Verified official 20-day total / five-day total; remaining volumes are fixture allocation.
 const first15=(84666028-24373056)/15,first3=(24373056-6637379-4738496)/3
 const input=bars([...Array(15).fill(first15),...Array(3).fill(first3),6637379,4738496])
 const point=volumeSeries(input).get('19')
 assert.equal(point.volumeTone,'down');close(point.volumeMean/1000,4874.6112);close(point.volumeMean20/1000,4233.3014)
 close(point.volumeRatio,4738496/4874611.2*100);assert.equal(point.volumeRatio.toFixed(2),'97.21')
})
test('overnight minute warmup survives; sessions and explicit gaps stay separate in all six intervals',()=>{
 for(const interval of [1,5,10,15,30,60]){
  const input=Array.from({length:25},(_,i)=>({start:`2026-11-${i<20?'10':'11'}T${String(i).padStart(2,'0')}:00:00+08:00`,date:i<20?'2026-11-10':'2026-11-11',session:'regular',volume:1000+i*100,close:10,high:11,low:9,gap_before:false,source:'official'}))
  input[21].session='afterhours';input[23].missing=true
  const p=volumeSeries(minuteTechnicalBars(input))
  assert.equal(p.get(input[20].start).volumeMean20,2050,`${interval} minute`)
  assert.equal(p.get(input[21].start).volumeMean,null);assert.equal(p.get(input[22].start).volumeTone,'up')
  assert.equal(p.get(input[23].start).volume,null);assert.equal(p.get(input[24].start).volumeTone,'flat')
 }
})
test('sampled and unfinished bars are labelled; replacing official history rebuilds values',()=>{
 const input=bars(Array(22).fill(100));input[20]={...input[20],volume:500,estimated:true,forming:true}
 const first=volumeSeries(input);assert.equal(first.get('20').volumeEstimated,true);close(first.get('20').volumeRatio,500/180*100)
 assert.equal(first.get('21').volumeMean,100);assert.equal(first.get('21').volumeEstimated,false)
 input[20]={...input[20],volume:200,estimated:false,forming:false};const revised=volumeSeries(input)
 assert.equal(revised.get('21').volumeMean,120);assert.equal(revised.get('21').volumeTone,'down')
})
test('percentage bounds are shared by main/volume grids; hiding volume leaves no orphan plot',()=>{
 const a=intradayLayout(false,true,true,150,140),b=intradayLayout(false,false,true,150,140)
 assert.equal(a.priceTop,b.priceTop);assert.equal(a.priceHeight,b.priceHeight);assert.ok(a.left>b.left)
 assert.ok(a.volumeTop>=a.volumeReadoutTop+140);assert.ok(a.height>=a.volumeTop+a.volumeHeight)
 assert.equal(intradayLayout(false,true,false).volumeHeight,0)
 assert.deepEqual(intradayLayout(true,true,false),intradayLayout(true,false,true))
})
