import {Fragment,useEffect,useRef,useState} from 'react'
import {PhoneBehind} from './PhoneList'
import {api,post,timeText} from '../api'
import {kindLabels,kinds,type NotifyDelivery,type NotifyKind} from '../notifications'
import {cellBadges,methodText,noFilter,outcomes,outcomeText,recordSource,recordsPath,sources,stateText,wayLabels,ways,
  type Binding,type Bindings,type BoundMember,type NotifyRecord,type NotifyRecords,type RecordFilter} from '../notify-admin'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {memberStatuses} from './Membership'
import {NotifyBot} from './NotifyBot'
import {NotifyDeliveryDetail} from './NotifyDeliveryDetail'
import {methodIcons} from './NotifyIcons'
import './PineNotify.css'
import './Notifications.css'
import './NotifyAdmin.css'

type Tab = 'bindings'|'records'|'bot'

/** 通知管理 (user, 2026-12-26), for administrators: how every member can be
 *  reached, everything that was sent, and the site's Telegram bot. */
export default function NotifyAdmin({notify,openStock,start='bindings'}:{notify:(text:string)=>void;openStock:(symbol:string,date:string)=>void;start?:'bindings'|'bot'}) {
  const [tab,setTab]=useState<Tab>(start),[filter,setFilter]=useState<RecordFilter>(noFilter)
  const tabs:[Tab,string][]=[['bindings','綁定狀態'],['records','通知紀錄'],['bot','網站機器人']]
  return <>
    <div className="research-tabs notify-tabs" role="tablist" aria-label="通知管理">
      {tabs.map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} className={tab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}
    </div>
    {tab==='bindings'&&<Members notify={notify} onRecords={user=>{setFilter({...noFilter,user:String(user)});setTab('records')}}/>}
    {tab==='records'&&<Records filter={filter} onFilter={setFilter} openStock={openStock}/>}
    {tab==='bot'&&<Bot notify={notify}/>}
  </>
}

function Bot({notify}:{notify:(text:string)=>void}) {
  const data=useResource<Bindings>('/admin/notify/bindings?page_size=1')
  if (!data.data) return <p className={data.error?'notice error':'loading-row'} role="status">{data.error||'載入機器人設定…'}</p>
  return <NotifyBot site={data.data.site_bot} notify={notify} onChange={data.reload}/>
}

/** What was asked for before stays on the page while its successor is read. */
function useKept<T>(value:T|null|undefined):T|null {
  const kept=useRef<T|null>(null)
  if (value) kept.current=value
  return value??kept.current
}

