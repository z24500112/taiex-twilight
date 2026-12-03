import type { BarRange, MarketDataFeed, SymbolInfo } from '@luxalgo/vela'
import { loadPineDataset, loadPineInstrument, normalizePineTimeframe, type PineBar, type PineDataset, type PineInstrument, type PineRead } from './pine-data.ts'
import { parsePineTimeframe } from './pine-periods.ts'
import { taipeiDate } from './realtime.ts'
import { derivePineChart, pineTickerContext } from './pine-tickers.ts'

function chartBar(bar: PineBar) {
  return {
    time: bar.openTime, closeTime: bar.closeTime, forming: bar.forming, missing: bar.missing, gapBefore: bar.gapBefore,
    ...(bar.auctionCloseTime==null?{}:{auctionCloseTime:bar.auctionCloseTime}),
    ...(bar.firstTrade==null?{}:{firstTrade:bar.firstTrade,lastTrade:bar.lastTrade,atSessionClose:bar.atSessionClose}),
    ...(bar.syntheticIndex==null?{}:{syntheticIndex:bar.syntheticIndex}),
    ...(bar.pendingClose===undefined?{}:{pendingClose:bar.pendingClose}),
    open: bar.open ?? NaN, high: bar.high ?? NaN, low: bar.low ?? NaN, close: bar.close ?? NaN, volume: bar.volume ?? NaN,
  }
}

type ChartBar = ReturnType<typeof chartBar>
type RangeMarket = {symbol?: string; timeframe?: string; session?: string}
type RequestMarket = {symbol: string; timeframe: string; session?: string}
type WatchedRange = {symbol: string; timeframe: string; range: BarRange; bars: ChartBar[]; tail: number}
type LiveRequests = {market: RequestMarket; notify: () => void; ranges: Map<string,WatchedRange>}
export type WatchPineSeries = (market: RequestMarket, notify: () => void) => {
  fetch(symbol: string, timeframe: string, range: BarRange): Promise<ChartBar[]>
  stop(): void
} | undefined

function sameBar(left: ChartBar, right: ChartBar) {
  return Object.keys(left).length===Object.keys(right).length &&
    Object.entries(left).every(([key,value])=>Object.is(value,right[key as keyof ChartBar]))
}

function taiwanPriceGrid(price: number, fund: boolean) {
  let minmove=1, pricescale=100
  if(fund) {
    if(price>=50)minmove=5
  } else if(price>=500) {
    minmove=price>=1000?5:1
    pricescale=1
  } else if(price>=50) {
    minmove=price>=100?5:1
    pricescale=10
  } else if(price>=10) minmove=5
  return {mintick:minmove/pricescale,minmove,pricescale,pointvalue:1,mincontract:1}
}

function symbolInfo(data: PineInstrument): SymbolInfo {
  if(data.kind==='financial'){
    const pricescale=data.pricescale??(data.currency==='NONE'?100:1)
    return {ticker:data.ticker,tickerid:data.symbol,prefix:'FUND',root:data.ticker,description:data.name,type:'index',
      currency:data.currency,timezone:data.timezone,session:'24x7',session_extended:'24x7',volumetype:'n/a',
      pricescale,minmove:1,mintick:1/pricescale,mincontract:1,pointvalue:1,timeframes:{finest:'1D',default:'1D'}}
  }
  if (data.kind === 'index') return {
    ticker:data.ticker,tickerid:data.symbol,prefix:data.symbol.split(':')[0],root:data.ticker,description:data.name,type:'index',
    currency:data.currency,timezone:data.timezone,country:'TW',volumetype:'n/a',pricescale:100,minmove:1,mintick:0.01,
    mincontract:1,pointvalue:1,session:'0900-1330',session_extended:'0900-1330',timeframes:{finest:'1D',default:'1D'},
  }
  if (data.kind === 'economic') return {
    ticker:data.ticker,tickerid:data.symbol,prefix:'ECONOMICS',description:data.name,type:'economic',
    currency:data.currency,timezone:data.timezone,session:'24x7',session_extended:'24x7',
    timeframes:{finest:'1D',default:'1D'},
  }
  const emerging = data.market === 'emerging'
  const fund = data.kind === 'etf'
  return {
    ticker: data.ticker, tickerid: data.symbol, prefix: data.symbol.includes(':') ? data.symbol.split(':')[0] : '',
    description: data.name, type: fund ? 'fund' : 'stock', currency: data.currency, timezone: data.timezone,
    root: data.ticker, basecurrency: '', country: data.symbol.includes(':') ? 'TW' : '', volumetype: 'n/a',
    isin: data.isin??'', current_contract: '',
    sector: fund ? 'Miscellaneous' : '', industry: fund ? 'Investment Trusts/Mutual Funds' : '',
    ...data.issuerProfile,
    ...(data.shareholders===undefined?{}:{shareholders:data.shareholders}),
    ...(data.sharesOutstandingTotal===undefined?{}:{shares_outstanding_total:data.sharesOutstandingTotal}),
    ...(data.currency === 'TWD' ? taiwanPriceGrid(emerging?0:data.referencePrice??0,fund) : {}),
    session: emerging ? '0900-1500' : '0900-1325', session_extended: emerging ? '0900-1500' : '0900-1431',
    timeframes: { finest: '1S', default: '1D' },
  }
}

