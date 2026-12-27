import {test} from 'node:test'
import assert from 'node:assert/strict'
import {technicalSeries,dailyTechnicalBars,defaultTechnical,minuteTechnicalBars,validTechnicalSettings,technicalAverage} from '../src/technical.ts'
import {candleAverages} from '../src/chart.ts'
const rows=(values)=>values.map((close,i)=>({key:String(i),close,high:close+1,low:close-1}))
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,`${a} != ${b}`)
test('Bollinger uses population deviation and nearest-rank including current width',()=>{
 const p={...defaultTechnical,bollPeriod:3,squeezeLookback:2,squeezePercentile:50}
 const result=technicalSeries(rows([2,3,4,4]),p)
 assert.equal(result.get('1').middle,null)
 close(result.get('2').middle,3);close(result.get('2').upper,3+2*Math.sqrt(2/3));assert.equal(result.get('2').squeeze,null)
 assert.equal(result.get('3').squeeze,true);assert.equal(result.get('3').threshold,result.get('3').bandwidth)
 const flat=technicalSeries(rows(Array(139).fill(100)))
 assert.equal(flat.get('137').squeeze,null);assert.equal(flat.get('138').squeeze,true);assert.equal(flat.get('138').bandwidth,0)
})
test('KD starts at 50, smooths recursively and handles flat ranges',()=>{
 const p={...defaultTechnical,kdPeriod:3}
 const r=technicalSeries(rows([2,3,4,5]),p);assert.equal(r.get('1').k,null);assert.equal(r.get('1').rsv,null)
 close(r.get('2').rsv,75);close(r.get('3').rsv,75)
 close(r.get('2').k,50*2/3+75/3);close(r.get('2').d,50*2/3+r.get('2').k/3)
 const flat=technicalSeries(Array.from({length:9},(_,i)=>({key:String(i),close:10,high:10,low:10})))
 assert.equal(flat.get('8').k,50);assert.equal(flat.get('8').d,50);assert.equal(flat.get('8').rsv,50)
})

