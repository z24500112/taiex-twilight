import type { NavigationGroup } from '../navigation'
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const MenuTooltipContext=createContext<{active:string|null;setActive:Dispatch<SetStateAction<string|null>>}>({active:null,setActive:()=>{}})

function MenuButton({label,tooltip=true,tooltipText,children,onClick,className,current,expanded,controls}:{label:string;tooltip?:boolean;tooltipText?:string;children:ReactNode;onClick:()=>void;className?:string;current?:boolean;expanded?:boolean;controls?:string}) {
 const anchor=useRef<HTMLButtonElement>(null),popup=useRef<HTMLDivElement>(null),id=useId()
 const {active,setActive}=useContext(MenuTooltipContext),open=active===id
 const [point,setPoint]=useState({left:0,top:0})
 const setOpen=(next:boolean)=>setActive(current=>next?id:current===id?null:current)
 const visible=open&&tooltip
 useLayoutEffect(()=>{
  if(!visible)return
  const r=anchor.current?.getBoundingClientRect(),p=popup.current?.getBoundingClientRect()
  if(!r||!p)return
  const edge=anchor.current?.closest('aside')?.getBoundingClientRect().right||r.right
  setPoint({left:Math.max(8,Math.min(edge+10,window.innerWidth-p.width-8)),top:Math.max(8,Math.min(r.top+(r.height-p.height)/2,window.innerHeight-p.height-8))})
 },[visible,label,tooltipText])
 useEffect(()=>{
  if(!visible)return
  const close=()=>setOpen(false),escape=(e:KeyboardEvent)=>{if(e.key==='Escape')close()}
  window.addEventListener('scroll',close,true);window.addEventListener('resize',close);window.addEventListener('keydown',escape)
  return()=>{window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close);window.removeEventListener('keydown',escape)}
 },[visible])
 return <><button ref={anchor} type="button" className={className} aria-label={label} aria-current={current?'page':undefined} aria-expanded={expanded} aria-controls={controls} aria-describedby={visible?id:undefined}
  onPointerEnter={e=>{if(e.pointerType!=='touch')setOpen(true)}} onPointerLeave={()=>setOpen(false)} onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)} onClick={()=>{setOpen(false);onClick()}}>{children}</button>
  {visible&&createPortal(<div ref={popup} id={id} role="tooltip" className="sidebar-tooltip" style={point}>{tooltipText||label}</div>,document.body)}</>
}

function savedCollapse(key:string,fallback:boolean){try{const saved=localStorage.getItem(key);return saved==='true'?true:saved==='false'?false:fallback}catch{return fallback}}