function requestedSymbolInfo(base: SymbolInfo, ticker: string, symbol: string): SymbolInfo {
  const delayed = symbol.toUpperCase().startsWith('TWSE_DLY:')
  const prefix = delayed ? 'TWSE_DLY' : base.prefix
  const tickerid = ticker !== symbol ? ticker : delayed ? symbol.toUpperCase() : base.tickerid
  return {...base,prefix,tickerid}
}

function windowBars(data: PineDataset, range: BarRange): PineBar[] {
  const rows = data.bars.filter(bar => (range.session === 'extended' || bar.session === 'regular')
    && (range.from == null || bar.openTime >= range.from)
    && (range.to == null || bar.openTime <= range.to))
  if (range.limit == null) return rows
  const limit = Math.max(0, Math.trunc(range.limit))
  return limit ? rows.slice(-limit) : []
}

function compareBarOrder(a: PineBar, b: PineBar) {
  return a.openTime - b.openTime
    || (a.firstTrade ?? -1) - (b.firstTrade ?? -1)
    || (a.syntheticIndex ?? -1) - (b.syntheticIndex ?? -1)
}

export function revisedHistory(previous: PineBar[], next: PineBar[]): boolean {
  if (!previous.length) return false
  const end = previous.at(-1)!
  if (!next.length || compareBarOrder(next.at(-1)!, end) < 0) return true
  const start = compareBarOrder(previous[0], next[0]) > 0 ? previous[0] : next[0]
  const key=(b:PineBar)=>[b.openTime,b.firstTrade,b.syntheticIndex].join('/')
  const old = new Map(previous.filter(b => compareBarOrder(b, start) >= 0).map(b => [key(b), b]))
  for (const b of next) {
    if (compareBarOrder(b, start) < 0 || compareBarOrder(b, end) > 0) continue
    const prior = old.get(key(b))
    if (!prior) return true
    old.delete(key(b))
    if (!prior.forming && (prior.open!==b.open || prior.high!==b.high || prior.low!==b.low || prior.close!==b.close ||
      prior.volume!==b.volume || prior.closeTime!==b.closeTime || prior.auctionCloseTime!==b.auctionCloseTime ||
      prior.missing!==b.missing || prior.gapBefore!==b.gapBefore)) return true
  }
  return old.size > 0
}

