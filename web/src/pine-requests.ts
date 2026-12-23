import { PineTS, type Context, type IProvider, type Kline } from 'pinets'
import {createPineClock} from './pine-clock'
import {dropNestedRequests,noteUnreadData} from './pine-request-reuse'
import {projectExplicitSession} from './pine-session-clock'
import {createRequestHistory,requestHistoryDepth} from './pine-request-history'
import {tickRange} from './pine-tick-range'
import { parsePineTimeframe, periodBounds, validateRequestTimeframes } from './pine-periods'
import { createDailyLookahead, crossTaiwanStocks, mergePriceSpan, taiwanTickerSymbol, usesPriceSpans, usesTaiwanCalendarChild, type DailyLookahead } from './pine-request-calendar'
import { internalPineTickerID, invalidNestedHeikinAshi, nativePineTickerID, nestedHeikinAshiError, pineTickerContext, setPineTickerCurrency, taiwanPineTickerPattern } from './pine-tickers'
import { parseSeedTicker } from './pine-seed'
import type { EventLookup, PineEventSample, PineRequestLimit } from './pine-engine'
import type { PriceRequestExpression, RequestExpressionPlan } from './pine-unused'

type Sample = {time:number; value:number|null}
type Dataset = {args:Parameters<EventLookup>; values?:PineEventSample[]; available?:Sample[]; opening?:Sample[]; closing?:Sample[];
  earningsReportDates?:boolean; exDateSeries?:boolean;
  intradayOpening?:Sample[]; intradayClosing?:Sample[]; intradayObserved?:boolean;
  forecast?:Record<string,number>; unit?:string; error?:Error & {status?:number}; loading?:Promise<void>}
export type PineRequestBar = {symbol:string;timeframe:string;currency?:string;openTime:number;closeTime:number;previousCloseTime?:number;
  previousOpenTime?:number;nextOpenTime?:number;minuteWidth?:number;realtime:boolean;intraday:boolean;pendingClose?:boolean;nativeAccountRate?:boolean;
  financialMerge?:'empty'|'aggregate'}
type PineContext = Context & {
  data:{openTime:{get:(n:number)=>number};closeTime:{get:(n:number)=>number}}
  stockChartTick?:{isNew:boolean;confirmed:boolean}
  stockDeclaredCurrency?:string
}

const sessionDay=parsePineTimeframe('1D')

function bindSessionClose(ctx:PineContext,regularHours:string,chartHours:string) {
  const info=ctx.pine.syminfo, session=ctx.pine.session
  if(!session||!taiwanTickerSymbol(ctx.tickerId)||info.timezone!=='Asia/Taipei'||
     !/^\d+S?$/.test(ctx.timeframe)||usesPriceSpans(ctx.chartStyle??''))return
  // A truncated history or the latest update can end at noon. Only the
  // candle reaching the exchange session's close carries the closing flag.
  for(const [name,hours] of [['islastbar',chartHours],['islastbar_regular',regularHours]]){
    if(!hours.includes('-'))continue
    Object.defineProperty(session,name,{configurable:true,get(){
      const bar=ctx.marketData[ctx.idx]
      if(!bar)return false
      const bounds=projectExplicitSession(bar.openTime,sessionDay,hours,'Asia/Taipei','1234567')
      return !!bounds&&bar.closeTime>=bounds.end
    }})
  }
}
type LiveChartProvider = IProvider & {stockLiveChart?:boolean;stockLiveStrategy?:{everyTick:boolean}}
type CountRequest = (kind:string,scope:string,...args:unknown[])=>void
type RequestScope = {dynamic:boolean;expression:string;ancestors:string[];count:CountRequest;eventsSeen:Set<string>;
  footprint:{key?:string}}
type RequestBinding = {symbol:string;timeframe:string;currency:string;rawSymbol:string;rawTimeframe:string}
type DirectExpression = Omit<PriceRequestExpression,'offsets'> & {offsets?:number[]}
const requestSite=(id:string)=>id?.match(/p\d+$/)?.[0]??id
const isRequestAncestor=(scope:RequestScope|undefined,expression:string)=>
  !!scope?.ancestors.some(parent=>requestSite(parent)===requestSite(expression))
const pair=(value:unknown):value is [unknown,string]=>Array.isArray(value)&&value.length===2&&typeof value[1]==='string'
function requestScalar(slot:unknown):unknown {
  const raw=pair(slot)?slot[0]:slot
  return raw&&typeof raw==='object'&&'get' in raw&&typeof raw.get==='function'?raw.get(0):raw
}

function requestCurrency(slot:unknown) {
  const raw=requestScalar(slot)
  if(typeof raw!=='string')return ''
  const currency=raw.toUpperCase()
  return currency==='NONE'?'':currency
}

function requestTicker(ticker:string,slot:unknown) {
  const currency=requestCurrency(slot)
  return currency&&typeof ticker==='string'?setPineTickerCurrency(ticker,currency):ticker
}

function dynamicRequests(ctx:PineContext,scope:RequestScope|undefined) {
  return scope?.dynamic??ctx.strategy?.config?.dynamic_requests??ctx.indicator?.dynamic_requests??(Number(ctx.pineVersion)>=6)
}

function recordRequest(seen:Set<string>,key:string,realtime:boolean) {
  if(!realtime){seen.add(key);return}
  if(!seen.has(key))throw Error('Pine 即時資料請求只能使用歷史 K 棒已存取的資料集與運算式')
}

// A bare price/time expression needs the secondary feed and its history, but
// none of the caller's statements. Use the same context and updater as a slice.
export function runDirectSecurity(pine:PineTS,parent:Context,name:string,expr:DirectExpression) {
  const evaluate=(ctx:Context)=>{
    const data=ctx.data as Record<string,unknown>
    const columns=expr.builtinNames.map((key,i)=>{
      if(key.startsWith('syminfo.'))return ctx.pine.syminfo[key.slice(8)]??NaN
      return expr.offsets?ctx.get(data[key],expr.offsets[i]):data[key]
    })
    const source=expr.kind==='series'?columns[0]:columns
    ctx.pine.request.param(source,undefined,name)
  }
  Object.assign(evaluate,{_pineVersion:parent.pineVersion})
  return pine.runPretranspiled(evaluate,parent.inputs)
}

