import {Context, type Session,type SecurityCandle} from 'openpinescript'
import type {ExecutionRequest, OHLCV,SymbolInfo} from '@luxalgo/vela/plugin'
import {parsePineTimeframe} from './pine-periods'
import {projectExplicitSession} from './pine-session-clock'
import {internalPineTickerID,pineTickerContext} from './pine-tickers'
import {createDailyLookahead,crossTaiwanStocks,mergePriceSpan,usesPriceSpans,usesTaiwanCalendarChild,type DailyLookahead} from './pine-request-calendar'
import type {installPineRequests,PineRequestBar} from './pine-requests'

type Host = ReturnType<typeof installPineRequests>
type LegacyRequest = ExecutionRequest & {market:ExecutionRequest['market'] & {lookupSymbol?:(symbol:string)=>Promise<SymbolInfo>}}
type Candle = OHLCV & {closeTime?:number;forming?:boolean;syntheticIndex?:number;pendingClose?:boolean}
type Frame = {candles:SecurityCandle[]; instants:Map<number,PineRequestBar>;dailyLookahead?:DailyLookahead;
  spans?:{openTime:number;closeTime:number}[];multiDay?:boolean;priceSpans?:boolean}
type External = {symbol:string;timeframe:string;frame?:Frame;error?:Error & {status?:number};
  calendar?:boolean;needsInfo?:boolean;info?:SymbolInfo|null}
type SymbolField = 'mintick'|'type'|'currency'|'description'|'basecurrency'
const priorQueries=new WeakMap<Session,Map<string,External>>()
interface LegacyData {
  readBars(this:Context,symbol:string,timeframe:string,ignore:boolean,lookahead:boolean):SecurityCandle[]
  symbolField(this:Context,field:SymbolField):number|string|undefined
  clock(this:Context):PineRequestBar|undefined
  periodOpen(this:Context,timeframe:unknown):number|undefined
  dailyLookahead(this:Context,symbol:string,timeframe:string,gaps:boolean):number|undefined
  priceSpanIndex(this:Context,symbol:string,timeframe:string,lookahead:boolean,gaps:boolean):number|undefined
  usesCalendarChild(this:Context,symbol:string,timeframe:string):boolean
  sessionTime(this:Context,field:'openTime'|'closeTime',timeframe:string,session:string,timezone:string):number|undefined
  event(this:Context,kind:string,args:unknown[]):number
}

function marketFrame(symbol:string,timeframe:string,input:Candle[],timezone?:string|null):Frame {
  const candles=input.map(b=>({...b,volume:b.volume??NaN}))
  const instants=new Map<number,PineRequestBar>()
  const intraday=!/[DWM]$/.test(timeframe)
  const internal=internalPineTickerID(symbol)
  const span=usesPriceSpans(internal.slice(internal.lastIndexOf(';')+1))
  const {unit,multiplier}=parsePineTimeframe(timeframe)
  const multiDay=!span && unit==='D' && multiplier>1 && /^(TWSE(?:_DLY)?|TPEX):/i.test(symbol)
  const minuteWidth=Number(timeframe)*60_000||undefined
  for (let i=0;i<candles.length;i++) {
    const bar=candles[i]
    if (bar.closeTime!=null) instants.set(bar.time,{
      symbol,timeframe,openTime:bar.time,closeTime:bar.closeTime,previousCloseTime:candles[i-1]?.closeTime,
      previousOpenTime:candles[i-1]?.time,nextOpenTime:candles[i+1]?.time,minuteWidth,realtime:!!bar.forming,intraday,
      pendingClose:span&&(bar.pendingClose??bar.forming),
    })
  }
  const dailyLookahead=timezone && !candles.some(bar=>bar.syntheticIndex!=null)
    ? createDailyLookahead(timeframe,timezone,candles.map(bar=>bar.closeTime)) : undefined
  const taiwan=/^(?:TWSE(?:_DLY)?|TPEX):/i.test(symbol)
  const spans=span||multiDay||taiwan&&candles.every(bar=>Number.isFinite(bar.closeTime))
    ? candles.map(bar=>({openTime:bar.time,closeTime:bar.closeTime??NaN})) : undefined
  return {candles,instants,dailyLookahead,spans,multiDay,priceSpans:span}
}

