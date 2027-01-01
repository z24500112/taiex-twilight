import {Fragment,useEffect,useRef,useState} from 'react'
import {PhoneBehind} from './PhoneList'
import {api,post,timeText} from '../api'
import {isLive,noCalls,scopeNames,stateReason,stateText,type AIConnection,type AIMember,type AIMembers,type AISettings,type AISite,type CallFilter} from '../ai-connections'
import {Calls} from './AIConnections'
import {AIMark,Problem} from './AIParts'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {memberStatuses} from './Membership'
import './Notifications.css'
import './NotifyAdmin.css'

type Tab = 'connections'|'calls'|'settings'

/** 「AI 管理」 (user, 2026-12-28), for administrators: the AI of every member,
 *  what they did, and who may connect one. */
export default function AIAdmin({notify,waiting,onChange}:{notify:(text:string)=>void;waiting:number;onChange:()=>void}) {
  const [tab,setTab]=useState<Tab>('connections'),[filter,setFilter]=useState<CallFilter>(noCalls)
  const people=useResource<AIMembers>('/admin/ai/connections?page_size=1')
  const tabs:[Tab,string][]=[['connections','全部連線'],['calls','操作紀錄'],['settings','開放與核准'+(waiting?`（${waiting}）`:'')]]
  return <>
    <div className="research-tabs notify-tabs" role="tablist" aria-label="AI 管理">{tabs.map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} className={tab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}</div>
    {tab==='connections'&&<Members notify={notify} onCalls={user=>{setFilter({...noCalls,user:String(user)});setTab('calls')}}/>}
    {tab==='calls'&&<section className="panel notify-history notify-admin" aria-label="全部會員的操作紀錄"><Calls base="/admin/ai/calls" filter={filter} onFilter={setFilter} members={people.data?.members??[]} names={people.data?.names??{}}/></section>}
    {tab==='settings'&&<Settings notify={notify} onChange={onChange}/>}
  </>
}

