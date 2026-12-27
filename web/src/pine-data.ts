import { finiteNumber, withLiveDay, type CandleRow, type PriceHistoryResponse } from './chart.ts'
import type { MinuteBar } from './intraday.ts'
import { taipeiDate } from './realtime.ts'
import { taiwanPineTickerPattern } from './pine-tickers.ts'
import { pineIssuerProfile } from './pine-issuer-profiles.ts'
import { pineCategorySector } from './pine-sectors.ts'
import { financialBars, financialTicker, loadFinancialSource } from './pine-financial-source.ts'
import { aggregateDaily, aggregateMinuteBars, calendarPeriodSpans, parsePineTimeframe, periodEnd, sessionOpen, sessionClose, tradingDaySpans, type PineTimeframe, type SessionDate } from './pine-periods.ts'

export const pineTimeframes = ['1', '5', '10', '15', '30', '60', '1D', '1W', '1M'] as const
export type { PineTimeframe } from './pine-periods.ts'
export type PineRead = <T>(path: string, options?: RequestInit) => Promise<T>
export type PineAdjustment = 'none' | 'splits' | 'dividends'
export interface PineWindow { from?:number; to?:number; limit?:number; session?:string; adjustment?:PineAdjustment }
export interface PineBar {
  date: string
  openTime: number
  closeTime: number
  auctionCloseTime?: number
  firstTrade?: number
  lastTrade?: number
  atSessionClose?: boolean
  syntheticIndex?: number
  pendingClose?: boolean
  open: number | null
  high: number | null
  low: number | null
  close: number | null
  volume: number | null
  forming: boolean
  missing: boolean
  gapBefore: boolean
  session: string
}
export interface PineDataset {
  symbol: string
  ticker: string
  name: string
  kind: string
  market: string
  timezone: 'Asia/Taipei' | 'Etc/UTC' | 'America/New_York'
  currency: string
  pricescale?: number
  isin?: string
  referencePrice?: number
  issuerProfile?: NonNullable<ReturnType<typeof pineIssuerProfile>> | {sector: string}
  shareholders?: number
  sharesOutstandingTotal?: number
  sharesOutstandingFloat?: number
  timeframe: PineTimeframe
  bars: PineBar[]
}
interface Instrument {
  symbol: string
  name: string
  market: string
  kind: string
  currency?: string
  isin?: string | null
  listed_on?: string | null
  pine_reference_price?: number | null
  pine_shareholders?: number | null
  pine_shares_outstanding_total?: number | null
  pine_shares_outstanding_float?: number | null
  pine_split_history?: boolean
  pine_industry_category?: string | null
  market_periods?: { market: string; from_date: string; to_date: string | null }[]
}

export function normalizePineTimeframe(value: string): PineTimeframe {
  return parsePineTimeframe(value).name
}

const exchanges: Record<string, string> = { twse: 'TWSE', tpex: 'TPEX', emerging: 'TPEX' }
const economicSeries: Record<string,{region:string;field:string;name:string}> = {
  TWINTR:{region:'TW',field:'INTR',name:'Taiwan Interest Rate'},
  TWCPI:{region:'TW',field:'CPI',name:'Taiwan Consumer Price Index'},
  TWIRYY:{region:'TW',field:'IRYY',name:'Taiwan Inflation Rate YoY'},
  TWUR:{region:'TW',field:'UR',name:'Taiwan Unemployment Rate'},
  USINTR:{region:'US',field:'INTR',name:'United States Interest Rate'},
  USCPI:{region:'US',field:'CPI',name:'United States Consumer Price Index'},
  USNFP:{region:'US',field:'NFP',name:'United States Non Farm Payrolls'},
}

// The exchange price indices, by TradingView ticker. Their bars come from
// the site's official index series.
const marketIndices: Record<string,{code:string;market:string;name:string}> = {
  'TWSE:TAIEX':{code:'TAIEX',market:'twse',name:'Taiwan Capitalization Weighted Stock Index'},
  'TPEX:IX0043':{code:'TPEX',market:'tpex',name:'TPEx Index'},
}

