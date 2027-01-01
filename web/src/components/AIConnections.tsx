import {useState} from 'react'
import {PhoneAbout,PhoneBehind} from './PhoneList'
import {api,post,dateText,timeText} from '../api'
import {callsPath,countText,isLive,noCalls,scopeName,scopeNames,stateReason,stateText,type AICalls,type AIConnection,type AIConnections as Data,type AIScope,type CallFilter} from '../ai-connections'
import {AIGuide} from './AIGuide'
import {AIMark,Examples,Manuals,Problem,ScopeChoices,WaysCompared} from './AIParts'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {useAuth} from './Membership'
import './Notifications.css'
import './NotifyAdmin.css'

/** AI 連線 (user, 2026-12-28): which AI are connected to the member's account,
 *  how to connect another, and what each did. */
export default function AIConnections({notify,onCount}:{notify:(text:string)=>void;onCount:()=>void}) {
  const admin=useAuth()?.role==='admin'
  const list=useResource<Data>('/ai/connections',20000),[guiding,setGuiding]=useState(false),[tab,setTab]=useState<'ai'|'calls'>('ai'),[filter,setFilter]=useState<CallFilter>(noCalls)
  const reload=async()=>{await list.reload();onCount()}
  if (!list.data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入 AI 連線…'}</p>
  const live=list.data.items.filter(isLive),over=list.data.items.filter(c=>!isLive(c)),names=list.data.names
  return <>
    <section className="panel ai-summary" aria-label="總覽"><div><h2>{countText(live.length)}</h2>
      <PhoneAbout title="AI 看得到什麼、會通知什麼"><p>AI 只看得到你自己的資料，能做什麼由你勾選，隨時可以改或中斷。它查到的內容會傳到該 AI 公司（地端 AI 除外）。</p>
      <p>有 AI 接上或中斷時，會寄信給你，也會送到你在「通知設定」設好的通知方式。</p></PhoneAbout></div>
      {!guiding&&!!list.data.items.length&&<button className="primary" onClick={()=>{setGuiding(true);setTab('ai')}}>接上新的 AI</button>}</section>
    {(guiding||!list.data.items.length)&&<AIGuide data={list.data} admin={admin} onChange={reload} onClose={guiding?()=>setGuiding(false):undefined}/>}
    {!list.data.items.length&&<PhoneAbout title="可以這樣跟 AI 說"><Examples/></PhoneAbout>}
    {!!list.data.items.length&&<>
      <div className="research-tabs notify-tabs" role="tablist" aria-label="AI 連線">
        <button role="tab" aria-selected={tab==='ai'} className={tab==='ai'?'active':''} onClick={()=>setTab('ai')}>我的 AI</button>
        <button role="tab" aria-selected={tab==='calls'} className={tab==='calls'?'active':''} onClick={()=>setTab('calls')}>操作紀錄</button></div>
      {tab==='ai'&&<>
        {live.length?<div className="ai-cards">{live.map(c=><Card key={c.id} c={c} names={names} admin={admin} notify={notify} onChange={reload} onCalls={()=>{setFilter({...noCalls,connection:String(c.id)});setTab('calls')}}/>)}</div>
          :<p className="small-note">目前沒有可用的連線。</p>}
        {!!over.length&&<details className="panel ai-old" open={!live.length}><summary>已失效或中斷的 {over.length} 個（保留 30 天）</summary><div className="ai-cards">{over.map(c=><Card key={c.id} c={c} names={names} admin={admin} notify={notify} onChange={reload}/>)}</div></details>}</>}
      {tab==='ai'&&!guiding&&<PhoneAbout title="可以這樣跟 AI 說"><Examples/></PhoneAbout>}
      {tab==='ai'&&!guiding&&<PhoneAbout title="外掛程式與操作手冊"><section className="panel ai-plugin" aria-label="外掛程式">
        <WaysCompared/>
        <div className="ai-plugin-now"><h3>暮盤給 AI 的操作手冊</h3><p className="small-note">手冊放在暮盤網站，AI 每次使用時才來讀，所以會自動更新，不用重裝。外掛本身目前是 {list.data.plugin.version} 版；裝的是 1.1.0 或更早的版本，請再裝最後一次。</p>
          <Manuals plugin={list.data.plugin}/><button onClick={()=>{setGuiding(true);scrollTo({top:0})}}>安裝或更新外掛程式</button></div></section></PhoneAbout>}
      {tab==='calls'&&<section className="panel notify-history notify-admin" aria-label="操作紀錄">
        <Calls base="/ai/calls" filter={filter} onFilter={setFilter} connections={list.data.items}/></section>}</>}
  </>
}

function Card({c,names,admin,notify,onChange,onCalls}:{c:AIConnection;names:Record<string,string>;admin:boolean;notify:(t:string)=>void;onChange:()=>Promise<void>;onCalls?:()=>void}) {
  const [editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[ask,dialog]=useConfirm()
  const [name,setName]=useState(c.name),[given,setGiven]=useState<AIScope[]>(c.scopes),[compact,setCompact]=useState(c.compact)
  const [text,badge]=stateText(c),why=stateReason(c),live=isLive(c)
  async function act(run:()=>Promise<unknown>,done:string) {
    setBusy(true);setError('')
    try {await run();notify(done);setEditing(false)} catch(e) {setError((e as Error).message)}
    await onChange();setBusy(false)
  }
  const stop=async()=>{if(await ask({title:`中斷「${c.name}」？`,message:'這個 AI 會立刻不能再使用你的帳號。之後要用時需要重新接上。',confirm:'中斷',danger:true}))void act(()=>api('/ai/connections/'+c.id,{method:'DELETE'}),`已中斷「${c.name}」`)}
  return <article className={'ai-card'+(live?'':' is-broken')} data-ai={c.id} data-state={c.state} aria-label={c.name}>{dialog}
    <div className="ai-card-head"><AIMark software={c.software}/><div><b>{c.name}</b><small>{names[c.software]??'AI'}・{c.kind==='key'?'連線金鑰':'登入同意'}</small></div><span className={'badge '+badge}>{text}</span></div>
    {why&&<p className="ai-why">{why}</p>}
    {error&&<Problem>{error}</Problem>}
    {editing?<form className="ai-form" onSubmit={e=>{e.preventDefault();void act(()=>post('/ai/connections/'+c.id,{name,scopes:given,compact},'PUT'),'已儲存。AI 軟體可能要開新對話才會看到改變')}}>
      <label className="ai-field">名稱<input type="text" value={name} maxLength={50} required onChange={e=>setName(e.target.value)}/></label>
      <ScopeChoices value={given} onChange={setGiven} admin={admin}/>
      <label className="ai-check"><input type="checkbox" checked={compact} onChange={e=>setCompact(e.target.checked)}/><span><b>精簡模式</b>：工具較少、回答較短，適合小模型。</span></label>
      <div className="ai-actions"><button type="button" onClick={()=>{setEditing(false);setName(c.name);setGiven(c.scopes);setCompact(c.compact)}}>取消</button><button className="primary" disabled={busy}>{busy?'儲存中…':'儲存'}</button></div></form>
    :<><dl className="ai-facts"><dt>可以做</dt><dd>{scopeNames(c.scopes,c.compact)}</dd>
      <dt>接上</dt><dd>{timeText(c.created_at)}</dd><dt>最近使用</dt><dd>{c.last_used_at?timeText(c.last_used_at):'還沒用過'}</dd>
      {c.expires_at&&<><dt>金鑰到期</dt><dd>{dateText(c.expires_at)}</dd></>}
      <dt>30 天內</dt><dd>{c.calls} 次操作{c.failed>0&&`，${c.failed} 次沒有完成`}</dd></dl>
      {live&&<div className="ai-actions"><button onClick={()=>setEditing(true)}>改名稱與權限</button>{onCalls&&<button onClick={onCalls}>看操作紀錄</button>}<button className="notify-danger" disabled={busy} onClick={()=>void stop()}>中斷連線</button></div>}</>}
  </article>
}

/** 操作紀錄 of a member, or of everybody for 「AI 管理」. */
export function Calls({base,filter,onFilter,connections,members,names}:{base:string;filter:CallFilter;onFilter:(f:CallFilter)=>void;connections?:AIConnection[];members?:{id:number;display_name:string;username:string}[];names?:Record<string,string>}) {
  const [page,setPage]=useState(1),list=useResource<AICalls>(callsPath(base,filter,page),30000)
  const set=(change:Partial<CallFilter>)=>{onFilter({...filter,...change});setPage(1)}
  const asked=Object.values(filter).some(Boolean),data=list.data
  return <>
    <PhoneBehind title="篩選" count={Object.values(filter).filter(Boolean).length}><div className="notify-admin-filters">
      {members&&<label>會員<select value={filter.user} onChange={e=>set({user:e.target.value})}><option value="">全部</option>{members.map(m=><option key={m.id} value={m.id}>{m.display_name}（{m.username}）</option>)}</select></label>}
      {connections&&<label>AI<select value={filter.connection} onChange={e=>set({connection:e.target.value})}><option value="">全部</option>{connections.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>}
      {names&&<label>AI<select value={filter.software} onChange={e=>set({software:e.target.value})}><option value="">全部</option>{Object.entries(names).map(([id,n])=><option key={id} value={id}>{n}</option>)}</select></label>}
      <label>動作<select value={filter.scope} onChange={e=>set({scope:e.target.value})}><option value="">全部</option>{(['read','run','manage','admin'] as const).map(s=><option key={s} value={s}>{scopeName(s)}</option>)}</select></label>
      <label>結果<select value={filter.result} onChange={e=>set({result:e.target.value})}><option value="">全部</option><option value="ok">成功</option><option value="failed">沒有完成</option></select></label>
      <label>從<input type="date" value={filter.from} max={filter.to||undefined} onChange={e=>set({from:e.target.value})}/></label>
      <label>到<input type="date" value={filter.to} min={filter.from||undefined} onChange={e=>set({to:e.target.value})}/></label>
      <label>關鍵字<input value={filter.q} placeholder="動作或股票" onChange={e=>set({q:e.target.value})}/></label>
    </div></PhoneBehind>
    <p className="small-note notify-admin-note">保留最近 30 天。只記做了什麼，不會有和 AI 的對話內容。{asked&&<button className="link" onClick={()=>{onFilter(noCalls);setPage(1)}}>清除篩選</button>}</p>
    {list.error&&<p className="notice error" role="alert">{list.error}</p>}
    {!data?<p className="loading-row" role="status">載入操作紀錄…</p>:data.items.length?<div className="table-scroll"><table className="ai-calls"><thead><tr><th>時間</th>{members&&<th>會員</th>}<th>AI</th><th>做了什麼</th><th>結果</th></tr></thead><tbody>
      {data.items.map(k=><tr key={k.id} data-call={k.id}><td>{timeText(k.at)}</td>{members&&<td>{k.member}</td>}<td>{k.name}</td><td className="ai-wide"><b>{k.tool}</b>{k.detail&&<>・{k.detail}</>}{!k.ok&&<small className="notify-body">{k.error}</small>}</td>
        <td><span className={'badge '+(k.ok?'completed':'failed')}>{k.ok?'成功':'沒有完成'}</span></td></tr>)}</tbody></table></div>:<p className="small-note">{asked?'沒有符合的紀錄。':'還沒有操作紀錄。'}</p>}
    {data&&<div className="pagination"><span>共 {data.total} 筆 · {data.page}／{data.total_pages} 頁</span><div><button disabled={data.page<=1} onClick={()=>setPage(data.page-1)}>上一頁</button><button disabled={data.page>=data.total_pages} onClick={()=>setPage(data.page+1)}>下一頁</button></div></div>}
  </>
}
