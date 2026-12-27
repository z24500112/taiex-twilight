import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPineDataset, normalizePineTimeframe, parsePineTicker } from '../src/pine-data.ts'
import { createPineFeed, revisedHistory } from '../src/pine-feed.ts'
import { periodEnd } from '../src/pine-periods.ts'

const at = (day, clock) => Date.parse(day + 'T' + clock + ':00+08:00')
const info = { symbol: '0050', name: '台灣50', kind: 'etf', market: 'twse' }
const day = (date, open, high, low, close, volume) => ({ date, open, high, low, close, volume, market: 'twse' })
const history = [
  day('2024-03-29', 49, 52, 48, 50, 200),
  day('2024-04-01', 50, 58, 48, 57, 1000),
  day('2024-04-02', 58, 63, 56, 61, 400),
  day('2024-04-03', 61, 62, 47, 48, 300),
]
function provider({ stock = info, prices = history, minutes = [], calendar = [] } = {}) {
  const calls = []
  const read = async (path, opts) => {
    opts?.signal?.throwIfAborted()
    calls.push(path)
    if (path.startsWith('/instruments/')) return stock
    if (path.startsWith('/prices/')) return { items: prices }
    if (path.startsWith('/realtime/candles/')) return { items: minutes }
    if (path.startsWith('/pine-calendar?')) return { items: calendar }
    throw new Error('unexpected ' + path)
  }
  return { calls, read }
}

test('ticker and timeframe preserve the distinct identities of a minute, a month and a foreign exchange', async () => {
  assert.deepEqual(parsePineTicker('twse:00929'), {prefix: 'TWSE', code: '00929'})
  assert.deepEqual(parsePineTicker('twse_dly:2330'), {prefix: 'TWSE', code: '2330'})
  assert.deepEqual(parsePineTicker('00635U'), {prefix: undefined, code: '00635U'})
  assert.equal(normalizePineTimeframe('1'), '1')
  assert.equal(normalizePineTimeframe('M'), '1M')
  assert.throws(() => normalizePineTimeframe('1m'))
  assert.throws(() => parsePineTicker('NASDAQ:0050'))
  assert.throws(() => parsePineTicker('2330/../2331'))
  await assert.rejects(loadPineDataset('TPEX:0050', 'D', '2024-04-02', provider().read), /不符/)
  await assert.rejects(loadPineDataset('0050', 'D', '2024-02-30', provider().read), /截止日/)
})

test('weekly OHLCV uses only visible sessions, date-bounds all price reads and knows the scheduled holiday close', async () => {
  const { read, calls } = provider({calendar: [
    {date: '2024-04-03', open: true}, {date: '2024-04-04', open: false}, {date: '2024-04-05', open: false},
  ]})
  const partial = await loadPineDataset('TWSE:0050', 'W', '2024-04-02', read)
  const full = await loadPineDataset('0050', '1W', '2024-04-03', read)
  assert.equal(partial.bars.length, 2)
  assert.equal(partial.symbol, 'TWSE:0050')
  const last = partial.bars.at(-1)
  assert.deepEqual([last.open, last.high, last.low, last.close, last.volume], [50, 63, 48, 61, 1400])
  assert.equal(last.openTime, at('2024-04-01', '09:00'))
  assert.equal(last.closeTime, at('2024-04-03', '13:25'))
  assert.equal(last.auctionCloseTime, at('2024-04-03', '13:34') - 1)
  assert.equal(last.forming, true)
  assert.equal(full.bars.at(-1).forming, false)
  assert.equal(full.bars.at(-1).close, 48)
  assert.deepEqual(calls.filter(c => c.startsWith('/prices/')), ['/prices/0050?history=all&end=2024-04-02&volume_basis=twse_non_block', '/prices/0050?history=all&end=2024-04-03&volume_basis=twse_non_block'])
})

test('Pine uses covered non-block daily volumes before aggregating the week',async()=>{
  const prices=history.slice(1,3).map((b,i)=>({...b,non_block_volume:i?87546393:100}))
  const {read}=provider({prices})
  const daily=await loadPineDataset('0050','1D','2024-04-02',read)
  const weekly=await loadPineDataset('0050','1W','2024-04-02',read)
  assert.deepEqual(daily.bars.map(b=>b.volume),[100,87546393])
  assert.equal(weekly.bars[0].volume,87546493)
  prices[0].non_block_volume=null
  assert.equal((await loadPineDataset('0050','1D','2024-04-02',read)).bars[0].volume,null)
})