// Only the worker's synchronous native VM reads this scope. Compilation does
// a one-bar probe on a temporary context, without triggering any host calls.
export function createLegacyData(session:Session,request:LegacyRequest, host:Host) {
  const primarySymbol=String(request.market.symbolInfo?.tickerid || request.market.symbol)
  const primaryPeriod=parsePineTimeframe(request.market.timeframe).name
  const primary=marketFrame(primarySymbol,primaryPeriod,request.bars)
  // Refresh known secondary feeds before the live tick. A discovery run that
  // executes and then discards that same tick would lose native varip state.
  const fetched=priorQueries.get(session)??new Map<string,External>()
  priorQueries.set(session,fetched)
  const pending=new Set<External>()
  if(request.mode==='live') for(const entry of fetched.values()) pending.add(entry)
  const key=(symbol:string,period:string)=>JSON.stringify([symbol,period])
  function frame(symbol:string,period:string) {
    if ((symbol===primarySymbol || symbol===request.market.symbol) && period===primaryPeriod) return primary
    return fetched.get(key(symbol,period))?.frame
  }
  const getField=(info:SymbolInfo|null|undefined,field:SymbolField)=>{
    const value=info?.[field]
    return typeof value==='number'||typeof value==='string'?value:undefined
  }
  function currentInfo(ctx:Context) {
    if(ctx.symbol===primarySymbol||ctx.symbol===request.market.symbol)return request.market.symbolInfo
    const entry=fetched.get(key(ctx.symbol,parsePineTimeframe(ctx.resolution).name))
    if(entry&&entry.info===undefined&&!entry.needsInfo){
      entry.needsInfo=true
      pending.add(entry)
    }
    return entry?.info
  }
  const runtime:LegacyData = {
    readBars(symbol,timeframe,ignore,lookahead) {
      symbol ||= this.symbol
      const period=parsePineTimeframe(timeframe).name
      const ready=frame(symbol,period)
      if (ready===primary) return ready.candles
      const id=key(symbol,period)
      let entry=fetched.get(id)
      if (!entry) {
        if(fetched.size>=64) throw Error('單一腳本請求的不同商品與週期已超過 64 組')
        entry={symbol,timeframe:period}; fetched.set(id,entry); pending.add(entry)
      }
      if(!entry.calendar && lookahead && !this.is_realtime && /^1?D$/.test(String(this.resolution)) &&
        (period==='1D'||/[WM]$/.test(period))){
        entry.calendar=true
        pending.add(entry)
      }
      if(ready)return ready.candles
      if (entry.error && !(ignore && entry.error.status===404)) throw entry.error
      return []
    },
    symbolField(field) {
      return getField(currentInfo(this),field)
    },
    clock() {
      return frame(this.symbol,parsePineTimeframe(this.resolution).name)?.instants.get(this.time)
    },
    periodOpen(timeframe) {
      if(typeof timeframe!=='string'||!timeframe)return
      const bar=runtime.clock.call(this)
      if(!bar)return
      const info=currentInfo(this)
      if(!info)return
      const session=pineTickerContext(this.symbol).session??request.market.session
      const exchangeHours=session==='extended'?(info.session_extended??info.session):info.session
      return host.clock.project({idx:0,timeframe:this.resolution,marketData:[bar],
        pine:{syminfo:{timezone:info.timezone,type:info.type,exchangeHours}}},'openTime',{timeframe})
    },
    dailyLookahead(symbol,timeframe,gaps) {
      if(!/^1?D$/.test(String(this.resolution)))return
      const primaryBar=runtime.clock.call(this)
      if(primaryBar)return frame(symbol||this.symbol,parsePineTimeframe(timeframe).name)?.dailyLookahead?.(
        primaryBar.closeTime,primaryBar.previousCloseTime,this.timezone,gaps)
    },
    priceSpanIndex(symbol,timeframe,lookahead,gaps) {
      if(this.is_realtime)return
      const source=frame(symbol||this.symbol,parsePineTimeframe(timeframe).name)
      const primaryBar=runtime.clock.call(this)
      if(!source?.spans||!primaryBar)return
      const {openTime,closeTime,previousCloseTime}=primaryBar
      if(source.multiDay){
        if(lookahead && gaps && this.timezone==='Asia/Taipei')
          return mergePriceSpan(source.spans,previousCloseTime??openTime,closeTime,undefined,true,true)
        return
      }
      if(source.priceSpans)return mergePriceSpan(source.spans,openTime,closeTime,previousCloseTime,lookahead,gaps)
      if(previousCloseTime!==undefined && previousCloseTime<openTime && (!lookahead||primaryBar.intraday) &&
        crossTaiwanStocks(this.symbol,symbol))
        return mergePriceSpan(source.spans,lookahead?previousCloseTime:openTime,closeTime,previousCloseTime,lookahead,gaps)
    },
    usesCalendarChild(symbol,timeframe) {
      return usesTaiwanCalendarChild(this.symbol,String(this.resolution),symbol,timeframe)
    },
    sessionTime(field,timeframe,spec,timezone) {
      const target=parsePineTimeframe(timeframe||this.resolution)
      const bounds=projectExplicitSession(this.time,target,spec,timezone||this.timezone,'23456')
      return bounds===undefined?undefined:bounds?.[field==='openTime'?'start':'end']??NaN
    },
    event(kind,args) {
      const bar=runtime.clock.call(this)
      if (!bar) return NaN
      const params=args.map(value=>typeof value==='string' && value.startsWith('barmerge.') ? value.slice(9) : value)
      const gapsIndex=kind==='financial'?3:kind==='quandl'?1:2
      if(typeof params[gapsIndex]==='boolean')params[gapsIndex]=params[gapsIndex]?'gaps_on':'gaps_off'
      if(['dividends','earnings','splits'].includes(kind)&&typeof params[3]==='boolean')
        params[3]=params[3]?'lookahead_on':'lookahead_off'
      return host.readLegacyEvent(kind,params,{...bar,realtime:this.is_realtime||bar.realtime})
    },
  }
  return {
    withContext<T>(evaluate:()=>T):T {
      const prototype=Context.prototype as Context & {stockLegacyEvent?:LegacyData['event'];stockLegacyBars?:LegacyData['readBars'];
        stockLegacySymbolField?:LegacyData['symbolField'];
        stockLegacyBar?:LegacyData['clock'];stockLegacyPeriodOpen?:LegacyData['periodOpen'];stockLegacySessionTime?:LegacyData['sessionTime'];
        stockLegacyDailyLookahead?:LegacyData['dailyLookahead'];stockLegacyPriceSpanIndex?:LegacyData['priceSpanIndex'];
        stockLegacyUsesCalendarChild?:LegacyData['usesCalendarChild']}
      prototype.stockLegacyEvent=runtime.event
      prototype.stockLegacyBars=runtime.readBars
      prototype.stockLegacySymbolField=runtime.symbolField
      prototype.stockLegacyBar=runtime.clock
      prototype.stockLegacyPeriodOpen=runtime.periodOpen
      prototype.stockLegacySessionTime=runtime.sessionTime
      prototype.stockLegacyDailyLookahead=runtime.dailyLookahead
      prototype.stockLegacyPriceSpanIndex=runtime.priceSpanIndex
      prototype.stockLegacyUsesCalendarChild=runtime.usesCalendarChild
      try {return evaluate()} finally {
        delete prototype.stockLegacyEvent
        delete prototype.stockLegacyBars
        delete prototype.stockLegacySymbolField
        delete prototype.stockLegacyBar
        delete prototype.stockLegacyPeriodOpen
        delete prototype.stockLegacySessionTime
        delete prototype.stockLegacyDailyLookahead
        delete prototype.stockLegacyPriceSpanIndex
        delete prototype.stockLegacyUsesCalendarChild
      }
    },
    hasPending:()=>pending.size>0||host.hasPending()||host.clock.pending(),
    async hydrate() {
      await Promise.all([host.hydrate(),host.clock.hydrate(),...Array.from(pending,async entry=>{
        try {
          if(!request.fetchSeries) throw Error('舊版 Pine 次級行情來源未連線')
          const last=request.bars.at(-1) as Candle|undefined
          const to=last?.closeTime==null?last?.time??0:last.closeTime-1
          const bars=await request.fetchSeries(entry.symbol,entry.timeframe,{to})
          if(bars.length && (entry.calendar||entry.needsInfo) && entry.info===undefined){
            const chart=entry.symbol===primarySymbol||entry.symbol===request.market.symbol
            entry.info=(chart?request.market.symbolInfo:await request.market.lookupSymbol?.(entry.symbol))??null
          }
          entry.frame=marketFrame(entry.symbol,entry.timeframe,bars,entry.calendar?entry.info?.timezone:undefined)
          entry.error=undefined
        } catch(e) {entry.frame=undefined;entry.error=e instanceof Error?e:Error(String(e))}
        finally {pending.delete(entry)}
      })])
    },
  }
}
