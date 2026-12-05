import type { FootprintBar, FootprintLevel, FootprintRange, FootprintSource } from '@luxalgo/vela-pinets'
import type { MarketDataFeed, OHLCV } from '@luxalgo/vela'
import { parsePineTicker, type PineRead } from './pine-data.ts'
import { parsePineTimeframe } from './pine-periods.ts'
import { pineTickerContext } from './pine-tickers.ts'
import { taipeiDate } from './realtime.ts'

interface TapeLevel { date: string; minute?: number; time?: number; ambiguous?: boolean; price: number; buy: number; sell: number; unknown: number }
type TimedBar = OHLCV & {closeTime?:number; missing?:boolean; gapBefore?:boolean; forming?:boolean}
type FootprintFeed = MarketDataFeed & {lookupSymbolInfo(ticker:string):Promise<Record<string, unknown>>}

function usable(row:TimedBar) {
  return !row.missing && [row.open,row.high,row.low,row.close,row.volume].every(Number.isFinite) &&
    row.volume! >= 0 && row.low > 0 && row.low <= Math.min(row.open,row.close) &&
    row.high >= Math.max(row.open,row.close)
}

// The native one-tick price rows use the lower edge of each price interval.
// A flat print at an exact boundary belongs to the interval ending there.
function addIntrabar(levels:Map<number,FootprintLevel>, bar:TimedBar, tick:number, side:number, ticksPerRow:number) {
  const low = bar.low / tick, high = bar.high / tick
  // Work with the feed's quoted decimals before taking floor/ceil.
  const lastTick = Math.ceil(Number(high.toFixed(8)))
  const firstTick = Math.min(lastTick-1,Math.floor(Number(low.toFixed(8))))
  const top = Math.ceil(lastTick/ticksPerRow), bottom=Math.floor(firstTick/ticksPerRow)
  const volume = bar.volume!
  let remaining = volume
  for (let slot=bottom; slot<top; slot++) {
    const overlap = Math.min(lastTick,(slot+1)*ticksPerRow)-Math.max(firstTick,slot*ticksPerRow)
    const fraction = volume*overlap/(lastTick-firstTick)
    const share = Number.isInteger(volume) ? Math.round(fraction) : fraction
    const amount = slot===top-1 ? remaining : Math.min(share,remaining)
    remaining -= amount
    let level = levels.get(slot)
    if (!level) {
      level = {price:Number((slot*ticksPerRow*tick).toFixed(8)),buyVolume:0,sellVolume:0}
      levels.set(slot,level)
    }
    if (side>0) level.buyVolume += amount
    else level.sellVolume += amount
  }
}

export function intrabarFootprints(parents:TimedBar[], children:TimedBar[], tick:number, history:TimedBar[]=[], ticksPerRow=1):FootprintBar[] {
  if (!children.length || !Number.isFinite(tick) || tick<=0 || !Number.isSafeInteger(ticksPerRow) || ticksPerRow<1) return []
  let previousClose=NaN, side=0
  function classify(row:TimedBar) {
    if (!usable(row)) { previousClose=NaN; side=0; return }
    if (row.gapBefore) { previousClose=NaN; side=0 }
    side = Math.sign(row.close-row.open) || Math.sign(row.close-previousClose) || side
    previousClose=row.close
  }
  for (const row of history) classify(row)
  const result:FootprintBar[]=[]
  let cursor=0
  for (const parent of parents) {
    const until=parent.closeTime
    if (until==null || until<=parent.time) continue
    while (cursor<children.length && children[cursor].time<parent.time) classify(children[cursor++])
    const start=cursor, levels=new Map<number,FootprintLevel>()
    let complete=true
    while (cursor<children.length && children[cursor].time<until) {
      const row=children[cursor++]
      classify(row)
      if (!usable(row) || (!side && row.volume!==0) || row.closeTime==null || row.closeTime>until ||
          row.gapBefore && row.time>parent.time) { complete=false; continue }
      addIntrabar(levels,row,tick,side,ticksPerRow)
    }
    if (!levels.size || !complete) continue
    // A bounded source window may start or end in the middle of a chart bar.
    if (start===0 && children[start].time>parent.time && (!history.length || history.at(-1)!.time>=parent.time) ||
        cursor===children.length && children[cursor-1].closeTime!<until && !parent.forming) continue
    result.push({openTime:parent.time,levels:[...levels.values()].sort((a,b)=>a.price-b.price)})
  }
  return result
}