function Members({notify,onRecords}:{notify:(text:string)=>void;onRecords:(user:number)=>void}) {
  const [q,setQ]=useState(''),[kind,setKind]=useState<NotifyKind|''>(''),[show,setShow]=useState(''),[page,setPage]=useState(1),[open,setOpen]=useState(0)
  const list=useResource<Bindings>('/admin/notify/bindings?'+new URLSearchParams({q:q.trim(),kind,show,page:String(page)}),30000)
  const data=useKept(list.data)
  if (!data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入會員的綁定…'}</p>
  return <div className="notify-methods notify-admin">
    <div className="notify-method-cards" role="group" aria-label="通知方式">
      {data.methods.map(m=>{
        const [text,tone]=methodText(m),active=kind===m.kind
        return <button key={m.kind} type="button" aria-pressed={active} className={'notify-method-card'+(active?' active':'')} onClick={()=>{setKind(active?'':m.kind);setPage(1)}}>
          <span className="notify-method-icon" aria-hidden>{methodIcons[m.kind]}</span>
          <span className="notify-method-text"><b>{kindLabels[m.kind]}</b><small>{m.members} 位會員，共 {m.total} 個</small></span>
          <span className={'badge '+tone}>{text}</span>
        </button>})}
    </div>
    <section className="panel notify-devices" aria-label="會員的綁定">
      {!data.service.alive&&<p className="notice" role="status">通知服務目前沒有回應，恢復之前不會送出盤中與任務通知。</p>}
      {list.error&&<p className="notice error" role="alert">{list.error}</p>}
      <PhoneBehind title="篩選" count={[q,kind,show].filter(Boolean).length}><div className="notify-admin-filters">
        <label>搜尋會員<input value={q} placeholder="帳號或顯示名稱" onChange={e=>{setQ(e.target.value);setPage(1)}}/></label>
        <label>通知方式<select value={kind} onChange={e=>{setKind(e.target.value as NotifyKind|'');setPage(1)}}><option value="">全部</option>{kinds.map(k=><option key={k} value={k}>{kindLabels[k]}</option>)}</select></label>
        <label>顯示<select value={show} onChange={e=>{setShow(e.target.value);setPage(1)}}><option value="">全部會員</option><option value="problem">有停用或最近失敗的</option><option value="none">都沒有綁定的</option></select></label>
      </div></PhoneBehind>
      {data.items.length?<div className="table-scroll"><table className="notify-admin-members"><thead><tr><th>會員</th>{kinds.map(k=><th key={k}>{kindLabels[k]}</th>)}<th/></tr></thead><tbody>
        {data.items.map(member=><Fragment key={member.id}>
          <tr className={open===member.id?'selected':''} data-member={member.username}>
            <td><b>{member.display_name}</b><small className="notify-body">{member.username}{member.status!=='active'&&`・${memberStatuses[member.status]??member.status}`}</small></td>
            {kinds.map(k=>{const cells=cellBadges(member,k);return <td key={k} data-label={kindLabels[k]}><span className="notify-admin-badges">{cells.length?cells.map(c=><span key={c.text} className={'badge '+c.badge}>{c.text}</span>):<span className="notify-admin-none">未綁定</span>}</span></td>})}
            <td><button aria-expanded={open===member.id} onClick={()=>setOpen(open===member.id?0:member.id)}>{open===member.id?'收合':'查看'}</button></td>
          </tr>
          {open===member.id&&<tr className="notify-admin-open"><td colSpan={5}><Member member={member} notify={notify} onChange={list.reload} onRecords={()=>onRecords(member.id)}/></td></tr>}
        </Fragment>)}</tbody></table></div>:<p className="small-note">沒有符合的會員。</p>}
      <Pages total={`共 ${data.total} 位`} page={data.page} pages={data.total_pages} onPage={setPage}/>
    </section>
  </div>
}

function Pages({total,page,pages,onPage}:{total:string;page:number;pages:number;onPage:(page:number)=>void}) {
  return <div className="pagination"><span>{total} · {page}／{pages} 頁</span><div><button disabled={page<=1} onClick={()=>onPage(page-1)}>上一頁</button><button disabled={page>=pages} onClick={()=>onPage(page+1)}>下一頁</button></div></div>
}

/** One member's bindings: each can be stopped, taken back or tested. */
function Member({member,notify,onChange,onRecords}:{member:BoundMember;notify:(text:string)=>void;onChange:()=>Promise<void>;onRecords:()=>void}) {
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),[tested,setTested]=useState<Record<string,{ok:boolean;text:string}>>({})
  const [ask,confirmDialog]=useConfirm()
  const nameOf=(b:Binding)=>b.label||kindLabels[b.kind],keyOf=(b:Binding)=>b.kind+b.id
  async function act(b:Binding,action:'stop'|'restore'|'test') {
    if (action==='stop'&&!await ask({title:`停用「${nameOf(b)}」？`,message:`${member.display_name} 的通知都不會再送到這裡，本人也不能自行恢復。綁定會保留，之後可以按「恢復」。`,confirm:'停用',danger:true})) return
    if (action==='test'&&!await ask({title:`送測試訊息到「${nameOf(b)}」？`,message:`${member.display_name} 會真的收到一則測試通知。`,confirm:'送出'})) return
    setBusy(keyOf(b));setError('')
    try {
      const done=await post(`/admin/notify/bindings/${b.kind}/${b.id}/${action}`)
      if (action==='test') {
        const r=(done as NotifyDelivery).results?.[0]
        setTested(old=>({...old,[keyOf(b)]:r?.ok?{ok:true,text:'測試訊息已送出，請向會員確認有沒有收到。'}:{ok:false,text:'測試訊息沒有送出：'+(r?.error||'沒有回應')}}))
      } else {
        setTested(({[keyOf(b)]:_,...rest})=>rest)
        notify(action==='stop'?`已停用「${nameOf(b)}」`:`已恢復「${nameOf(b)}」`)
      }
    } catch (e) {setError((e as Error).message)}
    await onChange();setBusy('')
  }
  return <div className="notify-admin-member" aria-label={`${member.display_name} 的綁定`}>
    {confirmDialog}
    {error&&<div className="save-problem" role="alert"><span aria-hidden>!</span><p><b>沒有完成</b>{error}</p></div>}
    {member.bindings.length?<ul className="notify-method-list">{[...member.bindings].sort((a,b)=>kinds.indexOf(a.kind)-kinds.indexOf(b.kind)||a.id-b.id).map(b=>{
      const [text,badge]=stateText(b),t=tested[keyOf(b)],hint=b.kind==='browser'?'':b.hint
      return <li key={keyOf(b)} data-binding={keyOf(b)} data-state={b.state}>
        <div className="notify-method-main"><b><span className="notify-admin-kind" aria-hidden>{methodIcons[b.kind]}</span>{nameOf(b)}</b>
          <small>{[kindLabels[b.kind],hint,`綁定於 ${timeText(b.created_at)}`,`最近送達 ${b.last_success_at?timeText(b.last_success_at):'—'}`].filter(Boolean).join(' · ')}</small>
          {b.last_error&&b.state!=='ok'&&<small className="notify-tested fail">原因：{b.last_error}</small>}
          {b.stopped_at&&<small className="notify-tested">{b.stopped_by||'管理員'} 於 {timeText(b.stopped_at)} 停用</small>}
          {t&&<small className={'notify-tested '+(t.ok?'ok':'fail')} role="status">{t.text}</small>}</div>
        <span className={'badge '+badge}>{text}</span>
        <div className="notify-row-actions">
          <button disabled={!!busy||!!b.stopped_at} title={b.stopped_at?'先恢復才能送測試訊息':undefined} onClick={()=>void act(b,'test')}>{busy===keyOf(b)?'處理中…':'送測試訊息'}</button>
          {b.stopped_at?<button disabled={!!busy} onClick={()=>void act(b,'restore')}>恢復</button>:<button className="notify-danger" disabled={!!busy} onClick={()=>void act(b,'stop')}>停用</button>}</div>
      </li>})}</ul>:<p className="small-note">這位會員還沒有綁定任何通知方式。</p>}
    <button onClick={onRecords}>看這位會員的通知紀錄</button>
  </div>
}

