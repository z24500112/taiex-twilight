// 盤後總覽's first line: how today is and when the market next closes; it
// opens 股市行事曆 (user, 2026-12-31).
import {useResource} from './DataHooks'
import type {CalendarData} from '../market-calendar'
import './MarketCalendar.css'

export function ClosureLine({onOpen}:{onOpen:()=>void}) {
  const {data}=useResource<CalendarData>('/market-calendar',300000)
  const summary=data?.summary
  if (!summary?.text) return null
  const near=[summary.now,summary.next].some(c=>c?.disaster)
  // A typhoon's day ahead comes first, and is not said in passing.
  return <button type="button" className={'closure-line'+(near?' disaster':'')} onClick={onOpen} aria-label="開啟股市行事曆">
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/></svg>
    <b>{summary.text}</b>{summary.next&&<span>{summary.next.disaster?summary.next.text:'下一個休市日：'+summary.next.text}</span>}
  </button>
}