async function aggregatedFootprints(feed:FootprintFeed, symbol:string, frames:string[], bars:TimedBar[],
  tick:number, ticksPerRow:number, cutoff:string, signal:AbortSignal) {
  let pending=bars
  const result:FootprintBar[]=[]
  const cutoffEnd=Date.parse(cutoff+'T23:59:59.999+08:00')
  for (const timeframe of frames) {
    if (!pending.length) break
    signal.throwIfAborted()
    const first=pending[0].time, last=pending.at(-1)!
    const to=Math.min((last.closeTime??last.time+1)-1,cutoffEnd)
    if (first>to) break
    const config={symbol,timeframe}
    let children:TimedBar[]
    try { children=await feed.loadRange!(config,{from:first,to,limit:200_000}) }
    catch (error) {
      if (error instanceof Error && error.name==='DataUnavailableError') continue
      throw error
    }
    if (!children.length) continue
    const head=children[0]
    let history:TimedBar[]=[]
    if (head.close===head.open && !head.gapBefore) {
      // Resolve the direction of an opening flat from preceding trades, even
      // when the requested window starts at a new session or on a tail poll.
      for (const limit of [1,32,1024,200_000]) {
        history=await feed.loadRange!(config,{to:head.time-1,limit})
        if (!history.length || history.length<limit || history.some((b,i)=>
          b.missing || b.gapBefore || b.open!==b.close || b.close!==(history[i+1]??head).close)) break
      }
    }
    const filled=intrabarFootprints(pending,children,tick,history,ticksPerRow)
    const times=new Set(filled.map(b=>b.openTime))
    pending=pending.filter(b=>!times.has(b.time))
    for (const bar of filled) result.push(bar)
  }
  return result.sort((a,b)=>a.openTime-b.openTime)
}

export function matchTapeToBars(bars: (OHLCV & { closeTime?: number })[], rows: TapeLevel[]): FootprintBar[] {
  // Both sequences are chronological. A partial tape is not a zero footprint.
  const result: FootprintBar[] = []
  let cursor = 0
  for (const bar of bars) {
    const until = bar.closeTime
    if (until == null || bar.volume == null || !Number.isFinite(bar.volume) || bar.volume <= 0) continue
    const levels = new Map<number, FootprintLevel>()
    let total = 0, classified = true
    while (cursor < rows.length) {
      const row = rows[cursor]
      const time = row.time ?? (Date.parse(row.date + 'T00:00:00+08:00') + (row.minute ?? NaN) * 60_000)
      if (!Number.isFinite(time)) throw Error('逐筆分布缺少有效時間')
      if (time >= until) break
      cursor++
      if (time < bar.time) continue
      const level = levels.get(row.price) || { price: row.price, buyVolume: 0, sellVolume: 0 }
      level.buyVolume += row.buy
      level.sellVolume += row.sell
      levels.set(row.price, level)
      total += row.buy + row.sell + row.unknown
      if (row.unknown || row.ambiguous || !(row.price > 0)) classified = false
    }
    if (classified && total === bar.volume) result.push({ openTime: bar.time, levels: [...levels.values()].sort((a,b) => a.price-b.price) })
  }
  return result
}

/** A FinMind tape download the site queued for days without one. */
export type TapeDownload = {job: number; days: number; from: string; to: string}

export function footprintSource(cutoff: string, feed: FootprintFeed, read: PineRead, signal: AbortSignal,
  onDownload?: (symbol: string, download: TapeDownload) => void): FootprintSource {
  return async (symbol, timeframe, request) => {
    const {ticksPerRow=1,...range}=request as FootprintRange & {ticksPerRow?:number}
    const {unit,multiplier} = parsePineTimeframe(timeframe)
    let bars: OHLCV[]
    try {
      bars = await feed.loadRange!({symbol, timeframe}, { ...range, ...(range.to == null ? {} : {to: range.to - 1}) })
    } catch (error) {
      if (unit === 'T' && error instanceof Error && error.name === 'DataUnavailableError') return []
      throw error
    }
    if (!bars.length) return []
    const info = await feed.lookupSymbolInfo(symbol)
    if (typeof info.tickerid !== 'string') return []
    if (unit!=='S' && unit!=='T') {
      if (typeof info.mintick!=='number' || !(info.mintick>0)) return []
      const frames=unit==='W'||unit==='M'?['60']:unit==='D'?['1','60']:
        multiplier>=60?['1S','1','60']:['1S','1']
      return aggregatedFootprints(feed,symbol,frames,bars,info.mintick,ticksPerRow,cutoff,signal)
    }
    const {prefix,code}=parsePineTicker(pineTickerContext(info.tickerid).symbol)
    const path = '/pine-tape/' + encodeURIComponent(prefix ? prefix+':'+code : code)
    const first = taipeiDate(bars[0].time)
    const last = taipeiDate((bars.at(-1) as OHLCV & {closeTime?: number}).closeTime ?? bars.at(-1)!.time)
    const end = last < cutoff ? last : cutoff
    const dates = await read<{items:{date:string}[];pending?:TapeDownload|null}>(path+'?'+new URLSearchParams({from:first,to:end,group:'dates'}), { signal })
    // Days still downloading stay without a footprint (na), as on a chart
    // without tape data; the page tells the user to apply the script again.
    if (dates.pending) onDownload?.(code, dates.pending)
    const rows: TapeLevel[] = []
    for (const {date} of dates.items || []) {
      if (date < first || date > end) continue
      const group = unit === 'S' ? 'levels' : 'prints'
      const query = new URLSearchParams({from:date, to:date, group})
      if (unit === 'S') query.set('seconds', String(multiplier))
      const data = await read<{items:TapeLevel[]}>(path+'?'+query, {signal})
      for (const row of data.items || []) rows.push(row)
    }
    return matchTapeToBars(bars, rows)
  }
}