export function parsePineTicker(ticker: string): { prefix: string | undefined; code: string } {
  const normalized = ticker.toUpperCase()
  const index = marketIndices[normalized.replace(/^TWSE_DLY:/,'TWSE:')]
  if (index) return {prefix:'INDEX',code:index.code}
  const financial=financialTicker(normalized)
  if(financial)return {prefix:'FUND',code:financial.ticker}
  const economic = /^ECONOMICS:([A-Z]+)$/.exec(normalized)
  if (economic && Object.hasOwn(economicSeries,economic[1])) return {prefix:'ECONOMICS',code:economic[1]}
  const parts = taiwanPineTickerPattern.exec(normalized)
  if (!parts) throw Object.assign(Error('本站找不到此商品：' + ticker),{status:404})
  return { prefix: parts[1] === 'TWSE_DLY' ? 'TWSE' : parts[1], code: parts[2] }
}

function validDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(date + 'T00:00:00Z').toJSON()?.slice(0, 10) === date
}

function dailyBar(row: CandleRow, market: string, session?: string): PineBar {
  const date = row.date.slice(0, 10)
  const open = finiteNumber(row.open), high = finiteNumber(row.high), low = finiteNumber(row.low), close = finiteNumber(row.close)
  const volume = finiteNumber(Object.hasOwn(row,'non_block_volume')?row.non_block_volume:row.volume)
  return {
    date, openTime: sessionOpen(date), closeTime: sessionClose(date, row.market || market, session),
    open, high, low, close, volume, forming: !!row.provisional,
    missing: open == null || high == null || low == null || close == null || volume == null,
    gapBefore: !!row.gap_before, session: 'regular',
  }
}

function stockTradingDays(rows: CandleRow[], cutoff: string) {
  const traded: CandleRow[] = []
  let gapBefore = false
  for (const row of rows.filter(r => r.date.slice(0, 10) <= cutoff).sort((a,b) => a.date.localeCompare(b.date))) {
    gapBefore ||= !!row.gap_before
    // A day without a regular trade has a source row without a high, a low or a
    // close: zeros, or nothing. The open of such a day on the emerging market
    // is no trade but the average price of the day before (2941 on 2021-11-10).
    // Its shares, if any, changed hands in odd lots or in a block. TradingView
    // has no candle for it, whatever the volume, and leaves that volume out of
    // the week and the month (5455 on 2026-04-08: 6,000,002 shares, and 5,068
    // in its week). Keep genuine partial quotes.
    if ([row.high,row.low,row.close].every(v => !finiteNumber(v))) continue
    traded.push(gapBefore && !row.gap_before ? {...row,gap_before:true} : row)
    gapBefore = false
  }
  return traded
}

function minuteBars(rows: MinuteBar[], cutoff: string): PineBar[] {
  return rows.filter(row => {
    const dayStart = Date.parse(row.date + 'T00:00:00+08:00'), start = Date.parse(row.start), end = Date.parse(row.end)
    return row.date <= cutoff && start >= dayStart && start < dayStart + 86400000 && end > start
  }).map(row => ({
    date: row.date, openTime: Date.parse(row.start), closeTime: Date.parse(row.end), session: row.session,
    open: row.open, high: row.high, low: row.low, close: row.close,
    volume: row.missing ? null : row.volume, forming: row.forming, missing: row.missing, gapBefore: !!row.gap_before,
  })).sort((a, b) => a.openTime - b.openTime)
}

export type PineInstrument = Omit<PineDataset, 'bars' | 'timeframe'>