// A same-chart request owns its calculation state and follows the chart's
// candle revisions. Keep the two engines' candle arrays independent so a
// secondary refresh cannot append to or replace data in the main engine.
function chartRequestSource(parent:PineContext):IProvider {
  const source=Array.isArray(parent.source)?undefined:parent.source
  return {
    configure:config=>source?.configure?.(config),
    getSymbolInfo:symbol=>source?.getSymbolInfo(symbol)??Promise.resolve(parent.pine.syminfo),
    getFootprintData:source?.getFootprintData?.bind(source),
    async getMarketData(symbol,timeframe,limit,from,to){
      if(symbol!==parent.tickerId||timeframe!==parent.timeframe){
        if(!source)throw Error('Pine 無法載入次要行情')
        return source.getMarketData(symbol,timeframe,limit,from,to)
      }
      const rows:Kline[]=parent.marketData
      let end=rows.length
      while(end&&to!==undefined&&rows[end-1].openTime>to)end--
      let start=from===undefined?0:end
      while(start>0&&from!==undefined&&rows[start-1].openTime>=from)start--
      return rows.slice(limit===undefined?start:Math.max(start,end-limit),end)
    },
  }
}

function countUniqueRequests(limit:PineRequestLimit):CountRequest {
  const seen=new Set<string>()
  return (kind,scope,...args)=>{
    const id=JSON.stringify([kind,scope,...args])
    if(seen.has(id))return
    if(seen.size===limit)throw Error('The script executes too many unique request.*() function calls. Limit: '+limit+'.')
    seen.add(id)
  }
}

function lowerBound(points:Sample[], time:number) {
  let lo=0,hi=points.length
  while(lo<hi){
    const mid=(lo+hi)>>>1
    if(points[mid].time<time)lo=mid+1
    else hi=mid
  }
  return lo
}

function convertedCandle(bar:Kline, rates:Sample[]) {
  const rate=rates[lowerBound(rates,bar.openTime+1)-1]?.value??NaN
  return {...bar,open:bar.open*rate,high:bar.high*rate,low:bar.low*rate,close:bar.close*rate}
}

// A weekly, monthly or multi-day bar uses the extrema of its converted daily
// prices. Its raw session boundaries and volume still come from the same feed.
function convertedPeriods(periods:Kline[], candles:Kline[], rates:Sample[]) {
  let j=0
  return periods.map(bar=>{
    let open=NaN,high=NaN,low=NaN,close=NaN
    while(j<candles.length&&candles[j].openTime<bar.openTime)j++
    const first=j
    while(j<candles.length&&candles[j].openTime<bar.closeTime){
      const day=convertedCandle(candles[j],rates)
      if(j===first)open=day.open
      if(Number.isFinite(day.high))high=Number.isNaN(high)?day.high:Math.max(high,day.high)
      if(Number.isFinite(day.low))low=Number.isNaN(low)?day.low:Math.min(low,day.low)
      close=day.close
      j++
    }
    return {...bar,open,high,low,close}
  })
}

function quotedSymbol(base:Awaited<ReturnType<IProvider['getSymbolInfo']>>,ticker:string,currency:string) {
  if(base.currency===currency)return {...base,tickerid:ticker}
  let scale=100
  // Converted price precision follows the denomination's minor unit.
  if(/^[A-Z]{3}$/.test(currency))
    scale=10**new Intl.NumberFormat('en',{style:'currency',currency}).resolvedOptions().maximumFractionDigits!
  return {...base,tickerid:ticker,currency,mintick:1/scale,minmove:1,pricescale:scale}
}

type PeriodKeys = {size:number;lastClose:number;lookup:DailyLookahead|undefined}

function calendarLookaheadIndex(ctx:PineContext,secondary:Context,gaps:boolean,cache:WeakMap<Context,PeriodKeys>) {
  const chartZone=ctx.pine.syminfo.timezone, sourceZone=secondary.pine.syminfo.timezone
  const sourceFrame=parsePineTimeframe(secondary.timeframe)
  if (gaps && chartZone==='Asia/Taipei' && sourceZone===chartZone && sourceFrame.unit==='D' && sourceFrame.multiplier>1) {
    // The planned opening of a multi-day candle can fall during a closure.
    // A sparse request reports the edge on the first chart bar that sees it.
    const open=ctx.data.openTime.get(0), previous=ctx.marketData[ctx.idx-1]?.closeTime
    return mergePriceSpan(secondary.marketData,previous??open,ctx.data.closeTime.get(0),undefined,true,true)
  }
  // Historical lookahead joins Taiwan weekly candles to the month of
  // their open. Sparse requests emit on the first weekly candle in each
  // new month, using the same calendar key as the filled series.
  const byWeekOpen=chartZone==='Asia/Taipei' && sourceZone===chartZone &&
    /^1?W$/.test(ctx.timeframe) && /^1?M$/.test(secondary.timeframe)
  if(!byWeekOpen && !/^1?D$/.test(ctx.timeframe))return
  const bars=secondary.marketData, lastClose=bars.at(-1)?.closeTime
  if(lastClose===undefined)return -1
  let saved=cache.get(secondary)
  if(!saved||saved.size!==bars.length||saved.lastClose!==lastClose){
    const lookup=createDailyLookahead(secondary.timeframe,sourceZone,bars.map((bar:Kline)=>bar.closeTime))
    cache.set(secondary,saved={size:bars.length,lastClose,lookup})
  }
  const key=byWeekOpen?ctx.data.openTime:ctx.data.closeTime
  const offset=byWeekOpen?1:0
  const index=saved.lookup?.(key.get(0)+offset,key.get(1)+offset,chartZone,gaps)
  if(index!==undefined || !byWeekOpen)return index
  // A sparse merge on the first loaded week can use its opening edge.
  // Its closing edge may already be in the next month.
  const open=key.get(0)
  return mergePriceSpan(bars,open,open+1,undefined,true,gaps)
}