test('an all-zero suspended day contributes no candle or price low, and retains earlier gaps', async () => {
  const stopped={...day('2025-07-30','0',0,0,0,0),gap_before:true}
  const previous=day('2025-07-29',175,175.5,171,171.5,49613588)
  const resumed=day('2025-07-31',178,179,176,178,90529600)
  const prices=[resumed,stopped,previous]
  const {read}=provider({prices})
  const daily=await loadPineDataset('0050','1D','2025-07-31',read)
  assert.deepEqual(daily.bars.map(b=>[b.date,b.gapBefore]),[[previous.date,false],[resumed.date,true]])
  const weekly=await loadPineDataset('0050','1W','2025-07-31',read)
  assert.deepEqual(weekly.bars.map(b=>[b.low,b.volume,b.missing]),[[171,140143188,true]])
  const partial=provider({prices:[{...stopped,open:null,high:null,low:null,close:171.5},day('2025-07-31',178,178,178,178,0)]})
  const kept=await loadPineDataset('0050','1D','2025-07-31',partial.read)
  assert.deepEqual(kept.bars.map(b=>[b.low,b.close,b.missing]),[[null,171.5,true],[178,178,false]])
})

// TPEX:5455 around 2026-04-08, when 6,000,000 shares changed hands in a block
// and 2 in odd lots: read on TradingView's daily, weekly and monthly charts.
test('a day without a regular trade has no candle, and its odd lots and blocks no share of the week or month', async () => {
  const row=(date,open,high,low,close,volume,non_block_volume=volume)=>({...day(date,open,high,low,close,volume),market:'tpex',non_block_volume})
  const prices=[row('2026-04-01',23.8,23.8,23.8,23.8,10000),row('2026-04-07',23.8,23.8,23.4,23.4,6004001,4001),
    row('2026-04-08','0',0,0,0,6000002,2),row('2026-04-09',0,0,0,0,0),row('2026-04-10',23.8,23.8,23.8,23.8,1067),
    row('2026-04-13',24.6,24.6,24.6,24.6,20000),row('2026-04-14',0,0,0,0,451),row('2026-04-20',0,0,0,0,80),row('2026-04-22',0,0,0,0,12)]
  const calendar=['01','07','08','09','10','13','14','15','16','17','20','21','22'].map(d=>({date:'2026-04-'+d,open:true}))
  const {read}=provider({stock:{...info,symbol:'5455',market:'tpex',kind:'stock'},prices,calendar})
  const [daily,weekly,monthly]=await Promise.all(['D','W','M'].map(frame=>loadPineDataset('TPEX:5455',frame,'2026-04-22',read)))
  assert.deepEqual(daily.bars.map(b=>[b.date,b.low,b.close,b.volume,b.gapBefore]),[
    ['2026-04-01',23.8,23.8,10000,false],['2026-04-07',23.4,23.4,4001,false],['2026-04-10',23.8,23.8,1067,false],['2026-04-13',24.6,24.6,20000,false]])
  // The week of 2026-04-20 has no regular trade, so it has no candle either.
  assert.deepEqual(weekly.bars.map(b=>[b.openTime,b.open,b.high,b.low,b.close,b.volume]),[
    [at('2026-04-01','09:00'),23.8,23.8,23.8,23.8,10000],[at('2026-04-07','09:00'),23.8,23.8,23.4,23.8,5068],[at('2026-04-13','09:00'),24.6,24.6,24.6,24.6,20000]])
  assert.deepEqual(monthly.bars.map(b=>[b.low,b.close,b.volume]),[[23.4,24.6,35068]])
  // The emerging market has no opening price. A day without a trade has zeros
  // for the others (1594 on 2021-08-03), or nothing (6980 on 2023-11-22, with
  // 501 shares in odd lots), or the day before's average price as its open
  // (2941 on 2021-11-10); TradingView has a candle for none of them.
  const emerging=(date,high,low,close,volume)=>({...day(date,null,high,low,close,volume),market:'emerging'})
  const board=provider({stock:{...info,symbol:'1594',market:'emerging',kind:'stock'},calendar,prices:[emerging('2026-04-07',13.1,12.5,13.1,58653),
    emerging('2026-04-08',0,0,0,0),emerging('2026-04-09',null,null,null,501),{...emerging('2026-04-10',0,0,0,0),open:47.15,market:'tpex'},
    emerging('2026-04-13',13,13,13,7000)]})
  const [days,week]=await Promise.all(['D','W'].map(frame=>loadPineDataset('TPEX:1594',frame,'2026-04-13',board.read)))
  assert.deepEqual(days.bars.map(b=>[b.date,b.open,b.low,b.volume]),[['2026-04-07',null,12.5,58653],['2026-04-13',null,13,7000]])
  assert.deepEqual(week.bars.map(b=>[b.high,b.low,b.close,b.volume]),[[13.1,12.5,13.1,58653],[13,13,13,7000]])
  // The first day on the emerging market has every price but its open.
  const first=provider({stock:{...info,symbol:'5455',market:'tpex',kind:'stock'},prices:[row('2026-04-07',0,53,34,43,219705),row('2026-04-08',0,0,0,0,3)]})
  assert.deepEqual((await loadPineDataset('TPEX:5455','D','2026-04-08',first.read)).bars.map(b=>[b.open,b.high,b.low,b.close,b.volume]),[[0,53,34,43,219705]])
})