export async function loadPineInstrument(ticker: string, cutoff: string, read: PineRead, signal?: AbortSignal) {
  if (!validDate(cutoff)) throw new Error('Pine 分析截止日無效')
  const financial=financialTicker(ticker)
  if(financial) {
    const {instrument,observations}=await loadFinancialSource(financial,cutoff,read,signal)
    return {instrument,observations,marketAt:()=>instrument.market,prefix:'FUND',hasSplitHistory:false}
  }
  const { prefix, code } = parsePineTicker(ticker)
  if (prefix === 'INDEX') {
    const [symbol,index] = Object.entries(marketIndices).find(([,item])=>item.code===code)!
    const instrument:PineInstrument = {symbol,ticker:symbol.split(':')[1],name:index.name,kind:'index',
      market:index.market,timezone:'Asia/Taipei',currency:'TWD'}
    return {instrument,marketAt:()=>index.market,prefix,hasSplitHistory:false}
  }
  if (prefix === 'ECONOMICS') {
    const instrument:PineInstrument = {symbol:prefix+':'+code,ticker:code,name:economicSeries[code].name,
      kind:'economic',market:'economics',timezone:'Etc/UTC',currency:''}
    return {instrument,marketAt:()=>instrument.market,prefix,hasSplitHistory:false}
  }
  const stock = await read<Instrument>('/instruments/' + code + '?date=' + cutoff, { signal })
  if (stock.symbol !== code) throw new Error('商品與回應不符：' + ticker)
  const periods = stock.market_periods ?? []
  const marketAt = (date: string) => periods.filter(p => p.from_date <= date && (!p.to_date || p.to_date >= date)).at(-1)?.market ?? stock.market
  let market = marketAt(cutoff)
  if (prefix && exchanges[market] !== prefix) {
    const previous = periods.filter(p => exchanges[p.market] === prefix && p.from_date <= cutoff).at(-1)
    if (!previous) throw Object.assign(Error('商品與交易所不符：' + ticker),{status:404})
    market = previous.market
  }
  // K/M/S/C suffixes identify a foreign-currency ETF class, not its currency.
  // Without denomination metadata, expose no currency instead of assuming TWD.
  const currency = stock.currency || (stock.kind === 'etf' && /[KMSC]$/.test(code) ? '' : 'TWD')
  const issuerProfile = pineIssuerProfile(stock, market, cutoff) ?? pineCategorySector(stock)
  const instrument: PineInstrument = {
    symbol: exchanges[market] ? exchanges[market] + ':' + code : code,
    ticker: code, name: stock.name, kind: stock.kind, market,
    timezone: 'Asia/Taipei', currency,
    ...(issuerProfile ? {issuerProfile} : {}),
    ...(stock.kind==='stock' && market===stock.market && typeof stock.pine_shareholders==='number' &&
      Number.isSafeInteger(stock.pine_shareholders) && stock.pine_shareholders>=0 ? {shareholders:stock.pine_shareholders} : {}),
    ...(stock.kind==='stock' && market===stock.market && typeof stock.pine_shares_outstanding_total==='number' &&
      stock.pine_shares_outstanding_total>0 && stock.pine_shares_outstanding_total<=Number.MAX_SAFE_INTEGER
      ? {sharesOutstandingTotal:stock.pine_shares_outstanding_total} : {}),
    // The total less the insiders' and their related parties' holdings
    // (internal/httpapi/pine_generic_profiles.go, pineInsiderFloat).
    ...(stock.kind==='stock' && market===stock.market && typeof stock.pine_shares_outstanding_float==='number' &&
      stock.pine_shares_outstanding_float>0 && stock.pine_shares_outstanding_float<=Number.MAX_SAFE_INTEGER
      ? {sharesOutstandingFloat:stock.pine_shares_outstanding_float} : {}),
    ...(typeof stock.isin==='string' && /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(stock.isin) ? {isin:stock.isin} : {}),
    referencePrice:typeof stock.pine_reference_price==='number' && stock.pine_reference_price>0 && Number.isFinite(stock.pine_reference_price)
      ? stock.pine_reference_price : undefined,
  }
  return { instrument, marketAt, prefix, hasSplitHistory: stock.pine_split_history === true }
}