// A timestamped announcement is instantaneous. An exchange-session event bar
// has separate opening and confirmation boundaries. A later correction cannot
// become knowable in an earlier session, even with historical lookahead.
function eventTimeline(points:PineEventSample[], edge:'opening'|'closing', exDate:boolean, intraday=false):Sample[] {
  const values=new Map<number,number|null>()
  for(const point of points){
    const {openTime,closeTime}=point
    let time=point.time
    if(intraday && point.historicalIntradayTime!==undefined) {
      time=point.historicalIntradayTime
    } else if(edge==='opening' && !intraday && point.historicalOpenTime!==undefined) {
      time=point.historicalOpenTime
    } else if(openTime!=null && closeTime!=null && (point.availableAt??time)<=closeTime) {
      // The cash ex-date and split become usable at the opening of the first
      // intraday bar. Historical daily requests without lookahead see the
      // observation after its exchange-session boundary.
      const startsAtOpen=exDate && time===openTime && (point.availableAt??time)<=openTime
      if(edge==='opening'||startsAtOpen&&intraday)time=openTime
      else time=startsAtOpen?closeTime:closeTime-1
    }
    values.set(time,point.value)
  }
  return [...values].map(([time,value])=>({time,value})).sort((a,b)=>a.time-b.time)
}

// With dynamic requests disabled, each request binds its simple symbol and
// timeframe in the main context. Use those bindings on secondary replays.
function bindStaticRequests(ctx:PineContext,scope:RequestScope|undefined,bindings:Map<string,RequestBinding>) {
  const seen=new Set<string>()
  const missing=new Set<string>()
  for(const kind of ['security','security_lower_tf']) {
    const request=ctx.pine.request,original=request[kind]
    request[kind]=(...args:unknown[])=>{
      const tail=args.at(-1),last=pair(tail)?tail[0]:tail
      const opts=last&&typeof last==='object'&&!Array.isArray(last)?last as Record<string,unknown>:undefined
      const currencyIndex=kind==='security'?6:4
      const indices={symbol:0,timeframe:1,expression:2,currency:currencyIndex}
      const arg=(name:keyof typeof indices)=>opts&&Object.hasOwn(opts,name)?opts[name]:args[indices[name]]
      const expr=arg('expression')
      let datasetKey=''
      if(!pair(expr))return original(...args)
      // A function can issue static requests from multiple written call paths.
      // Keep the path when binding arguments; the bare ID only locates slices.
      const key=kind+':'+expr[1],ancestor=isRequestAncestor(scope,expr[1])
      if(!ancestor) {
        const symbol=requestScalar(arg('symbol')),timeframe=requestScalar(arg('timeframe'))
        if(typeof symbol==='string'&&typeof timeframe==='string') {
          const binding={symbol:symbol||ctx.tickerId,timeframe:timeframe||ctx.timeframe,
            currency:requestCurrency(arg('currency')),rawSymbol:symbol,rawTimeframe:timeframe}
          const dynamic=dynamicRequests(ctx,scope)
          const source=JSON.stringify([key,requestTicker(binding.symbol,binding.currency),binding.timeframe])
          datasetKey=source
          if(dynamic)recordRequest(seen,source,ctx.pine.barstate.isrealtime)
          if(!scope){
            const previous=bindings.get(key)
            if(!dynamic&&previous&&(binding.symbol!==previous.symbol||binding.timeframe!==previous.timeframe||binding.currency!==previous.currency))
              throw Error('關閉 dynamic_requests 時，資料請求的商品、週期與幣別須為固定值')
            bindings.set(key,binding)
          }
        }
      }
      if(scope&&!scope.dynamic&&!ancestor) {
        const binding=bindings.get(key)
        if(!binding)throw Error('相容性缺口：無法定位非動態資料請求的主圖運算環境')
        let options=opts
        for(const name of ['symbol','timeframe','currency'] as const) {
          const index=indices[name],slot=arg(name)
          if(name==='currency'&&slot===undefined)continue
          const value=pair(slot)?[binding[name],slot[1]]:binding[name]
          if(opts&&Object.hasOwn(opts,name))options={...options,[name]:value}
          else args[index]=value
        }
        if(options!==opts)args[args.length-1]=pair(tail)?[options,tail[1]]:options
      }
      if(kind==='security_lower_tf'&&datasetKey) {
        const flag=opts?.ignore_invalid_symbol??args[3]
        if((pair(flag)?flag[0]:flag)===true) {
          if(missing.has(datasetKey))return NaN
          return Promise.resolve(original(...args)).catch(error=>{
            if(error?.status!==404)throw error
            missing.add(datasetKey)
            return NaN
          })
        }
      }
      return original(...args)
    }
  }
}

interface SeedContext {
  marketData:{openTime:number;availableAt:number}[]
  params:Record<string,unknown[]>
}

/** PineTS calculates the expression on its original EOD candles. Only the merge
 * onto the caller's time axis uses the publication timestamp. A late source
 * candle also gates later values that can depend on it via history or ta.*. */
function installSeedMerge(ctx:PineContext) {
  const request=ctx.pine.request
  const original=request.security
  const timelines=new WeakMap<SeedContext,number[]>()
  request.security=async (...args:unknown[])=>{
    const result=await original(...args)
    const symbol=Array.isArray(args[0])?args[0][0]:args[0]
    if(typeof symbol!=='string'||!parseSeedTicker(symbol))return result
    const expression=Array.isArray(args[2])?args[2][1]:undefined
    const secondary=ctx.cache[symbol+'_1D_'+expression]?.context as SeedContext|undefined
    if(!secondary)return result
    let times=timelines.get(secondary)
    if(!times||times.length!==secondary.marketData.length) {
      let available=-Infinity
      times=secondary.marketData.map(bar=>{
        if(!Number.isFinite(bar.availableAt))throw Error('Pine Seeds 資料缺少可取得時間')
        available=Math.max(available,bar.availableAt)
        return available
      })
      timelines.set(secondary,times)
    }
    const end=ctx.data.closeTime.get(0)
    const start=ctx.idx>0?ctx.marketData[ctx.idx-1].closeTime:ctx.data.openTime.get(0)
    let lo=0,hi=times.length
    while(lo<hi){const mid=(lo+hi)>>>1;if(times[mid]<end)lo=mid+1;else hi=mid}
    const index=lo-1
    if(index<0||times[index]<start)return NaN
    const value=secondary.params[String(expression)][index]
    return Array.isArray(value)?[value]:value
  }
}

