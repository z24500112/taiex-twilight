const path=require('node:path')
const {readFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const {build}=require('esbuild')
const assert=require('node:assert/strict')
const {replayInputs}=require('./pine-test-browser.cjs')

const hashRateSource='https://api.blockchain.info/charts/hash-rate?timespan=96days&start=2024-01-01&format=json&sampled=false'
const hashRateSHA='d376f9717acc89d178a6645964a3cd3f8c1e906ec87900a9de23c383dbda3c61'
const minute=60_000,calendarDay=86_400_000

// The corpus uses a synthetic session every calendar day. Preserve the
// original 96 daily OHLCV bars exactly while supplying actual intrabars.
function intrabars(day) {
  const segments=[day.open,day.low,day.high,day.close]
  const quote=i=>i===18?day.close:segments[Math.floor(i/6)] +
    (segments[Math.floor(i/6)+1]-segments[Math.floor(i/6)])*(i%6)/6
  return Array.from({length:18},(_,i)=>{
    const open=quote(i),close=quote(i+1),openTime=day.openTime+i*15*minute
    return {...day,openTime,closeTime:openTime+15*minute,open,close,high:Math.max(open,close),low:Math.min(open,close),
      volume:Math.floor((i+1)*day.volume/18)-Math.floor(i*day.volume/18)}
  })
}

async function oldSourceMarket(bars,{symbol,symbolInfo}) {
  // Use the exact site's period/session boundaries and non-standard chart
  // transform without requiring Node's optional TypeScript loader.
  const {outputFiles}=await build({stdin:{contents:`export {aggregateDaily,aggregateMinuteBars,periodEnd} from './pine-periods.ts';
    export {atrBoxSize,heikinAshi,pnfTicker,priceColumns,renkoTicker,traditionalRenko} from './pine-tickers.ts'`,resolveDir:path.resolve(__dirname,'../../src')},
    bundle:true,platform:'node',format:'esm',write:false})
  const {aggregateDaily,aggregateMinuteBars,periodEnd,atrBoxSize,heikinAshi,pnfTicker,priceColumns,renkoTicker,traditionalRenko}=
    await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
  const days=bars.map(b=>({...b,date:new Date(b.time).toISOString().slice(0,10),openTime:b.time,session:'regular',forming:false,missing:false,gapBefore:false}))
  const cutoff=days.at(-1).date,calendar=days.map(b=>({date:b.date,open:true}))
  const candles=days.flatMap(intrabars)
  const feeds=[]
  function dataset(ticker,timeframe,rows){
    return {symbol:ticker,timeframe,bars:rows.map(({openTime,closeTime,open,high,low,close,volume,forming,syntheticIndex})=>
      ({time:openTime,closeTime,open,high,low,close,volume,forming,...(syntheticIndex!==undefined&&{syntheticIndex})}))}
  }
  const add=(...args)=>feeds.push(dataset(...args))
  const fold=(rows,endOf)=>aggregateDaily(rows,endOf,cutoff,calendar,'twse')
  const roundTrip=fold(candles,date=>date)
  for(const [i,b] of roundTrip.entries())for(const key of ['openTime','closeTime','open','high','low','close','volume'])assert.equal(b[key],days[i][key],key)
  for(const minutes of [15,30,60,180,240])add(symbol,String(minutes),aggregateMinuteBars(candles,minutes,()=>'twse',Infinity))
  for(const [unit,count] of [['W',1],['M',1],['M',12]])add(symbol,count+unit,fold(days,date=>periodEnd(date,unit,count)))
  add(symbol,'1D',days)
  add('heikinashi:'+symbol,'1D',heikinAshi(days))
  const atrFeeds=[]
  const addATR=(ticker,rows)=>{
    for(const timeframe of ['D','1D'])
      atrFeeds.push({...dataset(ticker,timeframe,rows),symbolInfo:{...symbolInfo,tickerid:ticker}})
  }
  for(const length of [10,14]){
    const size=atrBoxSize(days,length,0.01)
    assert.ok(Number.isFinite(size)&&size>0)
    const renko=traditionalRenko(days,size,false)
    assert.ok(renko.length>0)
    addATR(renkoTicker(symbol,'ATR',length,false,'Close'),renko)
    if(length===14){
      const columns=priceColumns(days,{chart:'pointfigure',source:'hl',size,reversal:3})
      assert.ok(columns.length>1)
      addATR(pnfTicker(symbol,'hl','ATR',14,3),columns)
    }
  }
  const raw=await readFile(path.join(replayInputs,'pine-corpus-hashrate.json'))
  assert.equal(createHash('sha256').update(raw).digest('hex'),hashRateSHA)
  const data=JSON.parse(raw)
  assert.equal(data.unit,'Hash Rate TH/s')
  assert.equal(data.period,'day')
  const dailyRates=data.values.filter(p=>p.x*1000<=days.at(-1).closeTime).map(({x,y})=>{
    assert.ok(Number.isFinite(y) && y>0)
    return {openTime:x*1000,closeTime:x*1000+calendarDay,open:y,high:y,low:y,close:y,volume:null,forming:false}
  })
  add('QUANDL:BCHAIN/HRATE','1D',dailyRates)
  return {feeds,atrFeeds,description:{intraday:'18 synthetic 15-minute observations per session reconcile to the original daily OHLCV. Larger periods and Heikin-Ashi use the site transforms.',
    atr:'Renko 10 and 14 and Point and Figure 14 use the same 96 synthetic daily candles and the site transforms.',
    hashRate:{symbol:'QUANDL:BCHAIN/HRATE',source:hashRateSource,sha256:hashRateSHA,unit:data.unit,observations:dailyRates.length,
      availability:'Archived daily observations aligned at UTC day end for execution testing. Historical publication timestamps were not supplied.'}}}
}

module.exports={oldSourceMarket}
