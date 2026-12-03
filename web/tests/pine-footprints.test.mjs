import assert from 'node:assert/strict'
import test from 'node:test'
import { matchTapeToBars, footprintSource, intrabarFootprints } from '../src/pine-footprints.ts'

const date = '2026-01-05'
const time = Date.parse(date+'T09:00:00+08:00')
const bar = (i, volume) => ({time:time+i*60000,closeTime:time+(i+1)*60000,volume})
const row = (i,price,buy,sell,unknown=0) => ({date,minute:540+i,price,buy,sell,unknown})
test('footprint levels preserve total volume and bar boundaries; unclassified and partial tapes are unavailable', () => {
  const bars=[bar(0,5),bar(1,10),bar(2,2),bar(3,6)]
  const items=[row(0,20,1,1),row(0,22,3,0),row(1,23,9,0),row(2,20,1,0,1),row(3,21,0,6)]
  assert.deepEqual(matchTapeToBars(bars,items),[
    {openTime:time,levels:[{price:20,buyVolume:1,sellVolume:1},{price:22,buyVolume:3,sellVolume:0}]},
    {openTime:time+3*60000,levels:[{price:21,buyVolume:0,sellVolume:6}]},
  ])
})

test('daily footprints keep continuous-session volume, the flat boundary, and rounding remainder', async () => {
  const symbol='TWSE_DLY:2317'
  const candle=(i,v,o,l,h,c)=>({...bar(i,v),open:o,low:l,high:h,close:c})
  const bars=[candle(0,5,20,20,21.5,21),candle(1,7,21,21,21,21),candle(2,3,21,20.5,21,20.5)]
  const parent={...bars[0],closeTime:bars[2].closeTime,volume:90,high:25}
  const lookup=footprintSource(date,{
    loadRange:async(config,range)=>{
      assert.equal(config.symbol,symbol)
      if(config.timeframe==='1D')return [parent]
      assert.equal(config.timeframe,'1')
      assert.equal(range.to,parent.closeTime-1)
      return bars
    },
    lookupSymbolInfo:async tickerid=>({tickerid,mintick:0.5}),
  },assert.fail,new AbortController().signal)
  assert.deepEqual(await lookup(symbol,'1D',{}),[{openTime:time,levels:[
    {price:20,buyVolume:2,sellVolume:0},
    {price:20.5,buyVolume:9,sellVolume:3},
    {price:21,buyVolume:1,sellVolume:0},
  ]}])
})

test('weekly and monthly footprints use hourly source bars within the cutoff', async () => {
  for(const timeframe of ['1W','1M']){
    const parent={...bar(0,150),forming:true,closeTime:time+6*86400000}
    const hour={...bar(0,6),open:20,low:20,close:21,high:21}
    const lookup=footprintSource(date,{
      loadRange:async(config,range)=>{
        if(config.timeframe===timeframe)return [parent]
        assert.equal(config.timeframe,'60')
        assert.equal(range.to,Date.parse(date+'T23:59:59.999+08:00'))
        return [hour]
      },lookupSymbolInfo:async tickerid=>({tickerid,mintick:1}),
    },assert.fail,new AbortController().signal)
    assert.deepEqual(await lookup('TPEX:6488',timeframe,{}),[{openTime:time,levels:[{price:20,buyVolume:6,sellVolume:0}]}])
  }
})

test('opening flats inherit the preceding direction and partial or missing intervals remain unavailable',()=>{
  const flat={...bar(0,6),open:20,low:20,high:20,close:20}
  assert.deepEqual(intrabarFootprints([flat],[flat],1),[])
  const preceding={...flat,time:time-60000,closeTime:time,open:21,high:21}
  assert.deepEqual(intrabarFootprints([flat],[flat],1,[preceding]),[
    {openTime:time,levels:[{price:19,buyVolume:0,sellVolume:6}]},
  ])
  assert.deepEqual(intrabarFootprints([flat],[{...flat,missing:true}],1,[preceding]),[])
  assert.deepEqual(intrabarFootprints([{...flat,closeTime:flat.closeTime+1}],[flat],1,[preceding]),[])
})

test('a wider price row rounds each intrabar once after weighting its overlap',()=>{
  const candle={...bar(0,11),open:1,low:1,high:6,close:6}
  const levels=intrabarFootprints([candle],[candle],1,[],3)[0].levels
  assert.deepEqual(levels,[{price:0,buyVolume:4,sellVolume:0},{price:3,buyVolume:7,sellVolume:0}])
  const other={...candle,volume:8}
  const narrow=intrabarFootprints([other],[other],1)[0].levels
  const wide=intrabarFootprints([other],[other],1,[],3)[0].levels
  assert.equal(narrow.filter(l=>l.price<3).reduce((s,l)=>s+l.buyVolume,0),4)
  assert.deepEqual(wide,[{price:0,buyVolume:3,sellVolume:0},{price:3,buyVolume:5,sellVolume:0}])
})

test('intraday bars use the available minute feed after an unavailable second feed',async()=>{
  const child={...bar(0,6),open:20,low:20,high:21,close:21}
  const parent={...child,closeTime:child.closeTime+1,forming:true}
  const calls=[]
  const lookup=footprintSource(date,{
    loadRange:async({timeframe})=>{
      calls.push(timeframe)
      if(timeframe==='5')return [parent]
      if(timeframe==='1S')throw Object.assign(Error('no second bars'),{name:'DataUnavailableError'})
      return [child]
    },lookupSymbolInfo:async tickerid=>({tickerid,mintick:1}),
  },assert.fail,new AbortController().signal)
  assert.deepEqual(await lookup('TWSE_DLY:2330','5',{}),[{openTime:time,levels:[{price:20,buyVolume:6,sellVolume:0}]}])
  assert.deepEqual(calls,['5','1S','1'])
})

test('second and tick footprints use intrabar timestamps and skip ambiguous tick groups',async()=>{
  for(const [tf,group] of [['5S','levels'],['10T','prints']]) {
    const bars=[{time,closeTime:time+5000,volume:3},{time:time+5000,closeTime:time+10000,volume:4}]
    const lookup=footprintSource(date,{loadRange:async()=>bars,lookupSymbolInfo:async tickerid=>({tickerid})},async path=>{
      const url=new URL(path,'http://localhost')
      assert.equal(decodeURIComponent(url.pathname),'/pine-tape/TWSE:2330')
      const params=url.searchParams
      if(params.get('group')==='dates')return {items:[{date}]}
      assert.equal(params.get('group'),group)
      assert.equal(params.get('seconds'),group==='levels'?'5':null)
      return {items:[
        {date,time,price:10,buy:3,sell:0,unknown:0,ambiguous:tf==='10T'},
        {date,time:time+5000,price:11,buy:0,sell:4,unknown:0},
      ]}
    },new AbortController().signal)
    const last={openTime:time+5000,levels:[{price:11,buyVolume:0,sellVolume:4}]}
    assert.deepEqual(await lookup('TWSE_DLY:2330',tf,{}),tf==='10T'?[last]:[{openTime:time,levels:[{price:10,buyVolume:3,sellVolume:0}]},last])
  }
})