function installBarState(ctx:PineContext) {
  const shape=()=>ctx.marketData[ctx.idx] as {openTime:number,forming?:boolean}|undefined
  const provider=ctx.source as LiveChartProvider|undefined
  const liveChart=provider?.stockLiveChart && !ctx.isSecondaryContext
  const liveStrategy=liveChart?provider.stockLiveStrategy:undefined
  const liveBars=new Set<number>()
  let previousTick=-1, previousTime=NaN, first=true
  function realtime() {
    const bar=shape()
    if(!bar)return false
    // Initial evaluation of an already forming bar is historical. Its
    // confirmation flag still depends on whether the candle is forming.
    if(liveChart)return !!ctx.stockChartTick
    if(bar.forming)liveBars.add(bar.openTime)
    return liveBars.has(bar.openTime)
  }
  Object.defineProperties(ctx.pine.barstate,{
    isconfirmed:{get:()=>ctx.stockChartTick?.confirmed??!shape()?.forming},
    isrealtime:{get:realtime},
    ishistory:{get:()=>!realtime()},
    islast:{get:()=>!!ctx.stockChartTick || ctx.idx===ctx.length-1},
    islastconfirmedhistory:{get:()=>{
      if(ctx.stockChartTick)return false
      const last=ctx.marketData.at(-1)
      return !!last && ctx.idx===ctx.marketData.length-1-(last.forming||liveBars.has(last.openTime)?1:0)
    }},
    isnew:{get:()=>{
      const bar=shape()
      if(!bar||!realtime())return true
      if(liveChart)return !!ctx.stockChartTick && (ctx.stockChartTick.isNew || liveStrategy?.everyTick===false && ctx.stockChartTick.confirmed)
      if(ctx._execTick!==previousTick){previousTick=ctx._execTick;first=previousTime!==bar.openTime;previousTime=bar.openTime}
      return first
    }}
  })
}

/** PineTS 0.13.1 initializes each primary and secondary namespace here. The public
 * provider only accepts OHLCV/footprints; keep this pinned adapter in the worker. */