test('weekly and monthly clocks follow the exchange through a symbol suspension', async () => {
  const prices = [
    day('2026-11-09', 10, 15, 9, 12, 100),
    day('2026-11-10', 12, 13, 11, 12, 125),
    day('2026-11-17', 4, 6, 4, 5, 400),
    day('2026-11-20', 5, 5, 4, 4, 200),
    day('2026-11-23', 4, 6, 4, 5, 125),
  ]
  const calendar = ['02','03','04','05','06','09','10','11','12','13','16','17','18','19','20','23','24','25','26','27','30']
    .map(date=>({date:'2026-11-'+date,open:true}))
  const {read} = provider({prices,calendar})
  const [daily,weekly,monthly] = await Promise.all(['D','W','M'].map(frame=>loadPineDataset('0050',frame,'2026-11-30',read)))
  assert.deepEqual(daily.bars.map(bar=>bar.date),prices.map(bar=>bar.date))
  assert.deepEqual(weekly.bars.slice(0,2).map(bar=>[bar.openTime,bar.closeTime,bar.close,bar.volume]),[
    [at('2026-11-09','09:00'),at('2026-11-13','13:25'),12,225],
    [at('2026-11-16','09:00'),at('2026-11-20','13:25'),4,600],
  ])
  assert.equal(monthly.bars[0].openTime,at('2026-11-02','09:00'))
  assert.equal(monthly.bars[0].closeTime,at('2026-11-30','13:25'))
  assert.equal(monthly.bars[0].open,10)
  assert.equal(monthly.bars[0].volume,950)
})

test('default splits apply before aggregation, while raw and extended requests keep distinct bases',async()=>{
  const dates=['2025-06-10','2025-06-18','2025-06-19']
  const prices=[day(dates[0],184.9,188.9,184.9,188.65,31_483_080),
    day(dates[1],47.5,47.72,47.14,47.57,252_639_825),day(dates[2],47.57,48,47,48,100)]
  const factorReads=[]
  const feed=createPineFeed(dates.at(-1),async url=>{
    if(url.startsWith('/instruments/'))return {...info,pine_split_history:true}
    if(url.startsWith('/prices/'))return {items:prices}
    if(url.startsWith('/pine-calendar?'))return {items:[]}
    if(url.startsWith('/pine-adjustments/')){
      factorReads.push(new URL(url,'http://localhost').searchParams.get('mode'))
      return {items:[{date:dates[1],price:0.25,volume:4}]}
    }
    throw Error(url)
  })
  try {
    const source = {symbol:'TWSE_DLY:0050',timeframe:'1D'}
    const raw = {...source,symbol:'={"adjustment":"none","symbol":"TWSE_DLY:0050"}'}
    const last = await feed.load({...source,bars:1})
    const [regular,none,extended,month] = await Promise.all([
      feed.loadRange(source,{}),feed.loadRange(raw,{}),feed.loadRange(source,{session:'extended'}),
      feed.loadRange({...source,timeframe:'1M'},{}),
    ])
    assert.equal(last[0].close,48)
    assert.equal(regular[0].close,47.1625)
    assert.equal(regular[0].volume,125_932_320)
    assert.equal(none[0].close,188.65)
    assert.equal(none[0].volume,31_483_080)
    assert.equal(regular[0].closeTime,at(dates[0],'13:25'))
    assert.equal(extended[0].closeTime,at(dates[0],'15:00'))
    assert.equal(extended[0].close,regular[0].close)
    assert.equal(month[0].high,48)
    assert.equal(month[0].low,46.225)
    assert.equal(month[0].volume,378_572_245)
    assert.deepEqual(factorReads,['default','default','default'])
  } finally {feed.destroy()}
})

test('monthly buckets retain partial data and never invent emerging-market opening prices or volume', async () => {
  const prices = history.map(row => ({...row, open: null, market: 'emerging'}))
  prices[2].volume = null
  prices[2].gap_before = true
  const {read} = provider({stock: {...info, market: 'emerging'}, prices, calendar: [{date: '2024-04-30', open: null}]})
  const data = await loadPineDataset('TPEX:0050', 'M', '2024-04-02', read)
  const [march, april] = data.bars
  assert.equal(march.closeTime, at('2024-03-29', '15:00'))
  assert.equal(april.open, null)
  assert.equal(april.volume, null)
  assert.equal(april.closeTime, at('2024-04-30', '15:00'))
  assert.equal(april.forming, true)
  assert.equal(april.missing, true)
})

test('prefixed ticker resolves historical transfer periods without mixing tapes', async () => {
  const stock = {...info, market_periods: [{market: 'tpex', from_date: '2024-01-01', to_date: '2024-03-31'}, {market: 'twse', from_date: '2024-04-01', to_date: null}]}
  const prices = [{...history[0], market: 'tpex'}, ...history.slice(1)]
  const {read} = provider({stock, prices})
  const old = await loadPineDataset('TPEX:0050', 'D', '2024-04-03', read)
  assert.deepEqual(old.bars.map(b => b.date), ['2024-03-29'])
  const current = await loadPineDataset('TWSE:0050', 'D', '2024-04-03', read)
  assert.deepEqual(current.bars.map(b => b.date), ['2024-04-01','2024-04-02','2024-04-03'])
})