function Records({filter,onFilter,openStock}:{filter:RecordFilter;onFilter:(f:RecordFilter)=>void;openStock:(symbol:string,date:string)=>void}) {
  const [page,setPage]=useState(1),[open,setOpen]=useState(''),[words,setWords]=useState(filter.q)
  const list=useResource<NotifyRecords>(recordsPath(filter,page),30000)
  const data=useKept(list.data)
  const set=(change:Partial<RecordFilter>)=>{onFilter({...filter,...change});setPage(1);setOpen('')}
  // The words are asked for once the typing stops.
  const ask=useRef(set);ask.current=set
  useEffect(()=>{if(words===filter.q)return;const timer=setTimeout(()=>ask.current({q:words}),350);return ()=>clearTimeout(timer)},[words,filter.q])
  if (!data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入通知紀錄…'}</p>
  const asked=Object.values(filter).some(Boolean)
  return <section className="panel notify-history notify-admin" aria-label="全部會員的通知紀錄">
    <PhoneBehind title="篩選" count={Object.values(filter).filter(Boolean).length}><div className="notify-admin-filters">
      <label>會員<select value={filter.user} onChange={e=>set({user:e.target.value})}><option value="">全部</option>{data.members.map(m=><option key={m.id} value={m.id}>{m.display_name}（{m.username}）</option>)}</select></label>
      <label>來源<select value={filter.source} onChange={e=>set({source:e.target.value})}><option value="">全部</option>{sources.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
      <label>送達方式<select value={filter.way} onChange={e=>set({way:e.target.value})}><option value="">全部</option>{ways.map(w=><option key={w} value={w}>{wayLabels[w]}</option>)}</select></label>
      <label>結果<select value={filter.outcome} onChange={e=>set({outcome:e.target.value})}><option value="">全部</option>{outcomes.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
      <label>從<input type="date" value={filter.from} max={filter.to||undefined} onChange={e=>set({from:e.target.value})}/></label>
      <label>到<input type="date" value={filter.to} min={filter.from||undefined} onChange={e=>set({to:e.target.value})}/></label>
      <label>關鍵字<input value={words} placeholder="標題、內容或規則名稱" onChange={e=>setWords(e.target.value)}/></label>
    </div></PhoneBehind>
    <p className="small-note notify-admin-note">保留最近 {data.days} 天的紀錄，包含寄出的信件。{asked&&<button className="link" onClick={()=>{setWords('');onFilter(noFilter);setPage(1);setOpen('')}}>清除篩選</button>}</p>
    {list.error&&<p className="notice error" role="alert">{list.error}</p>}
    {data.items.length?<div className="table-scroll"><table className="notify-runs notify-admin-records"><thead><tr><th>時間</th><th>會員</th><th>來源</th><th>通知</th><th>方式</th><th>結果</th><th/></tr></thead><tbody>
      {data.items.map(r=>{
        const [text,badge]=outcomeText(r)
        return <Fragment key={r.key}>
          <tr className={open===r.key?'selected':''} data-record={r.key}>
            <td>{timeText(r.at)}</td><td>{r.member}</td><td>{recordSource(r)}</td><td><b>{r.title}</b><small className={'notify-body notify-admin-body'+(r.source==='ai'||r.source==='passkey'?' notify-lines':'')}>{r.body}</small></td>
            <td>{r.ways.length?r.ways.map(w=>wayLabels[w]).join('、'):'—'}</td><td><span className={'badge '+badge}>{text}</span></td>
            <td>{(r.id>0&&!r.ways.includes('mail')||r.error)&&<button aria-expanded={open===r.key} onClick={()=>setOpen(open===r.key?'':r.key)}>{open===r.key?'收合':'查看'}</button>}</td>
          </tr>
          {open===r.key&&<tr className="notify-admin-open"><td colSpan={7}><Detail record={r} openStock={openStock}/></td></tr>}
        </Fragment>})}</tbody></table></div>:<p className="small-note">{asked?'沒有符合的紀錄。':'還沒有通知紀錄。'}</p>}
    <Pages total={`共 ${data.total} 則`} page={data.page} pages={data.total_pages} onPage={p=>{setPage(p);setOpen('')}}/>
  </section>
}

function Detail({record,openStock}:{record:NotifyRecord;openStock:(symbol:string,date:string)=>void}) {
  const mail=record.ways.includes('mail')
  const [detail,setDetail]=useState<NotifyDelivery|null>(null),[error,setError]=useState('')
  useEffect(()=>{
    if (mail) return
    let stale=false
    api<NotifyDelivery>('/admin/notify/records/'+record.id).then(d=>{if(!stale)setDetail(d)}).catch(e=>{if(!stale)setError((e as Error).message)})
    return ()=>{stale=true}
  },[record.id,mail])
  if (mail) return <p className="notice error">信件沒有寄出：{record.error}</p>
  if (!detail) return <p className={error?'notice error':'small-note'} role="status">{error||'讀取中…'}</p>
  return <NotifyDeliveryDetail detail={detail} openStock={openStock}/>
}
