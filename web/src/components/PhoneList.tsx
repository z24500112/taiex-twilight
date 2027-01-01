import {useState,type ReactNode} from 'react'
import {PhoneChoices,PhoneSheet} from './PhoneChart'
import {useStoredChoice} from './TabList'

// A phone's lists of stocks (user, 2027-01-02): a card for each, or the
// computer's table, as the member last chose for that list. docs/phone.md.

const views=[['cards','卡片'],['table','表格']] as const
export type ListView=typeof views[number][0]
export const useListView=(list:string)=>useStoredChoice<ListView>('twstock:phone-list:'+list,views,'cards')

/** What is looked for, the filters behind one button with how many are set, and cards or a table. */
export function PhoneFind({search,onSearch,placeholder='搜尋代號或名稱',label='搜尋股票',filters,count=0,onReset,title='篩選',view,onView}:{search?:string;onSearch?:(text:string)=>void;placeholder?:string;label?:string;filters?:ReactNode;count?:number;onReset?:()=>void;title?:string;view?:ListView;onView?:(view:ListView)=>void}) {
  const [open,setOpen]=useState(false)
  return <div className="phone-find">
    {onSearch&&<input type="search" aria-label={label} placeholder={placeholder} value={search} autoComplete="off" autoCapitalize="none" enterKeyHint="search" onChange={e=>onSearch(e.target.value)}/>}
    {filters&&<button type="button" className={count?'has-filters':''} aria-haspopup="dialog" onClick={()=>setOpen(true)}>{title}{count>0&&<b aria-label={`已設定 ${count} 項`}>{count}</b>}</button>}
    {onView&&<button type="button" className="phone-view" aria-label={view==='cards'?'改用表格':'改用卡片'} onClick={()=>onView(view==='cards'?'table':'cards')}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{view==='cards'?<path d="M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14"/>:<path d="M4 5h16v5.5H4zM4 13.5h16V19H4z"/>}</svg></button>}
    {open&&<PhoneSheet title={title} onClose={()=>setOpen(false)}><div className="phone-filters">{filters}{onReset&&count>0&&<button type="button" className="phone-reset" onClick={onReset}>清除全部{title}</button>}</div></PhoneSheet>}
  </div>
}

/** One of a few, in the sheet of the filters. */
export function PhonePick<T extends string>({label,tabs,value,onPick}:{label:string;tabs:readonly (readonly [T,string])[];value:T;onPick:(value:T)=>void}) {
  return <div className="phone-filter"><span>{label}</span><PhoneChoices label={label} items={tabs} value={value} onPick={onPick}/></div>
}
/** An amount of money in the unit a card has room for. */
export const money=(v:unknown)=>typeof v!=='number'?'—':Math.abs(v)>=1e8?(v/1e8).toLocaleString('zh-TW',{maximumFractionDigits:Math.abs(v)>=1e10?0:1})+' 億':(v/1e4).toLocaleString('zh-TW',{maximumFractionDigits:0})+' 萬'
export type Fact={label:string;value:ReactNode;tone?:string;note?:ReactNode}
/** One stock: its name and price, and the numbers the list is about. */
export function StockCard({symbol,name,note,price,change,tone,facts=[],onOpen,star}:{symbol:string;name:string;note?:ReactNode;price?:ReactNode;change?:ReactNode;tone?:string;facts?:readonly Fact[];onOpen:()=>void;star?:{on:boolean;press:()=>void}}) {
  return <article className={'stock-card'+(star?' has-star':'')} data-symbol={symbol}>
    <button type="button" className="stock-card-open" onClick={onOpen} aria-label={`開啟 ${symbol} ${name}`}>
      <span className="stock-card-head"><span className="stock-card-name"><b>{name}</b><small>{symbol}{note&&<> {note}</>}</small></span>
        {price!=null&&<span className="stock-card-price"><b>{price}</b>{change!=null&&<small className={tone}>{change}</small>}</span>}</span>
      {facts.length>0&&<span className="stock-card-facts">{facts.map(f=><span key={f.label}><small>{f.label}</small><span className={f.tone}>{f.value}</span>{f.note&&<em>{f.note}</em>}</span>)}</span>}
    </button>
    {star&&<button type="button" className={'stock-card-star'+(star.on?' is-starred':'')} aria-label={(star.on?'管理自選群組 ':'加入自選 ')+symbol} onClick={star.press}><svg width="20" height="20" viewBox="0 0 24 24" fill={star.on?'currentColor':'none'} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.6-4.5 6.4-.9z"/></svg></button>}
  </article>
}
