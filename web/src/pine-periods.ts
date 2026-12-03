import type { PineBar } from './pine-data.ts'
import { pineTickerContext } from './pine-tickers.ts'

export type PineUnit = '' | 'D' | 'W' | 'M' | 'S' | 'T'
export type PineTimeframe = `${number}${PineUnit}`
export interface SessionDate { date: string; open: boolean | null; multi_day_open?: boolean }
export const multiDayOpen = (date: SessionDate) => date.multi_day_open ?? date.open

export function parsePineTimeframe(value: string) {
  const match = /^(\d*)([DWMST]?)$/.exec(value)
  const unit = match?.[2] as PineUnit
  const multiplier = Number(match?.[1] || 1)
  const maximum = {'':1440,D:365,W:52,M:12,S:45,T:1000}
  if (!match || !value || multiplier < 1 || multiplier > maximum[unit]
    || (unit === 'S' && ![1,5,10,15,30,45].includes(multiplier))
    || (unit === 'T' && ![1,10,100,1000].includes(multiplier))) {
    throw Error('Pine 週期語法無效：' + value)
  }
  return {name: String(multiplier) + unit as PineTimeframe, unit, multiplier}
}

// PineTS binds positional arguments and a trailing named-options object. Its
// permissive timeframe parser otherwise accepts aliases and rejects valid ticks.
export function validateRequestTimeframes(request: Record<string,unknown>) {
  const unwrap = (value: unknown) => Array.isArray(value) && value.length === 2 && typeof value[1] === 'string' ? value[0] : value
  for (const name of ['security','security_lower_tf']) {
    const execute = request[name] as (...params: unknown[])=>unknown
    request[name] = (...args: unknown[]) => {
      const options = unwrap(args.at(-1))
      const argument = (name:string,index:number) => {
        const slot=unwrap(options && typeof options === 'object' && Object.hasOwn(options,name) ? options[name] : args[index])
        return slot && typeof slot.get === 'function' ? slot.get(0) : slot
      }
      const symbol=argument('symbol',0)
      if(typeof symbol==='string'&&(symbol.startsWith('={')||symbol.includes(';')))pineTickerContext(symbol)
      const slot=argument('timeframe',1)
      if (typeof slot === 'string' && slot) parsePineTimeframe(slot)
      return execute.apply(request,args)
    }
  }
}

const dayMs = 86400000
const dateKey = (time: number) => new Date(time).toISOString().slice(0,10)
export const firstMonday = (year: number) => {
  const first = year>=0 && year<100 ? new Date(0).setUTCFullYear(year,0,1) : Date.UTC(year,0,1)
  return first + ((8-new Date(first).getUTCDay())%7)*dayMs
}

// Higher timeframe bars reset annually. Partial weeks at New Year belong to
// the preceding year's final weekly block through the first full Monday.
export function periodBounds(time: number, unit: 'M'|'W', count: number) {
  const d = new Date(time)
  let year = d.getUTCFullYear()
  if (unit === 'M') {
    const month = Math.floor(d.getUTCMonth()/count)*count
    return {start:Date.UTC(year,month,1),end:Date.UTC(year,Math.min(12,month+count),1)}
  }
  if (time < firstMonday(year)) year--
  const anchor = firstMonday(year), duration = count*7*dayMs
  const start = anchor + Math.floor((time-anchor)/duration)*duration
  return {start,end:Math.min(start+duration,firstMonday(year+1))}
}

export function periodEnd(date: string, unit: 'M'|'W', count: number) {
  return dateKey(periodBounds(Date.parse(date+'T00:00:00Z'),unit,count).end-dayMs)
}

function appendBar(target: PineBar, row: PineBar) {
  target.close = row.close
  target.closeTime = row.closeTime
  target.high = target.high == null || row.high == null ? null : Math.max(target.high,row.high)
  target.low = target.low == null || row.low == null ? null : Math.min(target.low,row.low)
  target.volume = target.volume == null || row.volume == null ? null : target.volume + row.volume
  target.missing ||= row.missing || row.gapBefore
  target.forming = row.forming
}

export const sessionOpen = (date: string) => Date.parse(date + 'T09:00:00+08:00')
// Pine uses the end of continuous trading as the chart's regular-session
// timestamp. The daily OHLCV feed still carries the exchange closing print.
export const sessionClose = (date: string, market: string, session?: string) =>
  Date.parse(date + (market === 'emerging' || market === 'twse' && session === 'extended'
    ? 'T15:00:00+08:00' : 'T13:25:00+08:00'))

