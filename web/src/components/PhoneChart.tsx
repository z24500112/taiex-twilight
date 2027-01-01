import {useEffect,useId,useRef,type ReactNode} from 'react'
import {dateText} from '../api'
import type {QuoteField} from '../chart'
import {minutePanels,phonePanels,useBackCloses,usePhoneView,type PhoneChart} from '../phone'
import './StockPhone.css'

// The parts of a phone's charts (user, 2027-01-02): what both the daily and the
// minute candles have around them. docs/stock-phone.md.

/** A page that comes up from the bottom: the browser's way back closes it too. */
export function PhoneSheet({title,full=false,onClose,children}:{title:string;full?:boolean;onClose:()=>void;children:ReactNode}) {
  const ref=useRef<HTMLDialogElement>(null),id=useId()
  useBackCloses(true,onClose)
  useEffect(()=>{
    const dialog=ref.current!,from=document.activeElement as HTMLElement|null
    dialog.showModal()
    return ()=>{dialog.close();if(from?.isConnected)from.focus({preventScroll:true})}
  },[])
  return <dialog ref={ref} className={'phone-sheet'+(full?' is-full':'')} aria-labelledby={id}
    onCancel={e=>{/* One opened in it is closed by itself. */if(e.target!==e.currentTarget)return;e.preventDefault();e.stopPropagation();onClose()}} onKeyDown={e=>{if(e.key==='Escape')e.stopPropagation()}}
    onClick={e=>{e.stopPropagation();if(e.target===e.currentTarget)onClose()}}>
    <div className="phone-sheet-surface"><header><h2 id={id}>{title}</h2><button type="button" onClick={onClose}>完成</button></header><div className="phone-sheet-body">{children}</div></div>
  </dialog>
}

const Gear=()=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h9M17 17h3"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="17" r="2"/></svg>

/** The row above the chart: which chart, and how much of it. */
export function PhoneTools({chart,onChart,children}:{chart:PhoneChart;onChart?:(chart:PhoneChart)=>void;children?:ReactNode}) {
  const phone=usePhoneView()!
  return <div className="phone-tools">
    <div className="phone-charts" role="group" aria-label="圖表種類">{([['line','分時'],['minute','分K'],['day','日K']] as const).map(([id,label])=>
      <button key={id} type="button" aria-pressed={chart===id} onClick={()=>{if(chart!==id)(onChart??phone.chart)(id)}}>{label}</button>)}</div>
    <div className="phone-range">{children}</div>
    {phone.mode==='landscape'&&chart!=='line'&&<PanelSelect minutes={chart==='minute'}/>}
    {chart!=='line'&&<button type="button" className="phone-icon" aria-label="圖表設定" onClick={()=>phone.setSettings(true)}><Gear/></button>}
  </div>
}
export function PhoneChoices<T extends string|number>({label,items,value,onPick}:{label:string;items:readonly (readonly [T,string])[];value?:T;onPick:(value:T)=>void}) {
  const row=useRef<HTMLDivElement>(null)
  // Where there is no room for all of them, the one chosen is in sight.
  useEffect(()=>{const at=row.current?.querySelector<HTMLElement>('[aria-pressed=true]'),box=row.current?.parentElement;if(at&&box&&box.scrollWidth>box.clientWidth+1)box.scrollLeft+=at.getBoundingClientRect().left-box.getBoundingClientRect().left-(box.clientWidth-at.offsetWidth)/2},[value])
  return <div className="phone-choices" role="group" aria-label={label} ref={row}>{items.map(([id,text])=><button key={id} type="button" aria-pressed={value===id} onClick={()=>onPick(id)}>{text}</button>)}</div>
}
function PanelSelect({minutes}:{minutes:boolean}) {
  const phone=usePhoneView()!,items=(minutes?minutePanels:phonePanels).filter(([id])=>id!=='all')
  return <select aria-label="副圖" value={items.some(([id])=>id===phone.panel)?phone.panel:items[0][0]} onChange={e=>phone.setPanel(e.target.value as typeof phone.panel)}>{items.map(([id,text])=><option key={id} value={id}>{text}</option>)}</select>
}
/** The names of the panels: a tap changes the one below. */
export function PhonePanels({minutes=false}:{minutes?:boolean}) {
  const phone=usePhoneView()!,row=useRef<HTMLDivElement>(null),items=minutes?minutePanels:phonePanels
  const shown=items.some(([id])=>id===phone.panel)?phone.panel:items[0][0]
  useEffect(()=>{
    const at=row.current?.querySelector<HTMLElement>('[aria-selected=true]'),box=row.current
    if(at&&box&&(at.offsetLeft<box.scrollLeft||at.offsetLeft+at.offsetWidth>box.scrollLeft+box.clientWidth))box.scrollLeft=at.offsetLeft-60
  },[shown])
  if (phone.mode==='landscape') return null
  return <div className="phone-panels" role="tablist" aria-label="副圖" data-no-touch ref={row}>{items.map(([id,text])=>
    <button key={id} type="button" role="tab" aria-selected={shown===id} onClick={()=>phone.setPanel(id)}>{text}</button>)}</div>
}