test('Vela serves the same bounded history to chart and cross-symbol ranges, then aborts on teardown', async () => {
  const {read, calls} = provider()
  const feed = createPineFeed('2024-04-02', read)
  const cfg = { symbol: '0050', timeframe: 'D' }
  const [last, ranged] = await Promise.all([
    feed.load({...cfg, bars: 1}),
    feed.loadRange(cfg, {from: at('2024-04-01', '09:00'), to: at('2024-04-02', '09:00')}),
  ])
  assert.equal(last.at(-1).close, 61)
  assert.deepEqual(ranged.map(b => b.close), [57, 61])
  assert.equal(calls.filter(c => c.startsWith('/prices/')).length, 1)
  assert.equal(feed.symbolInfo(cfg).timezone, 'Asia/Taipei')
  assert.equal(feed.symbolInfo(cfg).tickerid, 'TWSE:0050')
  assert.equal(feed.symbolInfo(cfg).session, '0900-1325')
  assert.deepEqual(await feed.loadRange(cfg, {limit: 0}), [])
  assert.deepEqual(await feed.lookupSymbolInfo('TWSE:0050'), feed.symbolInfo(cfg))
  feed.destroy()
  await assert.rejects(feed.load(cfg), {name: 'AbortError'})
})

test('secondary metadata resolves the requested exchange through the dated instrument endpoint', async () => {
  const {read, calls} = provider({stock:{symbol:'6488', name:'環球晶', market:'tpex', kind:'stock'}})
  const feed = createPineFeed('2024-04-02', read)
  const info = await feed.lookupSymbolInfo('TPEX:6488')
  assert.equal(info.tickerid, 'TPEX:6488')
  assert.equal(info.currency, 'TWD')
  assert.equal(info.timezone, 'Asia/Taipei')
  assert.equal(info.type, 'stock')
  assert.equal(info.mintick, 0.01)
  assert.deepEqual(calls, ['/instruments/6488?date=2024-04-02'])
  await assert.rejects(feed.lookupSymbolInfo('TWSE:6488'), /不符/)
  feed.destroy()
})

test('the float and total shares outstanding come from the dated instrument and only for its own market', async () => {
  const stock = {symbol:'6488', name:'環球晶', market:'tpex', kind:'stock',
    pine_shares_outstanding_total:528114000.00000006, pine_shares_outstanding_float:302251260.708}
  const {read} = provider({stock})
  const feed = createPineFeed('2026-12-04', read)
  const info = await feed.lookupSymbolInfo('TPEX:6488')
  assert.equal(info.shares_outstanding_total, 528114000.00000006)
  assert.equal(info.shares_outstanding_float, 302251260.708)
  feed.destroy()
  for (const change of [{pine_shares_outstanding_float:null}, {pine_shares_outstanding_float:0}, {kind:'etf'}]) {
    const other = createPineFeed('2026-12-04', provider({stock:{...stock, ...change}}).read)
    assert.equal((await other.lookupSymbolInfo('TPEX:6488')).shares_outstanding_float, undefined, JSON.stringify(change))
    other.destroy()
  }
})

test('issuer metadata follows the analysis date and security identity across feed lookups and chart loads', async () => {
  const stock = {symbol:'2330', name:'台積電', market:'twse', kind:'stock', listed_on:'1994-09-05'}
  const isin = 'TW0002330008'
  for (const [date, changes, known] of [
    ['2026-11-24', {}, true],
    ['2026-11-24', {isin, name:'不同顯示名稱', listed_on:null}, true],
    ['2026-11-23', {isin}, false],
    ['2026-11-24', {isin:'TW0006488000'}, false],
    ['2026-11-24', {listed_on:'2026-10-01'}, false],
    ['2026-11-24', {listed_on:null}, false],
    ['2026-11-24', {name:'不同發行人'}, false],
  ]) {
    const listing = {...stock,...changes}
    const feed = createPineFeed(date,provider({stock:listing}).read)
    try {
      const chart = {symbol:'TWSE_DLY:2330',timeframe:'1D'}
      const info = await feed.lookupSymbolInfo(chart.symbol)
      await feed.load(chart)
      assert.deepEqual(feed.symbolInfo(chart),info)
      assert.equal(info.description,known?'Taiwan Semiconductor Manufacturing Co., Ltd.':listing.name)
      assert.equal(info.sector,known?'Electronic Technology':'')
      assert.equal(info.industry,known?'Semiconductors':'')
      assert.equal(info.isin,known?isin:(listing.isin??''))
    } finally { feed.destroy() }
  }
})