export function aggregateMinuteBars(rows: PineBar[], count: number, marketAt: (date: string)=>string, now: number) {
  const result: PineBar[] = [], ends = new Map<string, number>()
  const width = count * 60_000
  for (const row of rows) {
    const key = row.date + row.session
    const end = row.session === 'afterhours' ? Date.parse(row.date+'T14:31:00+08:00') : sessionClose(row.date, marketAt(row.date))
    // A delayed closing auction can extend a particular session.
    ends.set(key, Math.max(ends.get(key) ?? end, row.openTime))
  }
  for (const row of rows) {
    const anchor = row.session === 'afterhours' ? Date.parse(row.date+'T14:30:00+08:00') : sessionOpen(row.date)
    const end = ends.get(row.date+row.session)!
    // A closing auction stamped exactly at the session close belongs to its
    // last candle. No new outside-session bar is fabricated for the print.
    const start = anchor + Math.floor((Math.min(row.openTime,end-1)-anchor)/width)*width
    let bar = result.at(-1)
    if (!bar || bar.openTime !== start || bar.session !== row.session) {
      bar = {...row, openTime:start}
      result.push(bar)
    } else appendBar(bar,row)
    bar.closeTime = Math.min(start+width,end)
    bar.forming = row.forming || (now >= start && now < bar.closeTime)
  }
  return result
}

export function aggregateDaily(rows: PineBar[], endOf: (date:string)=>string, cutoff: string, calendar: SessionDate[], market: string, session?: string) {
  const out: PineBar[] = []
  let previousEnd = ''
  for (const row of rows) {
    const end = endOf(row.date)
    if (end !== previousEnd) {
      out.push({...row})
      previousEnd = end
    } else appendBar(out[out.length-1],row)
  }
  const bar = out.at(-1), lastDate = rows.at(-1)?.date
  if (bar && lastDate) {
    for (const day of calendar) {
      if (day.date <= lastDate || day.date > previousEnd || day.open === false) continue
      if (day.date > cutoff) bar.forming = true
      if (day.date <= cutoff) bar.missing = true
      bar.closeTime = sessionClose(day.date,market,session)
    }
  }
  return out
}

export function calendarPeriodSpans(calendar: SessionDate[], endOf: (date:string)=>string) {
  const periods = new Map<string,{start:string;end:string}>()
  for(const date of calendar){
    if(date.open!==true)continue
    const key=endOf(date.date)
    const prior=periods.get(key)
    if(prior)prior.end=date.date
    else periods.set(key,{start:date.date,end:date.date})
  }
  return periods
}

// A stock's missing quote is not a market holiday. Use exchange sessions,
// including those before its first bar, for the multi-day ordinal.
export function tradingDaySpans(calendar: SessionDate[], rows: PineBar[], count: number, cutoff: string) {
  const datesWithBars = new Set(rows.map(row=>row.date))
  const lastDateByYear = new Map(rows.map(row=>[row.date.slice(0,4),row.date]))
  const spans = new Map<string,{start:string;end:string}>()
  let year = '', sessions: string[] = []
  function flush() {
    if (!sessions.length) return
    const span = {start:sessions[0],end:sessions[sessions.length-1]}
    for (const session of sessions) spans.set(session,span)
    sessions = []
  }
  for (const day of calendar) {
    const y = day.date.slice(0,4)
    const lastDate=lastDateByYear.get(y)
    if (!lastDate) continue
    if (y !== year) {flush(); year = y}
    // Once the period containing the stock's final observed bar is closed,
    // later dates in that year cannot affect the requested series.
    if (day.date>lastDate && spans.has(lastDate)) continue
    const open = multiDayOpen(day)
    if (open === false && !datesWithBars.has(day.date)) continue
    if (open == null && day.date <= cutoff && !datesWithBars.has(day.date)) {
      throw Error('交易日曆未確認 ' + day.date + '，無法決定 ' + count + 'D 的交易日邊界')
    }
    sessions.push(day.date)
    if (sessions.length === count) flush()
  }
  flush()
  return (date: string) => {
    const span = spans.get(date)
    if (!span) throw Error('交易日曆缺少 ' + date)
    return span
  }
}
