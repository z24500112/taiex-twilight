// 股市行事曆 (user, 2026-12-31): whether the stock market trades on each day
// and why not, with what else falls on it. A month of cells with the picked
// day beside it, or a year of small ones with its closures listed.
import {useEffect,useRef,useState} from 'react'
import {api,timeText,today as taipeiToday} from '../api'
import {closedKinds,closureLabel,dayState,eventGroups,eventsShown,isClosure,kindNames,monthRange,monthTitle,readShown,saveShown,shiftMonth,shortDate,weekdayOf,weekdays,yearClosures,
  type CalendarData,type CalendarDay,type CalendarEvent,type EventGroup} from '../market-calendar'
import './MarketCalendar.css'

const groupOf=(e:CalendarEvent)=>eventGroups.find(g=>g.kinds.includes(e.kind))!.id
const dayClass=(day:CalendarDay)=>day.expected?' k-expected':isClosure(day)?` k-${day.kind}`:day.open===false?' weekend':''
const eventText=(e:CalendarEvent)=>e.symbol?`${e.name||e.symbol} ${e.title}`:e.title

/** The days from..to; the ones before stay until the new ones are in. */
function useDays(from:string,to:string) {
  const [data,setData]=useState<CalendarData|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true)
  const turn=useRef(0)
  useEffect(()=>{
    const read=async()=>{
      const mine=++turn.current
      try {
        const got=await api<CalendarData>(`/market-calendar?from=${from}&to=${to}`)
        if (turn.current===mine) {setData(got);setError('')}
      } catch(e) {if (turn.current===mine) setError((e as Error).message)}
      finally {if (turn.current===mine) setLoading(false)}
    }
    setLoading(true);void read()
    // A typhoon's day may be announced while the page is open.
    const timer=window.setInterval(()=>void read(),300000)
    return ()=>{turn.current++;clearInterval(timer)}
  },[from,to])
  return {data,error,loading}
}

export default function MarketCalendar({openStock,openDate=''}:{openStock:(symbol:string)=>void;openDate?:string}) {
  const start=openDate||taipeiToday()
  const [view,setView]=useState<'month'|'year'>('month')
  const [month,setMonth]=useState(start.slice(0,7)),[picked,setPicked]=useState(start)
  const [shown,setShown]=useState<EventGroup[]>(()=>readShown())
  useEffect(()=>{if(openDate){setView('month');setMonth(openDate.slice(0,7));setPicked(openDate)}},[openDate])
  const year=month.slice(0,4)
  const {from,to}=view==='month'?monthRange(month):{from:year+'-01-01',to:year+'-12-31'}
  const {data,error,loading}=useDays(from,to)
  const days=(data?.days||[]).filter(d=>d.date>=from&&d.date<=to), now=data?.today||taipeiToday()
  const first=data?.first_year??2021, last=Math.max(...(data?.published?.length?data.published:[Number(now.slice(0,4))]))
  const move=(n:number)=>{
    const next=view==='month'?shiftMonth(month,n):`${Number(year)+n}-${month.slice(5)}`
    setMonth(next);setPicked(next===now.slice(0,7)?now:next+'-01')
  }
  const canMove=(n:number)=>{const next=Number(view==='month'?shiftMonth(month,n).slice(0,4):Number(year)+n);return next>=first&&next<=last+1}
  const choose=(id:EventGroup,on:boolean)=>{const next=eventGroups.map(g=>g.id).filter(g=>g===id?on:shown.includes(g));setShown(next);saveShown(next)}
  const summary=data?.summary
  const unpublished=!!days.length&&days.some(d=>d.open===null)
  return <section className="panel calendar-panel" aria-label="股市行事曆">
    {summary&&<p className={'calendar-now'+(summary.now?.disaster||summary.next?.disaster?' disaster':summary.now?' closed':'')} role="status">
      <b>{summary.text}</b>{summary.next&&<span>{summary.next.disaster?summary.next.text:'下一個休市日：'+summary.next.text}</span>}</p>}
    <div className="calendar-tools">
      <div className="calendar-move">
        <button type="button" onClick={()=>move(-1)} disabled={!canMove(-1)} aria-label={view==='month'?'上個月':'前一年'}>‹</button>
        <h2 aria-live="polite">{view==='month'?monthTitle(month):`${year} 年`}</h2>
        <button type="button" onClick={()=>move(1)} disabled={!canMove(1)} aria-label={view==='month'?'下個月':'後一年'}>›</button>
        <button type="button" onClick={()=>{setMonth(now.slice(0,7));setPicked(now)}}>今天</button>
      </div>
      <div className="calendar-views" role="group" aria-label="顯示方式">
        <button type="button" aria-pressed={view==='month'} onClick={()=>setView('month')}>月曆</button>
        <button type="button" aria-pressed={view==='year'} onClick={()=>setView('year')}>全年</button>
      </div>
    </div>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {unpublished&&<p className="notice" role="note">證交所還沒公布 {days.find(d=>d.open===null)!.date.slice(0,4)} 年的休市日，公布後會自動補上。</p>}
    {view==='month'
      ?<Month days={days} month={month} now={now} picked={picked} loading={loading} shown={shown} onPick={setPicked} onChoose={choose} openStock={openStock}/>
      :<Year days={days} year={year} now={now} onMonth={m=>{setMonth(m);setPicked(m===now.slice(0,7)?now:m+'-01');setView('month')}} onDay={date=>{setMonth(date.slice(0,7));setPicked(date);setView('month')}}/>}
    <ul className="calendar-legend" aria-label="顏色說明">{closedKinds.map(k=><li key={k}><i className={'k-'+k}/>{kindNames[k]}</li>)}<li><i className="k-expected"/>預計休市，等證交所公告</li></ul>
    <p className="calendar-source">休市日以證交所公布的年度休市表與公告為準；臺北市宣布停止上班時先標「預計」。除權息與法說會只列你的自選股，未來日期以公司公告為準。
      {data?.updated?.news&&<> 證交所公告最後查詢 {timeText(data.updated.news)}。</>}</p>
  </section>
}