test('TradingView delayed ticker loads the same TWSE candles and keeps the requested Pine identifier', async () => {
  const {read}=provider()
  const feed=createPineFeed('2024-04-02',read)
  const delayed={symbol:'TWSE_DLY:0050',timeframe:'1D'}
  const canonical={...delayed,symbol:'TWSE:0050'}
  const delayedInfo=await feed.lookupSymbolInfo(delayed.symbol)
  assert.equal(delayedInfo.tickerid,delayed.symbol)
  assert.equal(delayedInfo.prefix,'TWSE_DLY')
  assert.deepEqual(await feed.load(delayed),await feed.load(canonical))
  assert.deepEqual(feed.symbolInfo(delayed),delayedInfo)
  assert.equal(feed.symbolInfo(canonical).tickerid,canonical.symbol)
  feed.destroy()
})

test('non-native minute multiples use observed continuous-session and after-hours bars', async () => {
  const base='2024-04-02'
  const minute = (stamp, value, session='regular', tradingDate=base) => ({
    date:tradingDate, start:new Date(at(tradingDate,stamp)).toISOString(), end:new Date(at(tradingDate,stamp)+60000).toISOString(),
    open:value,high:value,low:value,close:value,volume:1,forming:false,missing:false,session,
  })
  const minutes=[minute('09:00',1),minute('09:02',3),minute('09:06',7),minute('13:23',8),minute('13:24',9),
    minute('14:30',10,'afterhours'),minute('09:00',11,'regular','2024-04-03')]
  for(const tf of ['2','3','45','120','1440']){
    const {read,calls}=provider({minutes})
    const d=await loadPineDataset('0050',tf,'2024-04-03',read)
    assert.ok(calls.at(-1).endsWith('&interval=1&include_closing_auction=false'))
    assert.deepEqual(d.bars.filter(b=>b.date==='2024-04-03').map(b=>b.openTime), [at('2024-04-03','09:00')])
    assert.deepEqual(d.bars.filter(b=>b.session==='afterhours').map(b=>[b.openTime,b.closeTime]),[[at(base,'14:30'),at(base,'14:31')]])
    const regular=d.bars.filter(b=>b.date===base && b.session==='regular')
    assert.equal(regular.at(-1).closeTime,at(base,'13:25'))
    assert.equal(regular.at(-1).close,9)
    assert.equal(regular.reduce((n,b)=>n+b.volume,0),5)
    if(tf==='3'){
      assert.deepEqual(regular.map(b=>b.openTime),['09:00','09:06','13:21','13:24'].map(t=>at(base,t)))
      assert.deepEqual(regular.map(b=>[b.open,b.close,b.volume]),[[1,3,2],[7,7,1],[8,8,1],[9,9,1]])
    }
  }
})

test('multi-day aggregation counts year-to-date trading sessions independently of an instrument suspension', async () => {
  const prices=['2025-01-03','2025-01-06','2025-01-07'].map((date,i)=>day(date,i+10,i+10,i+10,i+10,1))
  const calendar=['01','02','03','04','05','06','07','08','09'].map(n=>({date:'2025-01-'+n,open:!['01','04','05'].includes(n)}))
  const {read,calls}=provider({prices,calendar})
  const out=await loadPineDataset('0050','3D','2025-01-07',read)
  assert.deepEqual(out.bars.map(b=>[b.date,b.close,b.volume,b.forming]),[['2025-01-03',11,2,false],['2025-01-07',12,1,true]])
  assert.equal(out.bars[0].openTime,at('2025-01-02','09:00'))
  assert.equal(out.bars.at(-1).closeTime,at('2025-01-09','13:25'))
  assert.equal(calls.at(-1),'/pine-calendar?from=2025-01-01&to=2025-12-31')
  await assert.rejects(loadPineDataset('0050','3D','2025-01-07',
    provider({prices,calendar:calendar.map(day=>day.date==='2025-01-02'?{...day,open:null}:day)}).read),/交易日曆未確認/)
})

test('multi-day bars retain scheduled edges across verified historical closures and aggregate only observed quotes', async () => {
  const prices=['2025-01-02','2025-01-06','2025-01-07'].map((date,i)=>day(date,i+10,i+10,i+10,i+10,20))
  const calendar=['01','02','03','04','05','06','07'].map(n=>({date:'2025-01-'+n,
    open:['02','06','07'].includes(n),...(n==='03'?{multi_day_open:true}:{})}))
  const {read}=provider({prices,calendar})
  const out=await loadPineDataset('0050','2D','2025-01-07',read)
  assert.deepEqual(out.bars.map(b=>[b.openTime,b.closeTime,b.open,b.close,b.volume,b.forming]),[
    [at('2025-01-02','09:00'),at('2025-01-03','13:25'),10,10,20,false],
    [at('2025-01-06','09:00'),at('2025-01-07','13:25'),11,12,40,false],
  ])
})

test('multi-week and multi-month edges restart from the first full week and January respectively', async () => {
  const prices=['2024-12-30','2025-01-02','2025-01-06','2025-01-13','2025-01-20'].map((date,i)=>day(date,10+i,10+i,10+i,10+i,10))
  const {read}=provider({prices})
  const out=await loadPineDataset('0050','2W','2025-01-20',read)
  assert.deepEqual(out.bars.map(b=>[b.date,b.volume]),[['2024-12-30',20],['2025-01-06',20],['2025-01-20',10]])
  assert.equal(periodEnd('2025-01-02','W',2),'2025-01-05')
  assert.equal(periodEnd('2024-02-28','M',3),'2024-03-31')
  assert.equal(periodEnd('2024-12-03','M',5),'2024-12-31')
})