export function Sidebar({userID,username,displayName,role,groups,view,activeJob,badges={},logo,icon,navigate,logout,onAccount}:{userID:string|number;username:string;displayName:string;role:string;groups:NavigationGroup[];view:string;activeJob:boolean;badges?:Record<string,number>;logo:ReactNode;icon:(name:string)=>ReactNode;navigate:(view:string)=>void;logout:()=>void;onAccount:()=>void}) {
 const prefix=`twstock:sidebar:${userID}:`,navID=useId()
 const [narrow,setNarrow]=useState(()=>window.matchMedia('(max-width:960px)').matches)
 const [desktopCollapsed,setDesktopCollapsed]=useState(()=>savedCollapse(prefix+'desktop',false))
 const [mobileCollapsed,setMobileCollapsed]=useState(()=>savedCollapse(prefix+'mobile',true))
 const currentGroup=groups.find(group=>group.items.some(item=>item.id===view))?.id||''
 const initialGroups=(device:string):Record<string,boolean>=>{try{const saved=JSON.parse(localStorage.getItem(prefix+'groups:'+device)||'null');if(saved&&typeof saved==='object')return Object.fromEntries(groups.map(g=>[g.id,typeof saved[g.id]==='boolean'?saved[g.id]:g.id===currentGroup]))}catch{}return {[currentGroup]:true}}
 const [desktopGroups,setDesktopGroups]=useState(()=>initialGroups('desktop')),[mobileGroups,setMobileGroups]=useState(()=>initialGroups('mobile'))
 const openGroups=narrow?mobileGroups:desktopGroups
 const changeGroup=(id:string,open:boolean)=>{const next={...openGroups,[id]:open};if(narrow)setMobileGroups(next);else setDesktopGroups(next);try{localStorage.setItem(prefix+'groups:'+(narrow?'mobile':'desktop'),JSON.stringify(next))}catch{}}
 const previousView=useRef(view)
 useEffect(()=>{if(previousView.current!==view){previousView.current=view;if(currentGroup)changeGroup(currentGroup,true)}},[view,currentGroup,narrow])
 const [activeTooltip,setActiveTooltip]=useState<string|null>(null)
 const collapsed=narrow?mobileCollapsed:desktopCollapsed
 function change(next:boolean){
  if(narrow)setMobileCollapsed(next);else setDesktopCollapsed(next)
  try{localStorage.setItem(prefix+(narrow?'mobile':'desktop'),String(next))}catch{/* Optional display preference; navigation still works without storage. */}
 }
 useEffect(()=>{const media=window.matchMedia('(max-width:960px)'),update=()=>setNarrow(media.matches);media.addEventListener('change',update);return()=>media.removeEventListener('change',update)},[])
 useEffect(()=>{
  if(!narrow||collapsed)return
  const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){setMobileCollapsed(true);try{localStorage.setItem(prefix+'mobile','true')}catch{}}}
  window.addEventListener('keydown',escape);return()=>window.removeEventListener('keydown',escape)
 },[narrow,collapsed,prefix])
 return <MenuTooltipContext.Provider value={{active:activeTooltip,setActive:setActiveTooltip}}><aside className={'sidebar '+(collapsed?'is-collapsed':'is-expanded')} aria-label="主選單">
  <div className="sidebar-header">{logo}<MenuButton label={collapsed?'展開選單':'收合選單'} className="sidebar-toggle icon-button" expanded={!collapsed} controls={navID} onClick={()=>change(!collapsed)}>
   <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d={collapsed?'m13 9 3 3-3 3':'m17 9-3 3 3 3'}/></svg>
  </MenuButton></div>
  <nav id={navID} aria-label="網站功能">{groups.map(group=><section className={'sidebar-group '+(currentGroup===group.id?'contains-current':'')} key={group.id} aria-label={group.label}>
   <MenuButton label={group.label} tooltip={false} className="sidebar-group-toggle" expanded={!!openGroups[group.id]} controls={navID+'-'+group.id} onClick={()=>changeGroup(group.id,!openGroups[group.id])}><span>{group.label}</span>{group.id==='management'&&activeJob&&!openGroups[group.id]&&<span className="nav-dot"/>}{!openGroups[group.id]&&group.items.some(item=>item.id!=='ai'&&badges[item.id])&&<span className="nav-dot"/>}<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d={openGroups[group.id]?'m6 15 6-6 6 6':'m6 9 6 6 6-6'}/></svg></MenuButton>
   {(collapsed||openGroups[group.id])&&<div id={navID+'-'+group.id} className="sidebar-group-items">{group.items.map(item=><div className="sidebar-nav-item" key={item.id}>
    <MenuButton label={item.label} tooltipText={group.label+'／'+item.label} tooltip={collapsed} className={view===item.id?'active':''} current={view===item.id} onClick={()=>{navigate(item.id);if(narrow)change(true)}}>{icon(item.icon)}<span className="nav-text">{item.label}</span>{item.id==='data'&&activeJob&&<span className="nav-dot"/>}{!!badges[item.id]&&<span className={'nav-count'+(item.id==='ai'?' is-plain':'')} aria-label={item.id==='ai'?`${badges[item.id]} 個 AI 已接上`:item.id==='ai-admin'?`${badges[item.id]} 個網站等待核准`:item.id==='notify'?`今天 ${badges[item.id]} 則通知`:item.id==='reminders'?`${badges[item.id]} 則未查看的提醒`:`${badges[item.id]} 則新留言`}>{badges[item.id]>99?'99+':badges[item.id]}</span>}</MenuButton>
   </div>)}</div>}
  </section>)}</nav>
  <div className="sidebar-bottom"><div className="local-badge"><span className="live-dot"/>會員研究工作台</div><p>專屬研究空間<br/>研究持續累積</p>
   <div className="user-row"><MenuButton label="我的帳號" className="account-trigger" onClick={()=>{onAccount();if(narrow)change(true)}}><span className="avatar" aria-hidden="true">{username.slice(0,1).toUpperCase()}</span><span className="account-name"><b>{displayName||username}</b><small>{role}</small></span></MenuButton><MenuButton label="登出" className="icon-button" onClick={logout}>{icon('logout')}</MenuButton></div>
  </div>
 </aside>{narrow&&!collapsed&&createPortal(<button type="button" className="sidebar-backdrop" aria-label="關閉展開選單" onClick={()=>change(true)}/>,document.body)}</MenuTooltipContext.Provider>
}