function Members({notify,onCalls}:{notify:(text:string)=>void;onCalls:(user:number)=>void}) {
  const [q,setQ]=useState(''),[software,setSoftware]=useState(''),[show,setShow]=useState(''),[page,setPage]=useState(1),[open,setOpen]=useState(0)
  const list=useResource<AIMembers>('/admin/ai/connections?'+new URLSearchParams({q:q.trim(),software,show,page:String(page)}),30000)
  const kept=useRef<AIMembers|null>(null)
  if (list.data) kept.current=list.data
  const data=list.data??kept.current
  if (!data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入會員的 AI…'}</p>
  const t=data.totals,kinds=Object.entries(t.software).sort((a,b)=>b[1]-a[1])
  return <div className="notify-methods notify-admin">
    <div className="notify-method-cards" role="group" aria-label="總覽">
      <div className="notify-method-card"><span className="ai-mark" aria-hidden>人</span><span className="notify-method-text"><b>{t.members} 位會員已接上</b><small>共 {t.connections} 個連線</small></span></div>
      <div className="notify-method-card"><span className="ai-mark" aria-hidden>AI</span><span className="notify-method-text"><b>{kinds.length?kinds.map(([id,n])=>`${data.names[id]??id} ${n} 個`).join('、'):'還沒有連線'}</b><small>目前可用的</small></span></div>
      <button type="button" className={'notify-method-card'+(show==='problem'?' active':'')} aria-pressed={show==='problem'} onClick={()=>{setShow(show==='problem'?'':'problem');setPage(1)}}><span className="ai-mark" aria-hidden>!</span><span className="notify-method-text"><b>{t.broken} 個失效</b><small>過期或要重新接上</small></span></button>
    </div>
    <section className="panel notify-devices" aria-label="會員的 AI">
      {list.error&&<p className="notice error" role="alert">{list.error}</p>}
      <PhoneBehind title="篩選" count={[q,software,show].filter(Boolean).length}><div className="notify-admin-filters">
        <label>搜尋會員<input value={q} placeholder="帳號或顯示名稱" onChange={e=>{setQ(e.target.value);setPage(1)}}/></label>
        <label>AI<select value={software} onChange={e=>{setSoftware(e.target.value);setPage(1)}}><option value="">全部</option>{Object.entries(data.names).map(([id,n])=><option key={id} value={id}>{n}</option>)}</select></label>
        <label>顯示<select value={show} onChange={e=>{setShow(e.target.value);setPage(1)}}><option value="">全部會員</option><option value="connected">已接上的</option><option value="problem">有失效的</option><option value="none">沒有接上的</option></select></label>
      </div></PhoneBehind>
      {data.items.length?<div className="table-scroll"><table className="notify-admin-members"><thead><tr><th>會員</th><th>已接上</th><th>最近使用</th><th/></tr></thead><tbody>
        {data.items.map(m=>{const live=m.connections.filter(isLive),broken=m.connections.filter(c=>c.state==='expired'||c.state==='changed').length,closed=m.connections.filter(c=>c.state==='closed').length,last=m.connections.map(c=>c.last_used_at??'').sort().at(-1)
          return <Fragment key={m.id}><tr className={open===m.id?'selected':''} data-member={m.username}>
            <td><b>{m.display_name}</b><small className="notify-body">{m.username}{m.status!=='active'&&`・${memberStatuses[m.status]??m.status}`}</small></td>
            <td data-label="已接上"><span className="notify-admin-badges">{live.map(c=><span key={c.id} className="badge completed">{c.name}</span>)}{broken>0&&<span className="badge failed">{broken} 個失效</span>}{closed>0&&<span className="badge">{closed} 個未開放</span>}{!live.length&&!broken&&!closed&&<span className="notify-admin-none">沒有</span>}</span></td>
            <td data-label="最近使用">{last?timeText(last):'—'}</td>
            <td>{!!m.connections.length&&<button aria-expanded={open===m.id} onClick={()=>setOpen(open===m.id?0:m.id)}>{open===m.id?'收合':'查看'}</button>}</td></tr>
            {open===m.id&&<tr className="notify-admin-open"><td colSpan={4}><Member m={m} names={data.names} notify={notify} onChange={list.reload} onCalls={()=>onCalls(m.id)}/></td></tr>}</Fragment>})}</tbody></table></div>:<p className="small-note">沒有符合的會員。</p>}
      <div className="pagination"><span>共 {data.total} 位 · {data.page}／{data.total_pages} 頁</span><div><button disabled={data.page<=1} onClick={()=>setPage(data.page-1)}>上一頁</button><button disabled={data.page>=data.total_pages} onClick={()=>setPage(data.page+1)}>下一頁</button></div></div>
    </section></div>
}

function Member({m,names,notify,onChange,onCalls}:{m:AIMember;names:Record<string,string>;notify:(t:string)=>void;onChange:()=>Promise<void>;onCalls:()=>void}) {
  const [busy,setBusy]=useState(0),[error,setError]=useState(''),[ask,dialog]=useConfirm()
  async function stop(c:AIConnection) {
    if (!await ask({title:`中斷 ${m.display_name} 的「${c.name}」？`,message:'這個 AI 會立刻不能使用。會員之後可以自己重新接上。',confirm:'中斷',danger:true})) return
    setBusy(c.id);setError('')
    try {await api('/admin/ai/connections/'+c.id,{method:'DELETE'});notify(`已中斷「${c.name}」`)} catch(e) {setError((e as Error).message)}
    await onChange();setBusy(0)
  }
  return <div className="notify-admin-member" aria-label={`${m.display_name} 的 AI`}>{dialog}{error&&<Problem>{error}</Problem>}
    <ul className="notify-method-list">{m.connections.map(c=>{const [text,badge]=stateText(c),why=stateReason(c)
      return <li key={c.id} data-ai={c.id} data-state={c.state}><div className="notify-method-main"><b>{c.name}</b>
        <small>{[names[c.software],c.kind==='key'?'連線金鑰':'登入同意',scopeNames(c.scopes,c.compact),`接上 ${timeText(c.created_at)}`,`最近使用 ${c.last_used_at?timeText(c.last_used_at):'—'}`,`30 天內 ${c.calls} 次`].join(' · ')}</small>
        {why&&<small className="notify-tested fail">{why}</small>}{!why&&c.last_error&&<small className="notify-tested">最近一次沒有完成：{c.last_error}</small>}</div>
        <span className={'badge '+badge}>{text}</span><div className="notify-row-actions">{c.state!=='revoked'&&<button className="notify-danger" disabled={!!busy} onClick={()=>void stop(c)}>{busy===c.id?'處理中…':'中斷連線'}</button>}</div></li>})}</ul>
    <button onClick={onCalls}>看這位會員的操作紀錄</button></div>
}

const siteStates:Record<AISite['state'],[string,string]>={pending:['等待核准','waiting'],allowed:['已核准','completed'],blocked:['已拒絕','failed']}

function Settings({notify,onChange}:{notify:(text:string)=>void;onChange:()=>void}) {
  const [data,setData]=useState<AISettings|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[ask,dialog]=useConfirm()
  useEffect(()=>{let over=false;api<AISettings>('/admin/ai/settings').then(d=>{if(!over)setData(d)}).catch(e=>{if(!over)setError((e as Error).message)});return ()=>{over=true}},[])
  async function act(run:()=>Promise<AISettings>,done:string) {
    setBusy(true);setError('')
    try {setData(await run());notify(done);onChange()} catch(e) {setError((e as Error).message)}
    setBusy(false)
  }
  if (!data) return <p className={error?'notice error':'loading-row'} role="status">{error||'載入設定…'}</p>
  const open=async(v:boolean)=>{
    if (v===data.open||busy) return
    if (!await ask(v?{title:'開放給全部會員？',message:'每位會員都會看到「AI 連線」，並能接上自己的 AI。',confirm:'開放'}:{title:'改成只有管理員可用？',message:'一般會員已接上的 AI 會立刻停用，之後重新開放就會自動恢復。',confirm:'只給管理員',danger:true})) return
    void act(()=>post('/admin/ai/settings',{open:v},'PUT'),v?'已開放給全部會員':'已改成只有管理員可用')
  }
  const decide=(s:AISite,state:'allowed'|'blocked')=>void act(()=>post('/admin/ai/sites/'+encodeURIComponent(s.host),{state},'PUT'),state==='allowed'?`已核准 ${s.host}，請會員再連線一次`:`已拒絕 ${s.host}`)
  return <>{dialog}{error&&<Problem>{error}</Problem>}
    <section className="panel notify-devices" aria-label="開放對象"><h2>誰可以接上 AI</h2>
      <fieldset className="ai-open" disabled={busy}>{([[false,'只有管理員','試用期間，一般會員看不到「AI 連線」。'],[true,'全部會員','每位會員只能讓 AI 使用自己的帳號。']] as const).map(([v,name,text])=><label key={name} className="ai-scope">
        <input type="radio" name="ai-open" checked={data.open===v} onChange={()=>void open(v)}/><b>{name}</b><small>{text}</small></label>)}</fieldset></section>
    <section className="panel notify-devices" aria-label="AI 網站"><h2>其他 AI 網站</h2>
      <p className="small-note">不在內建清單的網站第一次要接上時，會先擋下並列在這裡。只核准你認得的網站：核准後，會員的授權會送到那裡。</p>
      {data.sites.length?<ul className="ai-sites">{data.sites.map(s=>{const [text,badge]=siteStates[s.state]
        return <li key={s.host} data-site={s.host} data-state={s.state}><div><b>{s.host}</b><small>{[s.name&&`自稱「${s.name}」`,s.attempts>0&&`試過 ${s.attempts} 次`,`最近 ${timeText(s.last_at)}`,s.decided_by&&`${s.decided_by} 決定`].filter(Boolean).join(' · ')}</small></div>
          <span className={'badge '+badge}>{text}</span><div className="ai-actions">{s.state!=='allowed'&&<button disabled={busy} onClick={()=>decide(s,'allowed')}>核准</button>}{s.state!=='blocked'&&<button className="notify-danger" disabled={busy} onClick={()=>decide(s,'blocked')}>拒絕</button>}</div></li>})}</ul>
        :<p className="small-note">目前沒有等待核准的網站。</p>}
      <h3>內建已核准</h3><p className="small-note">{data.built_in.map(b=>`${b.name}（${b.host}）`).join('、')}，以及裝在會員自己電腦上的軟體。</p></section>
  </>
}