test('all four tick periods request their actual trade counts', async () => {
  for(const value of ['T','10T','100T','1000T']) {
    const data=await loadPineDataset('0050',value,'2024-04-02',async path=>{
      if(path.startsWith('/instruments/'))return info
      const q=new URL(path,'http://localhost').searchParams
      if(q.get('group')==='dates')return {items:[{date:'2024-04-02'}]}
      assert.equal(q.get('group'),'ticks')
      assert.equal(q.get('ticks'),value.slice(0,-1)||'1')
      return {items:[]}
    })
    assert.equal(data.timeframe,normalizePineTimeframe(value))
  }
  for(const value of ['2S','3T','0','1441','366D','53W','13M','1H','5m']){
    assert.throws(()=>normalizePineTimeframe(value),/週期語法無效/)
  }
})

test('seconds are fetched from the selected ticker’s recorded prints, within the request range and the analysis cutoff',async()=>{
  const calls=[],cutoff='2024-04-02', prior='2024-04-01'
  const feed=createPineFeed(cutoff,async path=>{
    calls.push(path)
    if(path.startsWith('/instruments/'))return info
    const q=new URL(path,'http://localhost').searchParams
    if(q.get('group')==='dates')return {items:[{date:prior},{date:cutoff},{date:'2024-04-03'}]}
    assert.equal(q.get('seconds'),'45')
    const date=q.get('from')
    return {items:[0,45_000].map((offset,i)=>({
      date,session:'regular',openTime:at(date,'09:00')+offset,closeTime:at(date,'09:00')+offset+45_000,
      open:i+5,high:i+5,low:i+5,close:i+5,volume:100,missing:false,forming:false,gapBefore:false,
    }))}
  })
  try {
    const bars=await feed.loadRange({symbol:'0050',timeframe:'45S'},{from:at(prior,'09:00'),to:at('2024-04-04','09:00'),limit:3})
    assert.deepEqual(bars.map(b=>b.time),[at(prior,'09:00')+45000,at(cutoff,'09:00'),at(cutoff,'09:00')+45000])
    assert.ok(calls.filter(s=>s.includes('group=seconds')).every(s=>s.includes('TWSE%3A0050')))
  } finally {feed.destroy()}
})

test('minute requests respect market sessions, source timestamps, missing volume and the cutoff', async () => {
  const regular = { date: '2024-04-02', start: '2024-04-02T09:00:00+08:00', end: '2024-04-02T09:05:00+08:00', high: 52, low: 49, open: 49, close: 50, volume: null, missing: true, forming: false, session: 'regular' }
  const after = {...regular, start: '2024-04-02T14:30:00+08:00', end: '2024-04-02T14:31:00+08:00', session: 'afterhours', close: 51}
  const { read } = provider({minutes: [regular, after, {...regular, date: '2024-04-03'}, {...regular, start: '2024-04-04T09:00:00+08:00'}]})
  const feed = createPineFeed('2024-04-02', read)
  const cfg = { symbol: '0050', timeframe: '5' }
  const bars = await feed.load(cfg)
  assert.equal(bars.length, 1)
  assert.ok(Number.isNaN(bars[0].volume))
  assert.equal(bars[0].closeTime, at('2024-04-02', '09:05'))
  assert.equal((await feed.load({...cfg, session: 'extended'})).length, 2)
  feed.destroy()
})

test('intraday history pages past the 91-day API window across a trading suspension', async()=>{
  const cutoff='2025-02-10', previous='2024-08-12'
  const seen=[]
  const feed=createPineFeed(cutoff,async path=>{
    if(path.startsWith('/instruments/'))return info
    const url=new URL(path,'http://localhost'),date=url.searchParams.get('date')
    if(url.pathname.endsWith('/date'))return {date:date>previous?previous:null}
    seen.push(date)
    const start=at(date,'09:00')
    return {items:[{date,session:'regular',start:new Date(start).toISOString(),end:new Date(start+60000).toISOString(),open:1,high:1,low:1,close:1,volume:1}]}
  })
  try {
    const bars=await feed.loadRange({symbol:'0050',timeframe:'3'},{from:at(previous,'09:00'),to:at(cutoff,'13:30')})
    assert.deepEqual(seen,[cutoff,previous])
    assert.deepEqual(bars.map(bar=>bar.time),[at(previous,'09:00'),at(cutoff,'09:00')])
  } finally {feed.destroy()}
})
test('live revisions distinguish forming ticks and a corrected or withdrawn historical bar', () => {
  const bars = [1,2,3].map((time,i) => ({openTime:time,closeTime:time+1,close:10+i,forming:i===2}))
  assert.equal(revisedHistory(bars,[...bars.slice(0,2),{...bars[2],close:18,forming:false}]),false)
  assert.equal(revisedHistory(bars,[...bars,{openTime:4}]),false)
  assert.equal(revisedHistory(bars,[bars[0],{...bars[1],close:19},bars[2]]),true)
  assert.equal(revisedHistory(bars,[bars[0],bars[2]]),true)
  assert.equal(revisedHistory(bars,bars.slice(1)),false)
  assert.equal(revisedHistory(bars,[]),true)
})