test('RSV uses configured inclusive window, endpoints, gaps and separate minute sessions',()=>{
 const input=[{key:'a',close:10,high:20,low:10},{key:'b',close:20,high:20,low:10},{key:'c',close:10,high:20,low:10}]
 const r=technicalSeries(input,{...defaultTechnical,kdPeriod:2})
 assert.equal(r.get('a').rsv,null);assert.equal(r.get('b').rsv,100);assert.equal(r.get('c').rsv,0)
 assert.equal(technicalSeries(input,{...defaultTechnical,kdPeriod:3}).get('b').rsv,null)
 close(r.get('b').k,50+50/3);close(r.get('c').k,(50+50/3)*2/3)
 const gap=[...input,{...input[0],key:'gap',reset:true},{...input[1],key:'next'}]
 const after=technicalSeries(gap,{...defaultTechnical,kdPeriod:2})
 assert.equal(after.get('gap').rsv,null);assert.equal(after.get('next').rsv,100)
 const invalid=technicalSeries([...input,{key:'bad',close:null,high:null,low:null},{...input[1],key:'next'}],{...defaultTechnical,kdPeriod:2})
 assert.equal(invalid.get('bad').rsv,null);assert.equal(invalid.get('next').rsv,null)
 const skip=technicalSeries([...input,{...input[0],key:'skip',skip:true},{...input[1],key:'next'}],{...defaultTechnical,kdPeriod:2})
 assert.equal(skip.get('skip').rsv,null);assert.equal(skip.get('next').rsv,100)
 const minute=technicalSeries([{...input[0],session:'regular'},{...input[1],session:'afterhours'},{...input[2],session:'regular',forming:true,estimated:true}],{...defaultTechnical,kdPeriod:2})
 assert.equal(minute.get('b').rsv,null);assert.equal(minute.get('c').rsv,0);assert.equal(minute.get('c').forming,true);assert.equal(minute.get('c').estimated,true)
})
test('MACD uses SMA seeds, EMA smoothing, and undoubled histogram',()=>{
 const p={...defaultTechnical,macdFast:2,macdSlow:3,macdSignal:2}
 const r=technicalSeries(rows([2,4,8,16,32]),p)
 assert.equal(r.get('1').dif,null);close(r.get('2').dif,(3+2/3*(8-3))-14/3)
 assert.equal(r.get('2').signal,null);close(r.get('3').signal,(r.get('2').dif+r.get('3').dif)/2)
 close(r.get('4').osc,r.get('4').dif-r.get('4').signal)
})
test('gaps reset warmup; verified no trades skip without introducing a zero price',()=>{
 const input=rows(Array(30).fill(10));input[20]={...input[20],close:0,high:0,low:0,skip:true}
 let r=technicalSeries(input);assert.equal(r.get('20').middle,null);assert.equal(r.get('21').middle,10)
 input[20]={...input[20],skip:false};r=technicalSeries(input);assert.equal(r.get('29').middle,null)
 input[20]={...input[20],close:10,high:11,low:9,reset:true};r=technicalSeries(input);assert.equal(r.get('29').middle,null)
})
test('minute overnight continuity, gaps and afterhours stay distinct',()=>{
 const bar=(start,end,date,session='regular',missing=false)=>({start,end,date,session,close:10,high:11,low:9,source:'official',missing})
 const input=[bar('2026-11-04T13:30:00+08:00','2026-11-04T13:31:00+08:00','2026-11-04'),bar('2026-11-05T09:00:00+08:00','2026-11-05T09:01:00+08:00','2026-11-05'),bar('2026-11-05T09:03:00+08:00','2026-11-05T09:04:00+08:00','2026-11-05'),bar('2026-11-05T14:30:00+08:00','2026-11-05T14:31:00+08:00','2026-11-05','afterhours')]
 const normalized=minuteTechnicalBars(input);assert.equal(normalized[1].reset,false);assert.equal(normalized[2].reset,true)
 const r=technicalSeries(normalized,{...defaultTechnical,bollPeriod:2});assert.equal(r.get(input[1].start).middle,10);assert.equal(r.get(input[2].start).middle,null);assert.equal(r.get(input[3].start).middle,null)
})
test('invalid parameters and source correction cannot retain stale indicator output',()=>{
 assert.equal(validTechnicalSettings({...defaultTechnical,macdFast:27}),false)
 const input=rows(Array(140).fill(10));const first=technicalSeries(input);input[139].close=11;input[139].high=12
 const revised=technicalSeries(input);assert.notEqual(first.get('139').upper,revised.get('139').upper)
 assert.equal(technicalSeries(input,{...defaultTechnical,bollPeriod:0}).get('139').upper,null)
})

test('minute MA warmup uses separate sessions and resets all six intervals after an unobserved day',()=>{
 for(const interval of [1,5,10,15,30,60]){
  const source=Array.from({length:25},(_,i)=>({start:`key${i}`,end:`end${i}`,date:'2026-11-04',session:'regular',close:10,high:11,low:9,source:'official',missing:false}))
  source[20]={...source[20],session:'afterhours',close:20,high:21,low:19}
  source[23]={...source[23],date:'2026-11-05',gap_before:true}
  const bars=minuteTechnicalBars(source),ma=technicalAverage(bars,20),tech=technicalSeries(bars)
  assert.equal(ma.get('key19'),10);assert.equal(ma.get('key20'),null);assert.equal(ma.get('key21'),10)
  assert.equal(ma.get('key23'),null);assert.equal(tech.get('key23').middle,null,`interval ${interval}`)
 }
})