// Each chart owns its feed. Cache keys, cross-symbol requests and polling all share
// that chart's analysis cutoff; destroy() cancels in-flight reads, including worker requests.
export function createPineFeed(cutoff: string, read: PineRead, signal?: AbortSignal, onError?: (error: Error) => void, onHistoryRevision?: () => void): MarketDataFeed & {lookupSymbolInfo: (ticker:string) => Promise<SymbolInfo>; watchSeries: WatchPineSeries} {
  const controller = new AbortController()
  const cache = new Map<string, { promise: Promise<PineDataset>; since: number; chartRevision: number }>()
  const metadata = new Map<string, SymbolInfo>()
  const timers = new Set<ReturnType<typeof setInterval>>()
  const liveRequests = new Set<LiveRequests>()
  const isCurrent = () => cutoff === taipeiDate(Date.now())
  const pollMs = 10_000
  let chartRevision = 0

  function destroy() {
    controller.abort()
    for (const timer of timers) clearInterval(timer)
    timers.clear()
    cache.clear()
    metadata.clear()
    liveRequests.clear()
    signal?.removeEventListener('abort', destroy)
  }
  if (signal?.aborted) destroy()
  else signal?.addEventListener('abort', destroy, { once: true })

  async function dataset(ticker?: string, timeframe = '1D', range: BarRange = {}, refreshWithChart = false) {
    controller.signal.throwIfAborted()
    if (!ticker) throw new Error('尚未選擇 Pine 商品')
    const tf = normalizePineTimeframe(timeframe)
    const context = pineTickerContext(ticker)
    if(tf.endsWith('T') && !['standard','heikinashi'].includes(context.chart))
      throw Error('TradingView 的 tick 週期不支援 '+context.chart+' 圖表')
    const session = context.session ?? range.session
    const synthetic=context.chart!=='standard'
    const window = synthetic ? {from:0,to:range.to,session} : {...range,session}
    const intraday=/^\d+[ST]?$/.test(tf)
    const key = ticker.toUpperCase() + '/' + tf + '/' + (session ?? 'regular') +
      (intraday || context.adjustment && context.adjustment !== 'none' || synthetic ? JSON.stringify(window) : '')
    const previous = cache.get(key)
    if (previous && (!isCurrent() || Date.now() - previous.since < pollMs &&
      (!refreshWithChart || previous.chartRevision === chartRevision))) return previous.promise
    const pending = loadPineDataset(context.symbol, tf, cutoff, read, controller.signal, {...window,adjustment:context.adjustment}).then(data=>{
      const selected=context.session||synthetic?windowBars(data,{session,to:synthetic?window.to:undefined}):data.bars
      const tick=symbolInfo(data).mintick
      return {...data,bars:derivePineChart(selected,context,typeof tick==='number'?tick:undefined)}
    })
    cache.set(key, { promise: pending, since: Date.now(), chartRevision })
    try {
      const data = await pending
      controller.signal.throwIfAborted()
      const info = symbolInfo(data)
      metadata.set(ticker.toUpperCase(), requestedSymbolInfo(info,ticker,context.symbol))
      metadata.set(data.symbol, info)
      return data
    } catch (error) {
      if (cache.get(key)?.promise === pending) cache.delete(key)
      throw error
    }
  }

  async function loadRange(cfg: RangeMarket, range: BarRange) {
    const window = {...range,session:pineTickerContext(cfg.symbol||'').session??range.session??cfg.session}
    return windowBars(await dataset(cfg.symbol, cfg.timeframe,window,true), window).map(chartBar)
  }

  const watchSeries: WatchPineSeries = (market,notify) => {
    if(!market.symbol || !isCurrent() || controller.signal.aborted)return
    const parent=parsePineTimeframe(market.timeframe)
    if(parent.unit || parent.multiplier<=1)return
    const subscription: LiveRequests={market,notify,ranges:new Map()}
    liveRequests.add(subscription)
    return {
      async fetch(symbol,timeframe,range) {
        const bars=await loadRange({symbol,timeframe},range)
        const frame=parsePineTimeframe(timeframe)
        // A requested stock can update while the chart candle is unchanged.
        if(liveRequests.has(subscription) && !frame.unit && frame.multiplier<parent.multiplier) {
          const tail=Math.ceil(parent.multiplier/frame.multiplier)+2
          const context= symbol+'/'+frame.name+'/'+(range.session??'')
          const previous=subscription.ranges.get(context)
          // Keep the most recent window for a dataset, including the child
          // that overlaps the opening of the parent.
          if(!previous || (range.to??Infinity)>=(previous.range.to??Infinity))
            subscription.ranges.set(context,{symbol,timeframe,range,bars:bars.slice(-tail),tail})
        }
        return bars
      },
      stop:()=>{liveRequests.delete(subscription)},
    }
  }

  async function refreshRequested(cfg: RangeMarket, parent: PineBar, active: () => boolean) {
    const watching=[...liveRequests].filter(s=>s.ranges.size && s.market.symbol===cfg.symbol &&
      (s.market.session??'regular')===(cfg.session??'regular') &&
      normalizePineTimeframe(s.market.timeframe)===normalizePineTimeframe(cfg.timeframe??'1D'))
    if(!watching.length)return
    chartRevision++
    const overlap=(bars: ChartBar[])=>bars.filter(b=>b.time<parent.closeTime && b.closeTime>=parent.openTime)
    const pending=await Promise.all(watching.map(async subscription=>{
      const results=await Promise.allSettled([...subscription.ranges].map(async ([key,previous])=>{
        const {symbol,timeframe,range}=previous
        const bars=(await loadRange({symbol,timeframe},range)).slice(-previous.tail)
        if(!active() || subscription.ranges.get(key)!==previous)return false
        subscription.ranges.set(key,{...previous,bars})
        const before=overlap(previous.bars), after=overlap(bars)
        return before.length!==after.length || after.some((bar,i)=>!sameBar(bar,before[i]))
      }))
      return results.some(result=>result.status==='fulfilled'&&result.value)
    }))
    if(active())watching.forEach((subscription,i)=>{
      if(pending[i] && liveRequests.has(subscription))subscription.notify()
    })
  }

  return {
    watchSeries,
    async lookupSymbolInfo(ticker) {
      controller.signal.throwIfAborted()
      const key = ticker.toUpperCase()
      const cached = metadata.get(key)
      if (cached) return cached
      const context=pineTickerContext(ticker)
      const {instrument} = await loadPineInstrument(context.symbol, cutoff, read, controller.signal)
      controller.signal.throwIfAborted()
      const base=symbolInfo(instrument)
      const info=requestedSymbolInfo(base,ticker,context.symbol)
      metadata.set(key,info)
      metadata.set(instrument.symbol,base)
      return info
    },
    async load(cfg) {
      const range = {session:pineTickerContext(cfg.symbol||'').session??cfg.session,limit:cfg.bars}
      return windowBars(await dataset(cfg.symbol, cfg.timeframe,range), range).map(chartBar)
    },
    loadRange,
    symbolInfo(cfg) { return metadata.get(cfg.symbol?.toUpperCase() || '') },
    subscribe(cfg, onBar) {
      if (!isCurrent() || controller.signal.aborted) return () => {}
      let active = true, busy = false
      let last: ReturnType<typeof chartBar> | undefined
      let lastSource: PineBar | undefined
      let previous: PineBar[] = []
      async function refresh() {
        if (!active || busy || !isCurrent()) return
        busy = true
        try {
          const data = await dataset(cfg.symbol, cfg.timeframe)
          if (!active || controller.signal.aborted) return
          const history = windowBars(data, {session:cfg.session})
          const corrected = onHistoryRevision && revisedHistory(previous,history)
          previous = history
          if (corrected) {
            cache.clear()
            onHistoryRevision()
            return
          }
          const rows = lastSource ? history.filter(b => compareBarOrder(b, lastSource!) >= 0) : history.slice(-1)
          let delivered = false
          for (const bar of rows) {
            const next = chartBar(bar)
            const previous = last
            if (previous && sameBar(next,previous)) continue
            if (!delivered) {
              // Every request during this chart update shares a fresh read, even
              // if the previous requested snapshot was fetched a moment earlier.
              chartRevision++
              delivered = true
            }
            onBar(next)
            last = next
            lastSource = bar
          }
          if(!delivered && lastSource?.forming)await refreshRequested(cfg,lastSource,
            ()=>active&&!controller.signal.aborted&&isCurrent())
        } catch (error) {
          if (active && !controller.signal.aborted) onError?.(error instanceof Error ? error : new Error(String(error)))
        } finally { busy = false }
      }
      const timer = setInterval(() => void refresh(), pollMs)
      timers.add(timer)
      void refresh()
      return () => {
        active = false
        clearInterval(timer)
        timers.delete(timer)
      }
    },
    destroy,
  }
}
