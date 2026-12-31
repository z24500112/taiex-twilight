// 股市行事曆 (user, 2026-12-31): the days the stock market is closed and what
// else falls on a day, as the page and 盤後總覽 show them. The server says
// what each day is (internal/marketcalendar).
export type DayKind = 'holiday'|'new_year'|'settlement'|'disaster'|'open'|'weekend'
export type EventKind = 'expiry'|'revenue'|'report'|'dividend'|'conference'
export type CalendarEvent = {kind:EventKind;title:string;note?:string;symbol?:string;name?:string;moved_from?:string}
export type CalendarDay = {date:string;open:boolean|null;kind?:DayKind;expected?:boolean;name?:string;note?:string;url?:string;announced_at?:string;events?:CalendarEvent[]}
export type Closure = {from:string;to:string;reopens:string;names:string[];disaster?:boolean;expected?:boolean;text:string}
export type CalendarSummary = {date:string;today:CalendarDay;now?:Closure;next?:Closure;text:string}
export type CalendarData = {today:string;summary:CalendarSummary;first_year:number;published:number[];days?:CalendarDay[];updated?:Partial<Record<'schedule'|'news'|'work'|'dividends',string>>}

export const weekdays = ['日','一','二','三','四','五','六']
export const kindNames:Record<DayKind,string> = {holiday:'國定假日與補假',new_year:'春節',settlement:'不交易，只辦交割',disaster:'颱風與天然災害',open:'交易日',weekend:'週末'}
/** The kinds of closure the legend explains, in its order. */
export const closedKinds:DayKind[] = ['holiday','new_year','settlement','disaster']

/** What a member chooses to see besides the closed days; 營收與財報 is one. */
export type EventGroup = 'expiry'|'report'|'dividend'|'conference'
export const eventGroups:{id:EventGroup;label:string;kinds:EventKind[]}[] = [
  {id:'expiry',label:'期貨結算日',kinds:['expiry']},
  {id:'report',label:'營收與財報期限',kinds:['revenue','report']},
  {id:'dividend',label:'自選股除權息',kinds:['dividend']},
  {id:'conference',label:'自選股法說會',kinds:['conference']},
]
const shownKey = 'twstock:calendar-events'
export function readShown(storage:Pick<Storage,'getItem'>|undefined=globalThis.localStorage):EventGroup[] {
  try {
    const saved:unknown = JSON.parse(storage?.getItem(shownKey)||'null')
    if (Array.isArray(saved)) return eventGroups.map(g=>g.id).filter(id=>saved.includes(id))
  } catch { /* an unreadable choice is no choice */ }
  return eventGroups.map(g=>g.id)
}
export function saveShown(shown:EventGroup[],storage:Pick<Storage,'setItem'>|undefined=globalThis.localStorage):void {
  try { storage?.setItem(shownKey,JSON.stringify(shown)) } catch { /* private windows may refuse */ }
}
export const eventsShown = (day:CalendarDay,shown:EventGroup[]):CalendarEvent[] =>
  (day.events||[]).filter(e=>eventGroups.some(g=>shown.includes(g.id)&&g.kinds.includes(e.kind)))

// Dates are written YYYY-MM-DD and counted in UTC, so that no time zone or
// summer time of the reader's moves them.
const at = (date:string) => new Date(date+'T00:00:00Z')
const iso = (d:Date) => d.toISOString().slice(0,10)
export const addDays = (date:string,n:number) => { const d=at(date); d.setUTCDate(d.getUTCDate()+n); return iso(d) }
export const weekdayOf = (date:string) => at(date).getUTCDay()
export const shiftMonth = (month:string,n:number) => { const d=at(month+'-01'); d.setUTCMonth(d.getUTCMonth()+n); return iso(d).slice(0,7) }
/** The first and last day of the weeks a month's page shows, Sunday first. */
export function monthRange(month:string):{from:string;to:string} {
  const first=month+'-01', last=addDays(shiftMonth(month,1)+'-01',-1)
  return {from:addDays(first,-weekdayOf(first)),to:addDays(last,6-weekdayOf(last))}
}
export const monthTitle = (month:string) => `${month.slice(0,4)} 年 ${Number(month.slice(5))} 月`
export const shortDate = (date:string) => `${Number(date.slice(5,7))}/${Number(date.slice(8))}（${weekdays[weekdayOf(date)]}）`

export const isClosed = (day:CalendarDay) => day.open===false
/** A day closed for a reason other than its being a weekend. */
export const isClosure = (day:CalendarDay) => (isClosed(day)&&day.kind!=='weekend')||!!day.expected
/** What a cell says of a closed day, short enough for one. */
export function closureLabel(day:CalendarDay):string {
  if (!isClosure(day)) return ''
  const name=(day.name||'').replace(/^中華民國開國紀念日/,'元旦').replace(/^臺灣光復暨金門古寧頭大捷紀念日/,'光復節').replace(/^孔子誕辰紀念日\/? ?/,'').replace(/^農曆/,'')
  return day.expected?`預計休市：${name}`:name
}
/** Whether the day trades, in words. */
export function dayState(day:CalendarDay):string {
  if (day.expected) return '預計休市，等證交所公告'
  if (day.open===null) return '證交所還沒公布這一年的休市日'
  if (day.open) return day.kind==='open'&&day.name?`正常交易（${day.name}）`:'正常交易'
  return day.kind==='weekend'?'週末，不開盤':'休市'
}

/** A year's closures one after another: each run of closed days with a
 *  weekday among them, the weekday count and when trading resumes. */
export type YearClosure = {from:string;to:string;reopens:string;days:number;names:string[];kinds:DayKind[]}
export function yearClosures(days:CalendarDay[]):YearClosure[] {
  const out:YearClosure[]=[]
  let run:CalendarDay[]=[]
  const end=(next?:CalendarDay)=>{
    const named=run.filter(d=>isClosure(d)&&weekdayOf(d.date)%6!==0)
    if (named.length) {
      const names=[...new Set(named.map(closureLabel))].map(n=>n.replace(/（(?:補假|調整放假)）$/,''))
      out.push({from:named[0].date,to:named[named.length-1].date,reopens:next&&next.open!==null?next.date:'',days:named.length,names:[...new Set(names)],kinds:[...new Set(named.map(d=>d.kind!))]})
    }
    run=[]
  }
  for (const day of days) { if (isClosed(day)||day.expected) run.push(day); else if (run.length) end(day) }
  if (run.length) end()
  return out
}
