import {parsePineTimeframe,periodEnd} from './pine-periods'
import {exchangeDate} from './pine-session-clock'
import {pineTickerContext} from './pine-tickers'

export type DailyLookahead = (close:number,previousClose:number|undefined,timezone:string,gaps:boolean)=>number|undefined

type PriceSpan = {openTime: number; closeTime: number; observedCloseTime?: number}

export function usesPriceSpans(style: string) {
  return /^(?:linebreak|kagi|renko|pnf)-/.test(style)
}

export function taiwanTickerSymbol(ticker: string) {
  const symbol = pineTickerContext(ticker).symbol.toUpperCase().replace(/^TWSE_DLY:/, 'TWSE:')
  return /^(?:TWSE|TPEX):[^;]+/.exec(symbol)?.[0]
}

export function crossTaiwanStocks(chart: string, source: string) {
  const a = taiwanTickerSymbol(chart), b = taiwanTickerSymbol(source)
  return !!a && !!b && a.split(':')[1] !== b.split(':')[1]
}

export function usesTaiwanCalendarChild(chart: string, chartFrame: string, source: string, sourceFrame: string) {
  return /[WM]$/.test(chartFrame) && /^1?D$/.test(sourceFrame) && !!taiwanTickerSymbol(chart) && !!taiwanTickerSymbol(source)
}

// A price line can end just before the next exchange session opens. With
// gaps_on, that closing update belongs to the first chart bar able to see it.
export function mergePriceSpan(source: readonly PriceSpan[], open: number, close: number, previousClose: number|undefined,
  lookahead: boolean, gaps: boolean) {
  const edge=(span:PriceSpan)=>lookahead?span.openTime:span.observedCloseTime??span.closeTime
  let first=0,last=source.length
  while(first<last) {
    const mid=(first+last)>>>1, stamp=edge(source[mid])
    if(lookahead?stamp<close:stamp<=close)first=mid+1
    else last=mid
  }
  const i=first-1
  if(i<0||!gaps)return i
  const stamp=edge(source[i])
  return (lookahead?stamp>=open:stamp>(previousClose??open))?i:-1
}

// A source overnight candle belongs to the trading date it ends. Weekly
// and monthly candles belong to their calendar period even when a holiday
// delays the first trade. The projected value still uses the actual OHLCV.
export function createDailyLookahead(timeframe:string,timezone:string,closes:Iterable<number|undefined>):DailyLookahead|undefined {
  const {unit,multiplier}=parsePineTimeframe(timeframe)
  const calendarPeriod=unit==='W'||unit==='M'
  if(!calendarPeriod&&!(unit==='D'&&multiplier===1))return
  const key=(day:string)=>calendarPeriod?periodEnd(day,unit,multiplier):day
  const keys:string[]=[]
  for(const close of closes){
    const day=exchangeDate((close??NaN)-1,timezone)
    if(day===undefined)return
    keys.push(key(day))
  }
  return (close,previousClose,chartZone,gaps)=>{
    const day=exchangeDate(close-1,chartZone)
    if(day===undefined)return
    const target=key(day)
    let lo=0,hi=keys.length
    while(lo<hi){
      const mid=(lo+hi)>>>1
      if(keys[mid]<=target)lo=mid+1
      else hi=mid
    }
    const index=lo-1
    if(!gaps)return index
    if(keys[index]!==target)return -1
    if(!calendarPeriod)return index
    const previous=exchangeDate((previousClose??NaN)-1,chartZone)
    if(previous!==undefined)return key(previous)===target?-1:index
    // When history begins partway through a period, the caller falls back to
    // the source open edge to identify an arrival on the first chart candle.
    const previousDay=new Date(Date.parse(day+'T00:00:00Z')-86_400_000).toISOString().slice(0,10)
    if(key(previousDay)!==target)return index
  }
}
