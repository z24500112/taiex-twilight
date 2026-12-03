import assert from 'node:assert/strict'
import test from 'node:test'
import {gunzipSync} from 'node:zlib'
import {loadPineDataset,parsePineTicker} from '../src/pine-data.ts'
import {createPineFeed} from '../src/pine-feed.ts'
import {loadPineEventDataset} from '../src/pine-events.ts'
import {pineTickerContext,setPineTickerCurrency} from '../src/pine-tickers.ts'
import {input,sha,verified} from './browser/pine-taiwan-market.cjs'
import {messagesFromCSV} from './browser/pine-logs.cjs'

const id='FUND:TPEX;6488;CURRENT_RATIO_FH'
const cutoff='2024-03-11'
const march9=Date.parse('2024-03-09T00:00-05:00')
const march10=Date.parse('2024-03-10T00:00-05:00')
const march11=Date.parse('2024-03-11T00:00-04:00')
const march12=Date.parse('2024-03-12T00:00-04:00')
const data={unit:'ratio',items:[{time:march9,value:2.01234567891},
  {time:march10,openTime:march10,closeTime:march11,value:1.91234567891},{time:march12,value:80}]}

test('fractional weighted shares match the native value and its residual on all captured source quarters',async()=>{
  const spec=JSON.parse(await input('pine-tv-taiwan-quarterly-precision-20261203.json'))
  const site=JSON.parse(await input('pine-site-taiwan-quarterly-source-20261203.json'))
  const queries=JSON.parse(gunzipSync(await verified(site.api))), logs=JSON.parse(gunzipSync(await verified(spec.exports)))
  const capture=spec.captures.find(c=>c.tag==='QP' && c.timeframe==='1D'), csv=logs[capture.csv_sha256]
  assert.equal(sha(csv),capture.csv_sha256)
  const cases=messagesFromCSV(csv).map(s=>s.split('|')).filter(r=>r[0]==='QPR' && r[4].includes('SHARES_OUTSTANDING'))
  assert.equal(cases.length,4)
  let fractions=0
  for(const row of cases){
    const [,exchange,code,field]=row[4].match(/^FUND:(TWSE|TPEX);([0-9]+);([A-Z_]+)_FQ$/)
    const q=queries.find(q=>q.ticker===exchange+':'+code && q.field===field)
    const actual=await loadPineEventDataset('financial',q.ticker,field,'FQ',site.through,async()=>q.body)
    const native=new Map(row[5].split(';').map(p=>{const [t,v,residual]=p.split('~');return [Number(t),[v,residual]]}))
    for(const [i,point] of q.body.items.entries()){
      if(Number.isInteger(point.value))continue
      const value=actual.items[i].value, [price,residual]=native.get(point.time)
      assert.equal(value,Number(price))
      assert.equal((value-Math.round(value)).toFixed(16),Number(residual).toFixed(16))
      assert.deepEqual({...actual.items[i],value:point.value},point)
      fractions++
    }
  }
  assert.equal(fractions,9)
})

test('quarterly financial instruments expose the names, currencies and tick sizes in the native v6 log',async()=>{
  const site=JSON.parse(await input('pine-site-taiwan-quarterly-source-20261203.json'))
  const native=JSON.parse(await verified(site.native))
  const logs=JSON.parse(gunzipSync(await verified(native.exports)))
  const capture=native.captures.find(c=>c.timeframe==='1D' && c.tag==='QH')
  const csv=logs[capture.csv_sha256]
  assert.equal(sha(csv),capture.csv_sha256)
  const replies=JSON.parse(gunzipSync(await verified(site.api)))
  const feed=createPineFeed(site.through,async path=>{
    const url=new URL(path,'http://localhost'), symbol=decodeURIComponent(url.pathname.split('/').pop())
    const query=replies.find(q=>q.ticker===symbol && q.field===url.searchParams.get('field') && q.period===url.searchParams.get('period') && q.end===url.searchParams.get('end'))
    assert.equal(query?.status,200)
    return query.body
  })
  try {
    const rows=messagesFromCSV(csv).map(m=>m.split('|'))
    assert.equal(new Set(rows.map(r=>r[4])).size,38)
    for (const row of rows) {
      const [id,kind,currency,zone,,tick,move,scale,description]=row[5].split('~')
      const info=await feed.lookupSymbolInfo(row[4])
      assert.deepEqual([info.tickerid,info.type,info.currency,info.timezone,info.mintick,info.minmove,info.pricescale,info.description],
        [id,kind,currency,zone,Number(tick),Number(move),Number(scale),description])
    }
  } finally {feed.destroy()}
})

test('financial index identifiers retain both separators and use the analysis cutoff',async()=>{
  assert.deepEqual(parsePineTicker(id.toLowerCase()),{prefix:'FUND',code:'TPEX;6488;CURRENT_RATIO_FH'})
  const converted=setPineTickerCurrency(id,'USD')
  assert.equal(pineTickerContext(converted).symbol,id)
  assert.equal(setPineTickerCurrency(converted),id)
  assert.equal(pineTickerContext(id+';standard').symbol,id)
  assert.throws(()=>pineTickerContext(id+';unknown'),/價格轉換/)
  const requests=[]
  const feed=createPineFeed(cutoff,async url=>{requests.push(url);return data})
  try{
    const info=await feed.lookupSymbolInfo(id)
    assert.equal(info.type,'index')
    assert.equal(info.timezone,'America/New_York')
    assert.equal(info.currency,'NONE')
    const range=await feed.loadRange({symbol:id,timeframe:'1D'},{from:march10,limit:1})
    assert.deepEqual(range.map(b=>[b.time,b.closeTime,b.close,b.volume]),[[march10,march11,1.91234567891,NaN]])
    assert.deepEqual(await feed.loadRange({symbol:id,timeframe:'60'},{}),[])
    assert.deepEqual([...new Set(requests)],['/pine-data/TPEX%3A6488?function=financial&field=CURRENT_RATIO&end='+cutoff+'&period=FH&source_bars=1'])
  }finally{feed.destroy()}
})

test('financial weeks and months retain New York period edges and source OHLC precision',async()=>{
  for (const [frame,start,end] of [['1W','2024-03-04T00:00-05:00','2024-03-11T00:00-04:00'],['1M','2024-03-01T00:00-05:00','2024-04-01T00:00-04:00']]) {
    const {bars}=await loadPineDataset(id,frame,cutoff,async()=>data)
    assert.deepEqual(bars.map(b=>[b.openTime,b.closeTime,b.open,b.high,b.low,b.close,b.volume]),
      [[Date.parse(start),Date.parse(end),2.01234568,2.01234568,1.91234568,1.91234568,null]])
  }
})

test('an empty filed series, a missing observation and an unverified clock are distinct',async()=>{
  const read=items=>async()=>({unit:'TWD',items})
  const code='FUND:TWSE;2317;TOTAL_EQUITY_FQ'
  assert.deepEqual((await loadPineDataset(code,'1D',cutoff,read([]))).bars,[])
  const {bars}=await loadPineDataset(code,'1D',cutoff,read([{time:march10,value:null}]))
  assert.equal(bars[0].missing,true)
  assert.equal(bars[0].close,null)
  await assert.rejects(loadPineDataset(code,'1D',cutoff,read([{time:march10+1,value:8}])),{status:422})
  await assert.rejects(loadPineDataset('FUND:TWSE;2317;','1D',cutoff,read([])),{status:404})
})