const short:Record<string,string>={open:'開',high:'高',low:'低',volume:'量',bandwidth_lower:'帶寬',previous_average:'前日均'}
/** The day's or the minute's numbers, above the chart where no finger covers them. */
export function PhoneQuote({when,state,fields,onClear,onLatest}:{when:string;state?:string;fields:readonly QuoteField[];onClear?:()=>void;onLatest?:()=>void}) {
  const by=(key:string)=>fields.find(f=>f.key===key),close=by('close'),change=by('change'),percent=by('change_percent')
  return <section className="phone-quote" data-testid="phone-quote" aria-label="所選 K 棒行情" aria-live="off">
    <p><time>{when}</time><strong className={change?.tone}>{close?.value??'—'}</strong>{change&&<span className={change.tone}>{change.value}（{percent?.value}%）</span>}
      {onClear?<button type="button" onClick={onClear} aria-label="取消選取">{state}<i aria-hidden="true">✕</i></button>:onLatest?<button type="button" onClick={onLatest}>回到最新</button>:state&&<em>{state}</em>}</p>
    <p>{fields.filter(f=>short[f.key]).map(f=><span key={f.key} title={f.title}>{short[f.key]} <b className={f.tone}>{f.value}</b>{f.unit==='%'&&f.value!=='—'?'%':''}{f.note&&<small>{f.note}</small>}</span>)}</p>
  </section>
}
export function PhoneAverages({items}:{items:readonly {period:number;color:string;value:string;on:boolean}[]}) {
  const shown=items.filter(m=>m.on)
  return <p className="phone-averages" data-no-touch aria-label="均線">{shown.length?shown.map(m=><span key={m.period} style={{color:m.color}}>MA{m.period} {m.value}</span>):<span className="muted">均線都關閉了，可在圖表設定開啟</span>}</p>
}

/** 前一天、後一天: what follows the candles' day is turned without going back to them. */
export function PhoneDays({date,days,onPick,label='判定日期',children}:{date:string;days:readonly string[];onPick:(day:string)=>void;label?:string;children?:ReactNode}) {
  let before='',after=''
  for (const day of days) {if(day<date)before=day;else if(day>date){after=day;break}}
  return <div className="phone-days" role="group" aria-label={label}>
    <button type="button" className="phone-icon" aria-label="前一個交易日" disabled={!before} onClick={()=>onPick(before)}>‹</button>
    <label className="phone-day"><strong>{date?dateText(date):'讀取中…'}</strong><input type="date" aria-label={label} value={date} min={days[0]} max={days.at(-1)} onChange={e=>{if(e.target.value)onPick(e.target.value)}}/></label>
    <button type="button" className="phone-icon" aria-label="後一個交易日" disabled={!after} onClick={()=>onPick(after)}>›</button>{children}</div>
}

/** 圖表設定. */
export function PhoneSettings({children}:{children:ReactNode}) {
  const phone=usePhoneView()!
  return phone.settings?<PhoneSheet title="圖表設定" onClose={()=>phone.setSettings(false)}>{children}</PhoneSheet>:null
}
export function PhoneAverageChoices({items,onTurn}:{items:readonly {period:number;color:string;on:boolean}[];onTurn:(period:number)=>void}) {
  return <section><h3>均線</h3><div className="phone-chips">{items.map(m=><button key={m.period} type="button" aria-pressed={m.on} onClick={()=>onTurn(m.period)}><i style={{background:m.color}}/>MA{m.period}</button>)}</div></section>
}