function Month({days,month,now,picked,loading,shown,onPick,onChoose,openStock}:{days:CalendarDay[];month:string;now:string;picked:string;loading:boolean;shown:EventGroup[];onPick:(date:string)=>void;onChoose:(id:EventGroup,on:boolean)=>void;openStock:(symbol:string)=>void}) {
  const day=days.find(d=>d.date===picked)
  const told=days.filter(d=>d.date.startsWith(month)&&(isClosure(d)||eventsShown(d,shown).length))
  return <>
    <fieldset className="calendar-choices" aria-label="顯示哪些日子">{eventGroups.map(g=><label key={g.id}>
      <input type="checkbox" checked={shown.includes(g.id)} onChange={e=>onChoose(g.id,e.target.checked)}/><i className={'e-'+g.id}/>{g.label}</label>)}</fieldset>
    <div className="calendar-body" aria-busy={loading}>
      <div>
        <div className="calendar-month">
          {weekdays.map(w=><div key={w} className="calendar-head" aria-hidden="true">{w}</div>)}
          {days.map(d=>{
            const events=eventsShown(d,shown), why=closureLabel(d)
            return <button type="button" key={d.date} className={'calendar-day'+dayClass(d)+(d.date.startsWith(month)?'':' other')+(d.date===now?' today':'')+(d.date===picked?' picked':'')} aria-pressed={d.date===picked}
              aria-label={[shortDate(d.date),dayState(d),why,...events.map(eventText)].filter(Boolean).join('，')} onClick={()=>onPick(d.date)}>
              <span className="calendar-number"><span>{Number(d.date.slice(8))}</span>{isClosure(d)&&<small>{d.expected?'預計':'休市'}</small>}</span>
              {why&&<span className="calendar-why">{why.replace(/^預計休市：/,'')}</span>}
              {events.length>0&&<span className="calendar-events">{events.slice(0,3).map((e,i)=><span className="calendar-event" key={i}><i className={'e-'+groupOf(e)}/><span>{eventText(e)}</span></span>)}
                {events.length>3&&<span className="calendar-more">還有 {events.length-3} 項</span>}</span>}
            </button>
          })}
        </div>
      </div>
      {day&&<Detail day={day} events={eventsShown(day,shown)} openStock={openStock}/>}
    </div>
    <ul className="calendar-agenda" aria-label={`${monthTitle(month)}的重要日子`}>{told.map(d=><li key={d.date}><button type="button" onClick={()=>onPick(d.date)}>
      <b>{shortDate(d.date)}</b> {[isClosure(d)?(d.expected||d.kind==='settlement'?closureLabel(d):`${closureLabel(d)}休市`):'',...eventsShown(d,shown).map(eventText)].filter(Boolean).join('、')}</button></li>)}
      {!told.length&&days.length>0&&<li>這個月沒有休市或其他要標的日子。</li>}</ul>
  </>
}