test('live tick subscription emits each execution once when prints share a millisecond', async t=>{
  const date='2024-04-02', stamp=at(date,'09:30')
  t.mock.timers.enable({apis:['Date','setInterval'],now:stamp})
  const trade=(n)=>({date,session:'regular',openTime:stamp,closeTime:stamp,firstTrade:n,lastTrade:n,
    open:n,high:n,low:n,close:n,volume:100,forming:false})
  const tape=[trade(1),trade(2)]
  const delivered=[],errors=[]
  let revisions=0
  const feed=createPineFeed(date,async path=>{
    if(path.startsWith('/instruments/'))return info
    return {items:path.includes('group=dates')?[{date}]:tape.map(b=>({...b}))}
  },undefined,error=>errors.push(error),()=>revisions++)
  try{
    feed.subscribe({symbol:'0050',timeframe:'1T'},b=>delivered.push(b.firstTrade))
    await new Promise(setImmediate)
    tape.push(trade(3))
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.deepEqual(errors,[])
    assert.deepEqual(delivered,[2,3])
    assert.equal(revisions,0)
    tape[0]={...tape[0],volume:200}
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.equal(revisions,1)
  }finally{feed.destroy()}
})

test('a new chart snapshot refreshes a cached Pine request while duplicate reads share that snapshot', async t=>{
  const date='2024-04-02',stamp=at(date,'09:30')
  t.mock.timers.enable({apis:['Date','setInterval'],now:stamp})
  const minutes=(width,volume)=>[{date,session:'regular',source:'sampled',forming:true,missing:false,
    start:new Date(stamp).toISOString(),end:new Date(stamp+width*60_000).toISOString(),
    open:100,high:100,low:100,close:100,volume}]
  let parentVolume=100,requestedVolume=10,requestReads=0
  const delivered=[],errors=[]
  const feed=createPineFeed(date,async path=>{
    if(path.startsWith('/instruments/'))return info
    const interval=new URL(path,'https://local.test').searchParams.get('interval')
    if(interval==='5')return {items:minutes(5,parentVolume)}
    assert.equal(interval,'1',path)
    requestReads++
    return {items:minutes(1,requestedVolume)}
  },undefined,error=>errors.push(error))
  const readRequested=()=>feed.loadRange({symbol:'0050',timeframe:'1'},{from:stamp,limit:1})
  let afterUpdate
  try{
    feed.subscribe({symbol:'0050',timeframe:'5'},bar=>{
      delivered.push(bar.volume)
      if(delivered.length>1)afterUpdate=Promise.all([readRequested(),readRequested()])
    })
    await new Promise(setImmediate)
    t.mock.timers.tick(9_999)
    assert.equal((await readRequested())[0].volume,10)
    requestedVolume=11
    parentVolume=101
    t.mock.timers.tick(1)
    await new Promise(setImmediate)
    assert.deepEqual(delivered,[100,101])
    assert.deepEqual((await afterUpdate).map(bars=>bars[0].volume),[11,11])
    assert.equal(requestReads,2)
    requestedVolume=12
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.deepEqual(delivered,[100,101])
    assert.deepEqual(errors,[])
  } finally {feed.destroy()}
})