export function installPineRequests(fetchEvents:EventLookup,clock:ReturnType<typeof createPineClock>) {
  const history=createRequestHistory()
  const datasets = new Map<string,Dataset>()
  const pending = new Set<Dataset>()
  const bindings = new Map<string,RequestBinding>()
  let mainTicker = ''
  let mainContext:PineContext|undefined
  let calculatedBars=0
  let requestLimit:PineRequestLimit=40
  const prototype = PineTS.prototype as unknown as {_initializeContext:(...args:unknown[])=>PineContext}
  const initialize = prototype._initializeContext
  function requestDataset(query:Parameters<EventLookup>,seen?:Set<string>,realtime=false) {
    const key=JSON.stringify(query)
    if(seen)recordRequest(seen,key,realtime)
    let entry=datasets.get(key)
    if (!entry) {
      entry={args:query}; datasets.set(key,entry); pending.add(entry)
    }
    if(pending.has(entry))noteUnreadData()
    return entry
  }

  function loadDataset(entry:Dataset) {
    return entry.loading??=(async()=>{
      try {
        const dataset=await fetchEvents(...entry.args)
        entry.unit=Array.isArray(dataset)?undefined:dataset.unit
        entry.forecast=Array.isArray(dataset)?undefined:dataset.forecast
        const items=Array.isArray(dataset)?dataset:dataset.items
        entry.values=items.slice().sort((a,b)=>a.time-b.time)
        const [kind]=entry.args
        if(kind==='economic'&&items.some(point=>point.availableAt!==undefined)){
          const releases=items.map(({time,availableAt,value})=>({time:Math.max(time,availableAt??time),observedAt:time,value}))
            .sort((a,b)=>a.time-b.time||a.observedAt-b.observedAt)
          entry.available=[]
          let latest=-Infinity
          for(const {time,observedAt,value} of releases){
            if(observedAt<latest)continue
            entry.available.push({time,value})
            latest=observedAt
          }
        }
        if (['dividends','earnings','splits'].includes(kind)) {
          const exDate=kind==='dividends'||kind==='splits'
          entry.exDateSeries=exDate&&items.some(point=>point.openTime===point.time&&point.closeTime!==undefined)
          entry.opening=eventTimeline(items,'opening',exDate)
          entry.closing=eventTimeline(items,'closing',exDate)
          entry.earningsReportDates=kind==='earnings' && items.length>0 &&
            items.every(point=>point.historicalOpenTime!==undefined)
          entry.intradayObserved=kind==='earnings'&&items.some(point=>point.historicalIntradayTime!==undefined)
          entry.intradayOpening=entry.intradayObserved||items.some(point=>point.historicalOpenTime!==undefined)
            ? eventTimeline(items,'opening',exDate,true) : entry.opening
          entry.intradayClosing=exDate||entry.intradayObserved?eventTimeline(items,'closing',exDate,true):entry.closing
        }
      } catch(error) {entry.error=error instanceof Error?error:Error(String(error))}
      finally {pending.delete(entry)}
    })()
  }

  function stockPriceSource(ctx:PineContext,ticker:string) {
    if(invalidNestedHeikinAshi(ticker))throw nestedHeikinAshiError(ctx.pineVersion)
    const currency=typeof ticker==='string'&&ticker.startsWith('={')?pineTickerContext(ticker).currency:undefined
    if(!currency)return ctx.source
    const raw=setPineTickerCurrency(ticker)
    const source=Array.isArray(ctx.source)?chartRequestSource(ctx):ctx.source as IProvider
    const chart=raw===ctx.tickerId
    let info:ReturnType<IProvider['getSymbolInfo']>|undefined
    const rawInfo=()=>info??=source.getSymbolInfo(raw)
    const rawMarketData=(frame:string,limit?:number,from?:number,to?:number)=>
      chart&&parsePineTimeframe(frame).name===parsePineTimeframe(ctx.timeframe).name
        ? chartRequestSource(ctx).getMarketData(raw,ctx.timeframe,limit,from,to)
        : source.getMarketData(raw,frame,limit,from,to)
    const provider:LiveChartProvider={
      configure:config=>source.configure?.(config),
      getFootprintData:source.getFootprintData?.bind(source),
      get stockLiveChart(){return (source as LiveChartProvider).stockLiveChart},
      get stockLiveStrategy(){return (source as LiveChartProvider).stockLiveStrategy},
      async getSymbolInfo(symbol) {
        return symbol===ticker?quotedSymbol(await rawInfo(),ticker,currency):source.getSymbolInfo(symbol)
      },
      async getMarketData(symbol,frame,limit,from,to) {
        if(symbol!==ticker)return source.getMarketData(symbol,frame,limit,from,to)
        const bars=await rawMarketData(frame,limit,from,to)
        if(!bars.length)return bars
        const base=(await rawInfo()).currency
        if(!base)throw Error('Pine 的商品來源缺少計價幣別：'+raw)
        if(base===currency)return bars
        const entry=requestDataset(['currency_rate',base,currency,undefined])
        await loadDataset(entry)
        if(entry.error)throw entry.error
        const rates=entry.values??[]
        const {unit,multiplier}=parsePineTimeframe(frame)
        if(unit==='W'||unit==='M'||unit==='D'&&multiplier>1){
          const daily=await rawMarketData('1D',undefined,bars[0].openTime,Math.min(to??Infinity,bars.at(-1)!.closeTime))
          return convertedPeriods(bars,daily,rates)
        }
        return bars.map(bar=>convertedCandle(bar,rates))
      }
    }
    return provider
  }
  function valueAt(bar:PineRequestBar,entry:Dataset,gaps:unknown,ignore:boolean,lookahead?:boolean) {
    if (entry.error) {
      if (ignore && entry.error.status===404) return NaN
      throw entry.error
    }
    const first = lookahead===true && !bar.realtime
    const opening=bar.intraday?entry.intradayOpening:entry.opening
    const closing=bar.intraday?entry.intradayClosing:entry.closing
    // Historical weekly and monthly requests deliver ex-date points on
    // the next chart period with lookahead off. Dated EPS follows the same
    // rule on daily and higher timeframes. Realtime uses publication.
    const afterReportPeriod=lookahead===false && !bar.realtime &&
      (!bar.intraday && entry.earningsReportDates || /[WM]$/.test(bar.timeframe) && entry.exDateSeries)
    const samples = bar.realtime ? entry.available??entry.values : lookahead===undefined ? entry.values :
      first || afterReportPeriod ? opening : closing
    if (!samples?.length) return NaN
    const width=first && entry.intradayObserved ? bar.minuteWidth : undefined
    // A daily FX rate that becomes applicable during a bar is first visible on
    // the next bar open, even when the first bar spans the FX session boundary.
    let end = afterReportPeriod ? bar.openTime : entry.args[0]==='currency_rate' ? bar.openTime+1 : bar.closeTime
    if(bar.realtime)end=Math.min(end,Date.now()+1)
    // When projecting an observed earnings timestamp with historical lookahead,
    // a shortened minute candle covers its nominal interval up to the next open.
    if(width!==undefined)end=Math.max(end,Math.min(bar.openTime+width,bar.nextOpenTime??Infinity))
    const after = lowerBound(samples,end)
    if (!after) return NaN
    const last = samples[after-1]
    // A financial source can open on a day missing from the host chart.
    // Deliver that observation on the first available bar, separately in
    // each evaluating timeframe, including a nested security context.
    const financialBar = entry.args[0]==='financial' && 'openTime' in last && last.openTime===last.time
    // A disclosure after the previous session's close aligns to the next bar
    // present on the caller's chart.
    const economic=entry.args[0]==='economic'
    let start = afterReportPeriod ? bar.previousOpenTime??bar.openTime :
      economic || financialBar || lookahead!==undefined ? bar.previousCloseTime??bar.openTime : bar.openTime
    if(width!==undefined && bar.previousOpenTime!==undefined)
      start=Math.min(bar.openTime,Math.max(start,bar.previousOpenTime+width))
    // A limited monthly calculation initializes the dividend request even
    // when time[1] is na. For an unrestricted chart with truncated price
    // history, a confirmed prior-month ex-date still falls on this month.
    if(afterReportPeriod && entry.args[0]==='dividends' && gaps==='gaps_on' && bar.previousOpenTime===undefined &&
       /^1?M$/.test(bar.timeframe) && taiwanTickerSymbol(bar.symbol)){
      if(calculatedBars>0)return last.value??NaN
      const monthStart=periodBounds(bar.openTime,'M',1).start
      const previousMonth=periodBounds(monthStart-1,'M',1).start
      const points=entry.values??[]
      const point=points[lowerBound(points,last.time)]
      if(last.time>=previousMonth && last.time<monthStart && point?.time===last.time &&
         point.openTime===point.time && point.closeTime!==undefined && (point.availableAt??point.time)<=point.time)
        return last.value??NaN
    }
    // Historical financial and economic series seed the first chart bar.
    const initial=(entry.args[0]==='financial'||economic)&&!bar.realtime&&bar.previousOpenTime===undefined
    if (last.time<start) return gaps==='gaps_on'&&!initial ? NaN : last.value??NaN
    return (first ? samples[lowerBound(samples,start)].value : last.value)??NaN
  }
  function series(bar:PineRequestBar, kind:string, raw:unknown[], count?:CountRequest, scope='',seen?:Set<string>) {
    const args=raw.map(value=>Array.isArray(value)?value[0]:value)
    if(kind==='currency_rate'){
      const from=String(args[0]||bar.currency||'').toUpperCase()
      const to=String(args[1]||bar.currency||'').toUpperCase()
      const ignore=args[2]===true
      if(from===to)return 1
      if(bar.nativeAccountRate && (from==='NONE'||to==='NONE')){
        if(ignore)return NaN
        throw Error('Symbol resolve error: ='+JSON.stringify({'base-currency-id':from,'currency-id':to}))
      }
      count?.(kind,scope,from,to,ignore)
      return valueAt(bar,requestDataset([kind,from,to,undefined],seen,bar.realtime),'gaps_off',ignore)
    }
    const financial=kind==='financial', economic=kind==='economic', quandl=kind==='quandl'
    const gaps=args[quandl?1:financial?3:2]
    const ignore=args[economic||quandl?3:4]===true
    const corporate = kind==='dividends'||kind==='splits'||kind==='earnings'
    const symbol=String(economic?args[0]??'':args[0]||bar.symbol)
    const field=economic?String(args[1]??''):quandl?String(args[2]??0):
      String(args[1] || (kind==='dividends'?'gross':kind==='splits'?'numerator':'actual')).replace(/^(dividends|earnings|splits)_/,'')
    const period=financial?String(args[2]):undefined
    const lookahead=corporate?args[3]==='lookahead_on':undefined
    const currency=String(args[5]??'NONE').toUpperCase()
    count?.(kind,scope,symbol,field,period,gaps==='gaps_on',ignore,lookahead,currency)
    const entry=requestDataset([kind,economic?symbol.toUpperCase():symbol,economic?field.toUpperCase():field,period],seen,bar.realtime)
    let value=valueAt(bar,entry,gaps,ignore,lookahead)
    // Resolve the dataset first: a short history must still report an invalid request.
    if(bar.financialMerge && taiwanTickerSymbol(symbol)){
      if(bar.financialMerge==='empty')return NaN
      const roundedPercent=entry.unit==='percent' && ['GROSS_MARGIN','OPERATING_MARGIN','NET_MARGIN',
        'REVENUE_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH'].includes(field)
      if((entry.unit==='ratio'||roundedPercent) && Number.isFinite(value))value=Number(value.toFixed(8))
    }
    if(currency==='NONE'||kind==='splits'||!Number.isFinite(value))return value
    const unit=entry.unit??''
    const base=/^([A-Z]{3})(?:\/share)?$/.exec(unit)?.[1]
    if(!base) {
      if(/^(%|percent|ratio|count|shares|employees|days|years|units)$/i.test(unit))return value
      throw Error('相容性缺口：無法從來源單位「'+unit+'」判定 '+field+' 的換算幣別')
    }
    if(base===currency)return value
    return value*valueAt(bar,requestDataset(['currency_rate',base,currency,undefined]),'gaps_off',ignore)
  }
  prototype._initializeContext=function(...args) {
    const ctx=initialize.apply(this,args)
    const plan=(expression:string)=>
      (ctx.transpiledFn as (Function & {_stockRequestExpressions?:Record<string,RequestExpressionPlan>})|null)
        ?._stockRequestExpressions?.[requestSite(expression)]
    Object.assign(ctx,{stockPriceRequest:(expression:string)=>plan(expression)?.price,
      stockSecurityRequest:(expression:string)=>ctx.pineVersion===6?plan(expression)?.security:undefined,
      stockIntIntrabars:(expression:string)=>plan(expression)?.intColumns,
      stockStatelessRequest:(expression:string)=>plan(expression)?.statelessOnChart===true})
    Object.assign(ctx,{stockTickRange:(rows:Parameters<typeof tickRange>[1],symbol:string)=>
      tickRange(ctx.marketData[ctx.idx],rows,pineTickerContext(symbol).symbol===pineTickerContext(ctx.tickerId).symbol)})
    const info=ctx.pine.syminfo
    const taiwanMarket=!!taiwanTickerSymbol(ctx.tickerId)
    Object.assign(ctx,{stockRequestAccountCurrency:(value:string)=>taiwanMarket?ctx.stockDeclaredCurrency??value:value})
    if(taiwanMarket){
      // The broker and both conversion functions use the chart-to-account rate
      // in effect at the opening of the current bar. Its inverse need not equal
      // a separately quoted rate for the reverse currency pair.
      const accountRate=()=>{
        const from=info.currency, to=ctx.strategy?.account_currency
        if(!from || !to || from===to)return 1
        const bar=ctx.marketData[ctx.idx]
        if(!bar)return NaN
        return valueAt({symbol:ctx.tickerId,timeframe:ctx.timeframe,realtime:ctx.pine.barstate.isrealtime,
          intraday:!/[DWM]$/.test(ctx.timeframe),openTime:bar.openTime,closeTime:bar.closeTime},
          requestDataset(['currency_rate',from,to,undefined]),'gaps_off',false)
      }
      // PineTS assigns pineVersion after _initializeContext returns.
      Object.defineProperty(ctx,'stockStrategyRate',{get:()=>ctx.pineVersion===6?accountRate:undefined})
    }
    if (ctx.chartStyle==='heikinashi'||usesPriceSpans(ctx.chartStyle??''))
      info.tickerid=nativePineTickerID(internalPineTickerID(ctx.tickerId),'ascending')
    const session=pineTickerContext(ctx.tickerId).session??info.chartSession??'regular'
    info.exchangeHours=session==='extended'?(info.session_extended??info.session):info.session
    bindSessionClose(ctx,String(info.session??''),String(info.exchangeHours??''))
    info.session=session
    const scope=(this as {requestScope?:RequestScope}).requestScope
    // Whether this secondary context's expression needs a request's value:
    // the compiler lists the requests each expression reaches through the
    // variables, conditions and functions it reads (null when it cannot tell).
    const reaches=(from:string,to:string)=>{
      const needs=(ctx.transpiledFn as (Function & {_stockRequestNeeds?:Record<string,string[]|null>})|null)
        ?._stockRequestNeeds?.[requestSite(from)]
      return !needs||needs.includes(requestSite(to))
    }
    const needsRequest=(expression:string)=>!scope||reaches(scope.expression,expression)
    const count=scope?.count??countUniqueRequests(requestLimit)
    const eventsSeen=scope?.eventsSeen??new Set<string>()
    const footprint=scope?.footprint??{}
    if (!scope) {
      mainTicker = String(info.tickerid || ctx.tickerId)
      mainContext = ctx
    } else if(mainContext) {
      // chart.is_* describes the displayed chart even when OHLC comes from a
      // synthetic ticker. Keep the secondary chartStyle for price alignment.
      for(const field of ['is_standard','is_heikinashi','is_kagi','is_linebreak','is_pnf','is_range','is_renko']){
        const descriptor=Object.getOwnPropertyDescriptor(mainContext.pine.chart,field)
        if(descriptor)Object.defineProperty(ctx.pine.chart,field,descriptor)
      }
    }
    info.main_tickerid = mainTicker
    if(pineTickerContext(mainTicker).symbol.startsWith('TWSE_DLY:')){
      // A symbol picker resolves listed stocks to the chart feed's delayed
      // exchange. Literal strings and input.string() keep their spelling.
      const readSymbol=ctx.pine.input.symbol
      ctx.pine.input.symbol=(...args:unknown[])=>{
        const symbol=readSymbol(...args)
        return ctx.pineVersion===6 && typeof symbol==='string' && symbol.startsWith('TWSE:') && taiwanPineTickerPattern.test(symbol)
          ? symbol.replace(/^TWSE:/,'TWSE_DLY:') : symbol
      }
    }
    // PineTS assigns the source version after creating the context. Format the
    // root period on read so that v6 keeps its multiplier inside requests too.
    const mainPeriod = () => (mainContext??ctx).pine.timeframe.period
    Object.defineProperty(ctx.pine.timeframe,'main_period',{configurable:true,get:mainPeriod})
    Object.assign(ctx,{pineTime:(field:'openTime'|'closeTime',args:Parameters<typeof clock.project>[2])=>clock.project(ctx,field,args)})
    if(!ctx.isSecondaryContext)bindings.clear()
    // Slices inherit their parent's declaration and call sites. An expression
    // can appear inside a function with a new call-frame prefix when replayed,
    // so use the compiler's stable trailing parameter ID.
    const periodKeys=new WeakMap<Context,PeriodKeys>()
    Object.assign(ctx,{
      stockRequestDepth:(symbol:string,timeframe:string,value:unknown,limit:number,method:string,expression:string)=>{
        const v6Intrabars=method==='security_lower_tf'&&ctx.pineVersion===6
        const depth=requestHistoryDepth(value,limit,calculatedBars,mainPeriod(),timeframe,v6Intrabars)
        // A nested security() in an imported function can extend the chart's
        // history when it reads the primary candles. A locally written nested
        // request keeps its own calculation window, even on the same symbol.
        if(calculatedBars && (symbol===ctx.tickerId||
          symbol===ctx.tickerId+';standard'&&ctx.chartStyle==='standard') &&
          parsePineTimeframe(timeframe).name===parsePineTimeframe(ctx.timeframe).name){
          const imported=plan(expression)?.imported
          const primary=!ctx.isSecondaryContext || ctx.pineVersion===6 && method==='security' && imported &&
            mainContext && ctx.tickerId===mainContext.tickerId && ctx.chartStyle===mainContext.chartStyle &&
            parsePineTimeframe(ctx.timeframe).name===parsePineTimeframe(mainContext.timeframe).name
          if(primary){
            if(ctx.pineVersion===6)history.includeChartBars(calculatedBars,depth)
            return undefined
          }
          // The nested window is bounded by this secondary context. Sharing
          // its depth with the request that created the context changes both
          // the parent's and child's bar_index on the following replay.
          if(ctx.pineVersion===6&&!imported)return depth
        }
        return history.depth(symbol,timeframe,depth)
      },
      stockFirstIntrabarOutsideWindow:async (symbol:string,timeframe:string,secondary:Context)=>{
        const first=secondary.marketData[0], chart=ctx.marketData[ctx.idx]
        const provider=stockPriceSource(ctx,symbol)
        if(first.openTime<=chart.openTime || timeframe.endsWith('T') || usesPriceSpans(secondary.chartStyle??'') ||
          Array.isArray(provider))return false
        const earlier=await provider.getMarketData(symbol,timeframe,1,undefined,first.openTime-1)
        // Its timestamp is needed for lookahead alignment. Its value remains
        // outside the requested history and cannot warm up the expression.
        const close=earlier.at(-1)?.closeTime
        return close!==undefined && close>chart.openTime && close<=chart.closeTime
      },
      stockCountPriceRequest:(kind:string,expression:string,symbol:string,timeframe:string,...options:unknown[])=>{
        const key=plan(expression)?.quotaKey??expression
        if(scope?.dynamic){
          // A dynamic secondary expression has its own request inventory key.
          // Explicit arguments share that key across secondary contexts, while
          // empty arguments inherit the secondary ticker and timeframe.
          const secondary=JSON.stringify([key,symbol===''?ctx.tickerId:null,timeframe===''?ctx.timeframe:null])
          return count(kind,secondary,symbol,timeframe,...options)
        }
        // Fixed requests bound on the chart may receive resolved arguments
        // during a secondary replay. Count the original invocation once.
        const bound=scope&&bindings.get(kind+':'+expression)
        count(kind,key,bound?.rawSymbol??symbol,bound?.rawTimeframe??timeframe,...options)
      },
      stockRequestCurrency:requestCurrency,
      stockCountFootprint:(ticks:number,valueArea:number,imbalance:number)=>{
        const frame=ctx.timeframe.replace(/^1([DWM])$/,'$1')
        const key=JSON.stringify([ctx.tickerId,frame,ticks,valueArea,imbalance])
        if(footprint.key!==undefined&&footprint.key!==key)
          throw Error('The script executes too many request.footprint() function calls.')
        footprint.key=key
      },
      stockCapturesRequest:(expression:string)=>scope?.expression===expression,
      stockRequestCaptureKey:()=>scope?.expression,
      // An enclosing request's operand is replayed here only when it leads to
      // this context's expression (a nested request site inside it) or this
      // expression needs its value.
      stockRequestEvaluation:(expression:string,needsStaticBinding:boolean)=>
        !!scope?.ancestors.includes(expression)&&(expression===scope.expression||
          reaches(expression,scope.expression)||reaches(scope.expression,expression))||
        (needsStaticBinding&&!dynamicRequests(ctx,scope)),
      stockRequestTicker:requestTicker,
      stockPriceSource:(ticker:string)=>stockPriceSource(ctx,ticker),
      // Raw end-of-day feeds already provide their prior bars. Adjusted feeds
      // also require verified corporate-action coverage for the requested span.
      stockFullSecurityHistory:(ticker:string,frame:string)=>{
        const adjustment=pineTickerContext(ticker).adjustment
        return /[DWM]$/.test(frame)&&(adjustment===undefined||adjustment==='none')
      },
      stockUsesPriceSpans:usesPriceSpans,
      // A bounded historical execution starts with the available financial
      // observation, even when the first chart bar has no new filing.
      stockMergeGaps:(ticker:string,gaps:boolean)=>gaps && !(calculatedBars>0 && ctx.idx===0 &&
        ctx.pineVersion===6 && !ctx.isSecondaryContext && !ctx.pine.barstate.isrealtime && /^FUND:/i.test(ticker)),
      stockPriceSpanIndex:(secondary:Context,lookahead:boolean,gaps:boolean)=>{
        if(ctx.pine.barstate.isrealtime)return
        const economic=!lookahead&&/^1?D$/.test(secondary.timeframe)&&secondary.tickerId.toUpperCase().startsWith('ECONOMICS:')
        const bar=ctx.marketData[ctx.idx],prior=ctx.marketData[ctx.idx-1]
        if(usesPriceSpans(secondary.chartStyle??'')||economic)
          return mergePriceSpan(secondary.marketData,bar.openTime,bar.closeTime,prior?.closeTime,lookahead,gaps&&(!economic||!!prior))
        // A bounded chart starts with the latest confirmed Taiwan candle.
        // Its close may precede the first chart bar even for the same stock.
        if(gaps && !prior && calculatedBars && ctx.pineVersion===6 && !ctx.isSecondaryContext &&
          (crossTaiwanStocks(ctx.tickerId,secondary.tickerId) ||
            !lookahead && taiwanTickerSymbol(ctx.tickerId) && taiwanTickerSymbol(secondary.tickerId)))
          return mergePriceSpan(secondary.marketData,bar.openTime,bar.closeTime,undefined,lookahead,false)
        // A resumed chart candle can see source edges between chart candles.
        // Daily historical lookahead already uses the source calendar below.
        if(gaps && prior && prior.closeTime<bar.openTime && (!lookahead || !/[DWM]$/.test(ctx.timeframe))){
          const chart=taiwanTickerSymbol(ctx.tickerId), source=taiwanTickerSymbol(secondary.tickerId)
          // A suspension can span a weekly close. Deliver it on resumption,
          // even when an adjustment creates a separate request for this stock.
          const intradayToDay=/^\d+$/.test(ctx.timeframe) && /^1?D$/.test(secondary.timeframe)
          const weekClose=ctx.pineVersion===6 && !lookahead && /^(?:\d+|1?D)$/.test(ctx.timeframe) && /^1?W$/.test(secondary.timeframe)
          if(crossTaiwanStocks(ctx.tickerId,secondary.tickerId) || chart && chart===source && (intradayToDay||weekClose))
            return mergePriceSpan(secondary.marketData,lookahead?prior.closeTime:bar.openTime,bar.closeTime,prior.closeTime,lookahead,true)
        }
      },
      stockUsesTaiwanCalendarChild:(symbol:string,timeframe:string)=>usesTaiwanCalendarChild(ctx.tickerId,ctx.timeframe,symbol,timeframe),
      stockCalendarLookahead:(secondary:Context,gaps:boolean)=>calendarLookaheadIndex(ctx,secondary,gaps,periodKeys),
      stockChartRequestSource:()=>chartRequestSource(ctx),
      stockChartRequestIndex:(secondary:Context)=>ctx.idx-(ctx.marketData.length-secondary.marketData.length),
      canNestRequest:(expression:string)=>!!scope&&!isRequestAncestor(scope,expression)&&needsRequest(expression),
      childRequestScope:(expression:string):RequestScope=>({
        dynamic:dynamicRequests(ctx,scope),
        expression,ancestors:[...scope?.ancestors??[],expression],count,eventsSeen,footprint,
      })
    })
    // The pinned compiler leaves a Series unwrapped in unary expressions in
    // conditional branches (e.g. ready ? close : -close). A numeric coercion
    // of a series in Pine reads its value on the current execution bar.
    const seriesPrototype=Object.getPrototypeOf(ctx.data.close)
    if(!Object.hasOwn(seriesPrototype,Symbol.toPrimitive)) Object.defineProperty(seriesPrototype,Symbol.toPrimitive,{
      value(this:{get:(index:number)=>unknown},hint:string) {
        if(hint!=='number')return Object.prototype.toString.call(this)
        const value=this.get(0)
        return typeof value==='number'||typeof value==='boolean'?value:NaN
      }
    })
    installBarState(ctx)
    for(const [kind,names] of Object.entries({dividends:['amount','ex_date','pay_date'],earnings:['time','period_end_time','revenue','eps']})){
      const ns={...ctx.pine[kind]}
      ctx.pine[kind]=ns
      for(const name of names)Object.defineProperty(ns,'future_'+name,{get:()=>{
        const symbol=pineTickerContext(info.tickerid||ctx.tickerId).symbol
        const entry=requestDataset(['forecast',symbol,kind])
        if(entry.error && entry.error.status!==404)throw entry.error
        if(['amount','eps','revenue'].includes(name) && entry.unit && info.currency && entry.unit!==info.currency)
          throw Error('Pine 公司預告的來源幣別 '+entry.unit+' 與商品幣別 '+info.currency+' 不符')
        return entry.forecast?.[name]??NaN
      }})
    }
    const request=ctx.pine.request
    validateRequestTimeframes(request)
    installSeedMerge(ctx)
    bindStaticRequests(ctx,scope,bindings)
    const intraday=!/[DWM]$/.test(ctx.timeframe)
    const minuteWidth=Number(ctx.timeframe)*60_000||undefined
    // Financial series have daily source bars. A limited intraday request needs
    // at least one nominal day, independently of Taiwan's trading-session length.
    const window=scope?ctx.limit:calculatedBars
    const emptyFinancial=intraday && !!window && requestHistoryDepth(undefined,1,window,ctx.timeframe,'1D')===0
    // Apply weekly/monthly ratio precision inside the evaluating context,
    // before a script can scale a ratio or merge it back onto the main chart.
    const financialMerge=emptyFinancial?'empty':/[WM]$/.test(ctx.timeframe)?'aggregate':undefined
    for (const kind of ['financial','dividends','earnings','splits','economic','currency_rate','quandl']) {
      request[kind]=(...params:unknown[])=>series({
        symbol:ctx.tickerId,timeframe:ctx.timeframe,currency:info.currency,openTime:ctx.data.openTime.get(0),closeTime:ctx.data.closeTime.get(0),
        previousCloseTime:ctx.marketData[ctx.idx-1]?.closeTime,previousOpenTime:ctx.marketData[ctx.idx-1]?.openTime,
        nextOpenTime:ctx.marketData[ctx.idx+1]?.openTime,minuteWidth,realtime:ctx.pine.barstate.isrealtime,intraday,
        nativeAccountRate:kind==='currency_rate' && taiwanMarket && ctx.pineVersion===6,
        financialMerge:kind==='financial' && ctx.pineVersion===6?financialMerge:undefined,
      },kind,params,count,ctx.peekId(),dynamicRequests(ctx,scope)?eventsSeen:undefined)
    }
    return ctx
  }
  return {
    clock,
    setRequestLimit(limit:PineRequestLimit){requestLimit=limit},
    setCalculatedBars(count:number){calculatedBars=count},
    chartBars:()=>history.chartBars(calculatedBars),
    readLegacyEvent:(kind:string,raw:unknown[],bar:PineRequestBar)=>series(bar,kind,raw),
    resetForecasts(){
      for(const [key,entry] of datasets)if(entry.args[0]==='forecast')datasets.delete(key)
    },
    resetRequestHistory:history.reset,
    hasPending:()=>pending.size>0||history.pending(),
    async hydrate() {
      if(history.pending())dropNestedRequests()
      history.acknowledge()
      await Promise.all(Array.from(pending,loadDataset))
    },
    restore(){prototype._initializeContext=initialize}
  }
}