function Detail({day,events,openStock}:{day:CalendarDay;events:CalendarEvent[];openStock:(symbol:string)=>void}) {
  return <aside className="calendar-detail" aria-label={`${shortDate(day.date)}的內容`}>
    <h3>{day.date.slice(0,4)} 年 {shortDate(day.date)}</h3>
    <p><b>{dayState(day)}</b>{isClosure(day)&&!day.expected&&<>：{closureLabel(day)}</>}</p>
    {isClosure(day)&&day.note&&<p>{day.note}</p>}
    {day.announced_at&&!day.expected&&<p><small>證交所 {timeText(day.announced_at)} 公告</small></p>}
    {isClosure(day)&&day.url&&<p><a href={day.url} target="_blank" rel="noreferrer">{day.kind==='disaster'?(day.expected?'人事行政總處停班資訊':'證交所公告'):'證交所休市表'}</a></p>}
    {events.length>0&&<ul>{events.map((e,i)=><li key={i}><i className={'e-'+groupOf(e)}/><div>
      {e.symbol?<button type="button" className="link-button" onClick={()=>openStock(e.symbol!)}>{e.symbol} {e.name} {e.title}</button>:e.title}
      {e.note&&<small>{e.note}</small>}{e.moved_from&&<small>原訂 {shortDate(e.moved_from)}，遇休市或假日順延</small>}</div></li>)}</ul>}
  </aside>
}

function Year({days,year,now,onMonth,onDay}:{days:CalendarDay[];year:string;now:string;onMonth:(month:string)=>void;onDay:(date:string)=>void}) {
  const closures=yearClosures(days), closed=closures.reduce((sum,c)=>sum+c.days,0), trades=days.filter(d=>d.open&&!d.expected).length
  const months=Array.from({length:12},(_,i)=>`${year}-${String(i+1).padStart(2,'0')}`)
  return <>
    <div className="calendar-year">{months.map(m=>{
      const mine=days.filter(d=>d.date.startsWith(m)), off=mine.filter(d=>isClosure(d)&&weekdayOf(d.date)%6!==0).length
      return <button type="button" className="calendar-mini" key={m} onClick={()=>onMonth(m)} aria-label={`${monthTitle(m)}，平日休市 ${off} 天，看月曆`}>
        <h3>{Number(m.slice(5))} 月<small>{off?`平日休市 ${off} 天`:'　'}</small></h3>
        <span aria-hidden="true">{weekdays.map(w=><span key={w} className="weekend">{w}</span>)}
          {mine.length>0&&Array.from({length:weekdayOf(m+'-01')},(_,i)=><span key={'b'+i}/>)}
          {mine.map(d=><span key={d.date} className={dayClass(d).trim()+(d.date===now?' today':'')}>{Number(d.date.slice(8))}</span>)}</span>
      </button>})}</div>
    {days.length>0&&closures.length>0&&<div className="calendar-closures"><h3>{year} 年休市一覽</h3>
      <p className="small-note">平日休市 {closed} 天，交易日 {trades} 天。</p>
      <div className="table-wrap"><table><thead><tr><th>休市</th><th>原因</th><th className="numeric">平日天數</th><th>恢復開盤</th></tr></thead>
        <tbody>{closures.map(c=><tr key={c.from}><td><button type="button" className="link-button" onClick={()=>onDay(c.from)}>{shortDate(c.from)}{c.to!==c.from&&<>～{shortDate(c.to)}</>}</button></td>
          <td>{c.names.join('、')}</td><td className="numeric">{c.days}</td><td>{c.reopens?shortDate(c.reopens):'—'}</td></tr>)}</tbody></table></div></div>}
  </>
}