async function tapeBars(symbol: string, unit:'T'|'S', multiplier: number, cutoff: string, read: PineRead, signal?: AbortSignal, range: PineWindow = {}) {
  const first = range.from == null ? '2018-12-07' : taipeiDate(range.from)
  const last = range.to == null ? cutoff : [cutoff,taipeiDate(range.to)].sort()[0]
  const limit = Math.min(200_000, Math.max(0,range.limit ?? 200_000))
  if (first > last || !limit) return []
  const path = '/pine-tape/' + encodeURIComponent(symbol)
  const dates = await read<{items:{date:string}[]}>(path + '?group=dates&from=' + first + '&to=' + last, {signal})
  const days: PineBar[][] = []
  let count = 0
  for (const day of dates.items.map(row=>row.date).filter(d=>d>=first && d<=last).sort().reverse()) {
    const group = unit==='T'?'ticks':'seconds'
    const query = new URLSearchParams({group,[group]:String(multiplier),from:day,to:day})
    const response = await read<{items:PineBar[]}>(path + '?' + query,{signal})
    const bars = response.items.filter(b=>b.date===day && (range.session==='extended'||b.session==='regular')
      && (range.from==null||b.openTime>=range.from) && (range.to==null||b.openTime<=range.to))
    days.push(bars)
    count += bars.length
    if (count >= limit) break
  }
  return days.reverse().flat().slice(-limit)
}

async function loadMinuteHistory(code:string, minutes:number, cutoff:string, marketAt:(date:string)=>string, prefix:string|undefined, read:PineRead, signal?:AbortSignal, range:PineWindow={}) {
  const native=[1,5,10,15,30,60].includes(minutes)
  const from=range.from==null?undefined:taipeiDate(range.from)
  let end=range.to==null?cutoff:[cutoff,taipeiDate(range.to)].sort()[0]
  let count=0
  const pages:PineBar[][]=[]
  while ((!from||end>=from) && (range.limit==null||count<range.limit)) {
    const response=await read<{items:MinuteBar[];server_time?:string}>('/realtime/candles/'+code+'?date='+end+'&interval='+(native?minutes:1)+'&include_closing_auction=false',{signal})
    const start=new Date(Date.parse(end+'T00:00:00Z')-90*86400000).toISOString().slice(0,10)
    const rows=minuteBars(response.items.filter(row=>row.date>=start&&(!prefix||exchanges[marketAt(row.date)]===prefix)),end)
    const page=native?rows:aggregateMinuteBars(rows,minutes,marketAt,response.server_time?Date.parse(response.server_time):Date.now())
    pages.push(page)
    count+=page.filter(row=>(range.session==='extended'||row.session==='regular')&&(range.from==null||row.openTime>=range.from)&&(range.to==null||row.openTime<=range.to)).length
    if ((!from&&range.limit==null)||(from&&from>=start)||(range.limit!=null&&count>=range.limit))break
    const before=new Date(Date.parse(start+'T00:00:00Z')-86400000).toISOString().slice(0,10)
    // Each source page spans 91 calendar days. Jump over long suspensions and
    // delistings to the preceding day with recorded intraday observations.
    const older=await read<{date?:string|null}>('/realtime/candles/'+code+'/date?date='+before+'&afterhours='+(range.session==='extended'),{signal})
    if(!older.date||older.date>before)break
    end=older.date
  }
  return pages.reverse().flat()
}

