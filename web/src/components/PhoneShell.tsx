import {Suspense,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react'
import {dateText} from '../api'
import type {NavigationGroup} from '../navigation'
import {openLayer,watchDialogs,type PhoneMode} from '../phone'
import {watchTables} from '../phone-tables'
import {themeChoices,useTheme} from '../theme'
import {PhoneChoices,PhoneSheet} from './PhoneChart'
import {ViewIcon,useListView} from './PhoneList'
import '../phone.css'

// The site around its pages on a phone (user, 2027-01-02): one bar above, five
// buttons below, and all there is behind the last of them. docs/phone.md.

/** The four pages the thumb has at hand (the user's choice), by their short names. */
const main=[['overview','總覽'],['realtime','看盤'],['watch','自選'],['screeners','選股']] as const

export function PhoneShell({mode,title,about,view,groups,badges,unread,icon,navigate,back,user,onAccount,logout,job,onBell,bellOpen,day,actions,children}:{
  mode:PhoneMode;title:string;about?:string;view:string;groups:NavigationGroup[];badges:Record<string,number>;unread:number;icon:(name:string,size?:number)=>ReactNode
  navigate:(view:string)=>void;back:(view:string)=>void;user:{name:string;letter:string;role:string};onAccount:()=>void;logout:()=>void
  job?:{label:string;running:boolean;part:number|null;open:()=>void};onBell:()=>void;bellOpen:boolean
  day?:{date:string;fixed:boolean;latest:()=>void};actions:ReactNode;children:ReactNode
}) {
  const [menu,setMenu]=useState(false),[more,setMore]=useState(false),{choice,choose}=useTheme()
  const before=useRef(view),returning=useRef(false),go=useRef(back);go.current=back
  useEffect(()=>watchDialogs(),[])
  // The page's tables are cards, or as they are on the computer.
  const [tables,setTables]=useState(0),[lists,setLists]=useListView('tables')
  useEffect(()=>watchTables(setTables),[])
  useLayoutEffect(()=>{document.documentElement.dataset.lists=lists;return ()=>{delete document.documentElement.dataset.lists}},[lists])
  // Each page is a step the way back undoes; it starts at its top.
  useLayoutEffect(()=>{
    const from=before.current
    if (from===view) return
    before.current=view;window.scrollTo(0,0)
    if (returning.current) {returning.current=false;return}
    openLayer(()=>{returning.current=true;go.current(from)})
  },[view])
  const waiting=groups.some(g=>g.items.some(i=>i.id!=='ai'&&badges[i.id]&&!main.some(([id])=>id===i.id)))
  const elsewhere=!main.some(([id])=>id===view)
  return <div className="phone-app" data-mode={mode} data-view={view}>
    <header className="phone-bar">
      <button type="button" className="phone-title" aria-haspopup="dialog" aria-label={`${title}，說明與選項`} onClick={()=>setMore(true)}><h1>{title}</h1>{day?.date?<small className={day.fixed?'is-fixed':''}>{dateText(day.date).slice(5)} 盤後{day.fixed?'・固定':''} <i aria-hidden="true">▾</i></small>:<small><i aria-hidden="true">▾</i></small>}</button>
      {job&&<button type="button" className="phone-job" onClick={job.open} aria-label={`${job.label}，${job.part==null?'準備中':Math.round(job.part*100)+'%'}`}><span className={job.running?'spinner tiny':'live-dot'}/>{job.part==null?'準備中':Math.round(job.part*100)+'%'}</button>}
      {tables>0&&<button type="button" className="phone-icon" aria-label={lists==='cards'?'改用表格':'改用卡片'} onClick={()=>setLists(lists==='cards'?'table':'cards')}><ViewIcon view={lists}/></button>}
      <button type="button" className="phone-icon notify-bell" aria-label={unread?`通知歷史，${unread} 則未讀`:'通知歷史'} aria-expanded={bellOpen} aria-controls="notify-drawer" onClick={onBell}>{icon('bell',22)}{!!unread&&<span className="notify-bell-count" aria-hidden>{unread>99?'99+':unread}</span>}</button>
    </header>
    {/* A page's own code is read the first time it is opened: the frame stays meanwhile. */}
    <main><Suspense fallback={<p className="loading-row" role="status"><span className="spinner"/>載入中…</p>}>{children}</Suspense></main>
    <nav className="phone-nav" aria-label="主要頁面">
      {main.map(([id,label])=><button key={id} type="button" aria-current={view===id?'page':undefined} onClick={()=>{if(view===id)window.scrollTo({top:0,behavior:'smooth'});else navigate(id)}}>{icon(groups.flatMap(g=>g.items).find(i=>i.id===id)?.icon||'chart',22)}<span>{label}</span></button>)}
      <button type="button" aria-haspopup="dialog" aria-current={elsewhere?'page':undefined} onClick={()=>setMenu(true)}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg><span>選單</span>{waiting&&<i className="nav-dot" aria-label="有未讀"/>}</button>
    </nav>
    {more&&<PhoneSheet title={title} onClose={()=>setMore(false)}>{about&&<p className="phone-about">{about}</p>}<div className="phone-page-actions">{actions}</div>{day&&<p className="small-note">未還原價格，台北時間。{day.fixed&&<button type="button" className="text-button" onClick={()=>{day.latest();setMore(false)}}>回到最新盤後</button>}</p>}</PhoneSheet>}
    {menu&&<PhoneSheet full title="選單" onClose={()=>setMenu(false)}>
      <button type="button" className="phone-user" onClick={()=>{setMenu(false);onAccount()}}><span className="avatar" aria-hidden="true">{user.letter}</span><span><b>{user.name}</b><small>{user.role}・我的帳號</small></span><i aria-hidden="true">›</i></button>
      {groups.map(group=><section key={group.id} className="phone-group" aria-label={group.label}><h3>{group.label}</h3><div>{group.items.map(item=><button key={item.id} type="button" data-view={item.id} aria-current={view===item.id?'page':undefined} onClick={()=>{setMenu(false);navigate(item.id)}}>{icon(item.icon,20)}<span>{item.label}</span>{item.id==='data'&&job&&<i className="nav-dot"/>}{!!badges[item.id]&&<em className={item.id==='ai'?'is-plain':''}>{badges[item.id]}</em>}</button>)}</div></section>)}
      <section className="phone-group"><h3>樣式</h3><PhoneChoices label="樣式" items={themeChoices} value={choice} onPick={choose}/></section>
      <button type="button" className="phone-logout" onClick={logout}>{icon('logout',20)}登出</button>
    </PhoneSheet>}
  </div>
}