test('same-stock and cross-stock lower timeframe updates wake only the scripts watching the changed data', async t=>{
  const date='2024-04-02',stamp=at(date,'09:35'),minute=60_000
  t.mock.timers.enable({apis:['Date','setInterval'],now:stamp})
  const row=(time,close,volume,forming=true,width=1)=>({date,session:'regular',source:'sampled',forming,missing:false,
    start:new Date(time).toISOString(),end:new Date(time+width*minute).toISOString(),
    open:close,high:close,low:close,close,volume})
  let volume=20,foreignVolume=25,foreignReads=0
  const errors=[],chartUpdates=[],requestUpdates=[],peerUpdates=[]
  const feed=createPineFeed(date,async path=>{
    if(path.startsWith('/instruments/0050'))return info
    if(path.startsWith('/instruments/2330'))return {...info,symbol:'2330'}
    if(new URL(path,'https://local.test').searchParams.get('interval')==='5')return {items:[row(stamp,100,20,true,5)]}
    if(path.startsWith('/realtime/candles/2330')){
      foreignReads++
      return {items:[row(stamp,50,foreignVolume)]}
    }
    return {items:[row(stamp-minute,99,15,false),row(stamp,100,volume)],server_time:new Date(Date.now()).toISOString()}
  },undefined,error=>errors.push(error))
  const market={symbol:'TWSE:0050',timeframe:'5'},range={from:stamp-minute,limit:1}
  const watching=feed.watchSeries(market,()=>requestUpdates.push(watching.fetch('TWSE_DLY:0050','2',range)))
  const peer=feed.watchSeries(market,()=>peerUpdates.push(peer.fetch('TWSE:2330','1',range)))
  try{
    feed.subscribe(market,bar=>chartUpdates.push(bar.volume))
    await new Promise(setImmediate)
    assert.equal((await watching.fetch('TWSE_DLY:0050','2',range))[0].volume,35)
    assert.equal((await peer.fetch('TWSE:2330','1',range))[0].volume,25)
    foreignVolume=30
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.equal(requestUpdates.length,0)
    assert.equal(peerUpdates.length,1)
    assert.equal((await peerUpdates[0])[0].volume,30)
    assert.equal(foreignReads,2)
    assert.deepEqual(chartUpdates,[20])

    volume=22
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.equal(requestUpdates.length,1)
    assert.equal((await requestUpdates[0])[0].volume,37)
    assert.deepEqual(chartUpdates,[20])
    assert.equal(peerUpdates.length,1)

    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.equal(requestUpdates.length,1)
    watching.stop()
    peer.stop()
    volume=24
    foreignVolume=32
    t.mock.timers.tick(10_000)
    await new Promise(setImmediate)
    assert.equal(requestUpdates.length,1)
    assert.equal(peerUpdates.length,1)
    assert.deepEqual(errors,[])
  } finally {feed.destroy()}
})

test('a live chart keeps none of the windows it no longer reads', async t=>{
  const date='2024-04-02',open=at(date,'09:00'),minute=60_000
  t.mock.timers.enable({apis:['Date'],now:open})
  const Real=Map,made=[]
  globalThis.Map=class extends Real{constructor(...given){super(...given);made.push(this)}}
  let feed
  try{
    feed=createPineFeed(date,async path=>path.startsWith('/instruments/')?info:{items:[{date,session:'regular',source:'sampled',forming:false,missing:false,
      start:new Date(open).toISOString(),end:new Date(open+minute).toISOString(),open:100,high:100,low:100,close:100,volume:1}]})
  }finally{globalThis.Map=Real}
  try{
    // A script asks for the minutes up to the chart's last bar, which moves on.
    for(let i=1;i<=200;i++){
      t.mock.timers.setTime(open+i*minute)
      await feed.loadRange({symbol:'TWSE:0050',timeframe:'1'},{from:open,to:open+i*minute})
    }
    assert.ok(Math.max(...made.map(map=>map.size))<=2,made.map(map=>map.size).join())
    // One it is still to read again within ten seconds is not asked for twice.
    const one=feed.loadRange({symbol:'TWSE:0050',timeframe:'1'},{from:open,to:open})
    t.mock.timers.tick(9_000)
    assert.deepEqual(await feed.loadRange({symbol:'TWSE:0050',timeframe:'1'},{from:open,to:open}),await one)
  }finally{feed.destroy()}
})

test('the exchange price indices read the official index series without volume or adjustments', async () => {
  const calls = []
  const index = history.map(row => ({...row, volume: null}))
  const read = async path => {
    calls.push(path)
    if (path.startsWith('/pine-index/')) return { items: index }
    if (path.startsWith('/pine-calendar?')) return { items: [
      {date: '2024-04-03', open: true}, {date: '2024-04-04', open: false}, {date: '2024-04-05', open: false}] }
    throw new Error('unexpected ' + path)
  }
  assert.deepEqual(parsePineTicker('TWSE:TAIEX'), {prefix: 'INDEX', code: 'TAIEX'})
  assert.deepEqual(parsePineTicker('twse_dly:taiex'), {prefix: 'INDEX', code: 'TAIEX'})
  assert.deepEqual(parsePineTicker('TPEX:IX0043'), {prefix: 'INDEX', code: 'TPEX'})
  const daily = await loadPineDataset('TWSE:TAIEX', '1D', '2024-04-03', read)
  assert.equal(daily.symbol, 'TWSE:TAIEX')
  assert.equal(daily.kind, 'index')
  assert.deepEqual(daily.bars.map(bar => bar.close), [50, 57, 61, 48])
  assert.equal(daily.bars[0].volume, null)
  const weekly = await loadPineDataset('TWSE:TAIEX', '1W', '2024-04-03', read)
  assert.deepEqual([weekly.bars.at(-1).open, weekly.bars.at(-1).high, weekly.bars.at(-1).low, weekly.bars.at(-1).close], [50, 63, 47, 48])
  assert.equal(calls[0], '/pine-index/TAIEX?end=2024-04-03')
  assert.ok(!calls.some(path => path.startsWith('/instruments/') || path.startsWith('/prices/')))
  await assert.rejects(loadPineDataset('TWSE:TAIEX', '5', '2024-04-03', read), /指數的日、週、月 K/)
})