export async function loadPineDataset(ticker: string, timeframe: string, cutoff: string, read: PineRead, signal?: AbortSignal, range?: PineWindow): Promise<PineDataset> {
  const {name:tf, unit, multiplier} = parsePineTimeframe(timeframe)
  const { instrument, marketAt, prefix, hasSplitHistory, observations } = await loadPineInstrument(ticker, cutoff, read, signal)
  const { ticker: code, market } = instrument
  const dataset: PineDataset = { ...instrument, timeframe: tf, bars: [] }
  const explicit = range?.adjustment === 'none' ? undefined : range?.adjustment
  if(observations) {
    if(explicit)throw Object.assign(Error('相容性缺口：尚未核對財報商品的還原方式'),{status:422})
    dataset.bars=financialBars(observations,unit,multiplier,cutoff)
    return dataset
  }
  if (prefix === 'ECONOMICS') {
    if (tf !== '1D' || explicit)
      throw Object.assign(Error('本站目前只提供此經濟序列未調整的日線'),{status:422})
    const {region,field} = economicSeries[code]
    const response = await read<{items:{time:number;value:number|null}[]}>(
      '/pine-data/'+region+'?function=economic&field='+field+'&end='+cutoff,{signal})
    const day = 86_400_000
    dataset.bars = response.items.map(({time,value}) => {
      if (!Number.isSafeInteger(time) || time % day !== 0)
        throw Object.assign(Error('經濟序列的原始觀測時間無法對應 UTC 日線'),{status:422})
      return {date:new Date(time).toISOString().slice(0,10),openTime:time,closeTime:time+day,session:'regular',
        open:value,high:value,low:value,close:value,volume:null,forming:false,missing:value===null,gapBefore:false}
    })
    return dataset
  }
  const mode = explicit ?? (range?.adjustment === undefined && hasSplitHistory ? 'default' : undefined)
  const session = range?.session
  // Corporate actions take effect at the trading day boundary. Apply to the
  // original bars before folding them into a multi-day candle or Heikin-Ashi.
  async function adjusted(source:PineBar[], grouped:PineBar[]=source) {
    if (!mode || !source.length) return source
    let bars = source
    // The default feed shares its full history across chart and security calls.
    // Explicit modes only need coverage for the requested candles.
    if (mode !== 'default' && range) {
      let window=grouped.filter(b=>(session==='extended'||b.session==='regular') &&
        (range.from==null||b.openTime>=range.from) && (range.to==null||b.openTime<=range.to))
      if (range.limit!=null) window=range.limit<1?[]:window.slice(-Math.trunc(range.limit))
      if (!window.length) return []
      const left=window[0].openTime
      const next=grouped[grouped.indexOf(window[window.length-1])+1]?.openTime??Infinity
      bars=source===grouped?window:source.filter(b=>b.openTime>=left && b.openTime<next)
    }
    if (!bars.length || bars[0].date>=cutoff) return bars
    const query = new URLSearchParams({mode,from:bars[0].date,end:cutoff})
    const series = await read<{items:{date:string;price:number;volume:number;cash_price?:number}[]}>(
      '/pine-adjustments/'+encodeURIComponent(dataset.symbol)+'?'+query,{signal})
    if (!series.items.length) return bars
    const result=bars.slice()
    let cashFactor=1,shareFactor=1,volumeDivisor=1,end=series.items.length-1
    for (let i=bars.length-1;i>=0;i--) {
      const b=bars[i]
      while (end>=0 && series.items[end].date>b.date) {
        const factor=series.items[end--]
        if (factor.volume===1) cashFactor*=factor.price
        else {
          shareFactor*=factor.volume
          // Preserve the published share-price factor for fractional allotments.
          // Multiplying shares by its rounded binary reciprocal can change the
          // eighth decimal place in TradingView's exported volume.
          volumeDivisor*=factor.cash_price ? 1/factor.volume : factor.price
          cashFactor*=factor.cash_price??1
        }
      }
      if(cashFactor!==1 || shareFactor!==1) {
        // Divide by the number of new shares per old share. Multiplying by a
        // rounded reciprocal can shift the adjusted price across a half tick.
        const centsPerNewShare=100*shareFactor
        const scaled=(n:number|null)=>{
          if (n==null) return null
          const cents=Math.round(n*100)
          const price=Number.isSafeInteger(centsPerNewShare) && Number.isSafeInteger(cents) && cents/100===n
            ? cents/centsPerNewShare : n/shareFactor
          // TradingView serves adjusted Taiwan prices to eight decimal places:
          // 2330's dividend-adjusted 2021-08-02 open is 530.86233894, not
          // 530.8623389382343 (testdata/pine-tv-taiwan-v6-adjustments-20261204).
          return Math.round(price*cashFactor*1e8)/1e8
        }
        result[i]={...b,open:scaled(b.open),high:scaled(b.high),low:scaled(b.low),close:scaled(b.close),
          volume:b.volume==null?null:Number.isSafeInteger(shareFactor)?b.volume*shareFactor:b.volume/volumeDivisor}
      }
    }
    return result
  }
  if (prefix === 'INDEX' && (unit === 'S'||unit === 'T'||unit === ''))
    throw Object.assign(Error('本站目前只提供指數的日、週、月 K'),{status:422})
  if (unit === 'S'||unit === 'T') {
    dataset.bars = await adjusted(await tapeBars(dataset.symbol,unit,multiplier,cutoff,read,signal,range))
    return dataset
  }
  if (unit === '') {
    dataset.bars=await adjusted(await loadMinuteHistory(code,multiplier,cutoff,marketAt,prefix,read,signal,range))
    return dataset
  }
  const index = prefix === 'INDEX'
  const daily = index ? await read<PriceHistoryResponse>('/pine-index/' + code + '?end=' + cutoff, { signal })
    : await read<PriceHistoryResponse>('/prices/' + code + '?history=all&end=' + cutoff + '&volume_basis=twse_non_block', { signal })
  let rows = index ? daily.items : stockTradingDays(daily.items, cutoff)
  if (!index && cutoff === taipeiDate(Date.now()) && !rows.some(row => row.date.slice(0, 10) === cutoff)) {
    const quotes = await read<{ items: { symbol: string; trading_date: string; source_time: string; close?: CandleRow['close'] }[] }>('/realtime/quotes?symbols=' + code, { signal })
    const current = quotes.items.find(q => q.symbol === code && taipeiDate(q.source_time) === cutoff)
    if (current && finiteNumber(current.close) !== 0)
      rows = withLiveDay(rows, current, cutoff, cutoff)
  }
  const bars = rows.filter(row => !prefix || index || exchanges[row.market || marketAt(row.date)] === prefix)
    .map(row => dailyBar(row, marketAt(row.date), session))
  // The official daily OHLCV includes the closing auction. The tick window
  // includes millisecond timestamps in the latest allowed auction minute.
  function withClosingAuction(source:PineBar[]) {
    for(const bar of source){
      const date=taipeiDate(bar.closeTime), venue=marketAt(date)
      const auction=Date.parse(date+'T13:33:59.999+08:00')
      if((venue==='twse'||venue==='tpex')&&bar.closeTime===sessionClose(date,venue)&&bar.closeTime<auction)
        bar.auctionCloseTime=auction
    }
    return source
  }
  if (tf === '1D' || !bars.length) {
    dataset.bars = withClosingAuction(await adjusted(bars))
    return dataset
  }
  const calendar: SessionDate[] = []
  let endOf:(date:string)=>string
  let tradingSpan:ReturnType<typeof tradingDaySpans>|undefined
  let periodSpans:ReturnType<typeof calendarPeriodSpans>|undefined
  if (unit === 'D') {
    const years = [...new Set(bars.map(row=>row.date.slice(0,4)))]
    for (const year of years) {
      const schedule = await read<{items:SessionDate[]}>('/pine-calendar?from=' + year + '-01-01&to=' + year + '-12-31', { signal })
      calendar.push(...schedule.items)
    }
    const span = tradingSpan = tradingDaySpans(calendar,bars,multiplier,cutoff)
    endOf = date => span(date).end
  } else {
    const date = bars[bars.length - 1].date
    endOf = (day: string) => periodEnd(day,unit,multiplier)
    // The exchange's opening day can precede an IPO or a resumed quote.
    const width=multiplier*(unit==='W'?7:31)*86_400_000
    const from=new Date(Date.parse(bars[0].date)-width).toISOString().slice(0,10)
    const schedule = await read<{items: SessionDate[]}>('/pine-calendar?history=all&from='+from+'&to='+endOf(date), { signal })
    calendar.push(...schedule.items)
    periodSpans=calendarPeriodSpans(calendar,endOf)
  }
  const aggregate = (source:PineBar[]) => {
    const grouped = aggregateDaily(source,endOf,cutoff,calendar,market,session)
    if (tradingSpan) for (const bar of grouped) {
      const {start,end} = tradingSpan(bar.date)
      bar.openTime = sessionOpen(start)
      bar.closeTime = sessionClose(end,marketAt(end),session)
    }
    if(periodSpans)for(const bar of grouped){
      const period=periodSpans.get(endOf(bar.date))
      if(!period)continue
      // A suspended stock still uses the market's period edges. Its price
      // and volume come only from the listed ticker's actual daily bars.
      bar.openTime=Math.min(bar.openTime,sessionOpen(period.start))
      bar.closeTime=Math.max(bar.closeTime,sessionClose(period.end,marketAt(period.end),session))
    }
    return grouped
  }
  const grouped = aggregate(bars)
  dataset.bars = withClosingAuction(mode ? aggregate(await adjusted(bars,grouped)) : grouped)
  return dataset
}