test('official scheduled auction gap preserves indicator warmup when backend confirms continuity',()=>{
 const source=Array.from({length:21},(_,i)=>({start:new Date(Date.UTC(2026,10,5,5,4+i)).toISOString(),end:new Date(Date.UTC(2026,10,5,5,5+i)).toISOString(),date:'2026-11-05',session:'regular',close:100,high:101,low:99,source:'official',missing:false,gap_before:false}))
 source.push({...source[20],start:'2026-11-05T05:30:00.000Z',end:'2026-11-05T05:31:00.000Z'})
 assert.equal(technicalSeries(minuteTechnicalBars(source)).get(source[21].start).middle,100)
 source[21].gap_before=true
 assert.equal(technicalSeries(minuteTechnicalBars(source)).get(source[21].start).middle,null)
})

test('chart volume uses five periods including current, distinct from research volume ratio',()=>{
 const input=rows(Array(23).fill(100)).map((r,i)=>({...r,volume:i===20?2000:1000}))
 const r=technicalSeries(input)
 assert.equal(r.get('3').volumeRatio,null);close(r.get('4').volumeRatio,100)
 close(r.get('20').volumeRatio,2000/1200*100);close(r.get('20').volumeMean,1200)
 close(r.get('21').volumeRatio,1000/1200*100)
 close(technicalSeries(input,{...defaultTechnical,volumePeriod:200}).get('20').volumeRatio,2000/1200*100)
 input[19].volume=null;assert.equal(technicalSeries(input).get('20').volumeRatio,null)
 const zero=input.map(r=>({...r,volume:0}));assert.equal(technicalSeries(zero).get('20').volumeReason,'五期平均成交量為零')
 input[19].volume=0;close(technicalSeries(input).get('20').volumeMean,1000)
 input[19].volume=1000;input[20].forming=true;input[20].estimated=true
 const forming=technicalSeries(input);close(forming.get('20').volumeRatio,2000/1200*100);close(forming.get('21').volumeRatio,100)
 assert.equal(forming.get('20').forming,true);assert.equal(forming.get('20').estimated,true)
 input[20].reset=true;assert.equal(technicalSeries(input).get('20').volumeRatio,null)
 const separate=input.slice(0,7).map((r,i)=>({...r,session:i===4?'afterhours':'regular',skip:i===2,volume:i===2?0:1000,close:i===2?0:r.close}))
 const split=technicalSeries(separate);assert.equal(split.get('4').volumeMean,null);close(split.get('5').volumeMean,800)
})

test('a day of odd lots only is passed over: the indicators of the other days are those without it', () => {
  const rows = Array.from({length:200}, (_, i) => {
    const close = 100 + 5 * Math.sin(i / 6)
    return {date:new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), open:close, high:close + 1, low:close - 1, close, volume:2e6, change:0}
  })
  const zero = {open:0, high:0, low:0, close:0}
  const odd = rows.map((row, i) => i === 100 ? {...row, ...zero, volume:450} : row)
  const without = rows.filter((_, i) => i !== 100)
  const got = technicalSeries(dailyTechnicalBars(odd)), want = technicalSeries(dailyTechnicalBars(without))
  for (const {date} of without) for (const key of ['middle','upper','lower','bandwidth','threshold','squeeze','rsv','k','d','dif','signal','osc','horn'])
    assert.equal(got.get(date)[key], want.get(date)[key], `${date} ${key}`)
  assert.equal(got.get(odd[100].date).middle, null)
  for (const period of [5, 20, 60]) {
    const averages = candleAverages(odd, period), expected = candleAverages(without, period)
    for (const {date} of without) assert.equal(averages.get(date), expected.get(date))
    assert.equal(averages.get(odd[100].date), null)
  }
  // A price of 0 without a volume that nothing confirms, or a missing price, is still a gap.
  for (const day of [{...zero, volume:0}, {open:null, high:null, low:null, close:null, volume:450}]) {
    const gap = rows.map((row, i) => i === 100 ? {...row, ...day} : row)
    assert.equal(candleAverages(gap, 20).get(rows[119].date), null)
    assert.equal(technicalSeries(dailyTechnicalBars(gap)).get(rows[119].date).middle, null)
  }
})
