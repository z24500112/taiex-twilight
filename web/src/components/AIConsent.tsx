import {useCallback,useEffect,useState,type ReactNode} from 'react'
import {api,post,setCSRF,timeText} from '../api'
import type {AIScope} from '../ai-connections'
import {MemberAuth} from './Membership'
import {AIMark,Problem,ScopeChoices} from './AIParts'

type Asked = {redirect?:string;client?:{name:string;software:string;software_name:string;host:string;local:boolean};before?:{id:number;name:string;created_at:string;last_used_at:string|null}[]}

/** /oauth/authorize, where an AI sends its member: they sign in as always and
 *  say what it may do. Nothing goes back to the AI before that. */
export function AIConsent({logo}:{logo:ReactNode}) {
  // As the AI sent it: nothing on this page changes the address.
  const [query]=useState(()=>location.search)
  const [user,setUser]=useState<any>(null),[booting,setBooting]=useState(true),[error,setError]=useState('')
  const boot=useCallback(async()=>{
    try {const me=await api('/auth/me');setCSRF(me.csrf);setUser(me.user)} catch(e) {if((e as {status?:number}).status!==401)setError((e as Error).message)}
    setBooting(false)
  },[])
  useEffect(()=>{void boot();const out=()=>setUser(null);window.addEventListener('session-expired',out);return ()=>window.removeEventListener('session-expired',out)},[boot])
  if (booting) return <div className="boot">{logo}<span className="spinner"/>正在確認登入狀態</div>
  if (!user&&!error) return <MemberAuth setup={false} onAuth={d=>{setCSRF(d.csrf);setUser(d.user)}} onReset={()=>setUser(null)}/>
  return <main className="ai-consent-page">{logo}<section className="panel ai-consent" aria-label="同意 AI 連線">
    {error?<><h1>現在不能連線</h1><Problem title="出了問題">{error}</Problem></>:<Agree key={user.id} query={query} user={user} onOther={()=>void post('/auth/logout').finally(()=>setUser(null))}/>}
  </section></main>
}

function Agree({query,user,onOther}:{query:string;user:any;onOther:()=>void}) {
  const [asked,setAsked]=useState<Asked|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[left,setLeft]=useState(false)
  const [given,setGiven]=useState<AIScope[]>(['read','run']),[compact,setCompact]=useState(false),[replace,setReplace]=useState(true)
  const leave=(to:string)=>{setLeft(true);location.assign(to)}
  useEffect(()=>{let over=false;api<Asked>('/ai/authorize'+query).then(a=>{if(over)return;if(a.redirect)leave(a.redirect);else {setAsked(a);setReplace(!a.client?.local)}}).catch(e=>{if(!over)setError((e as Error).message)});return ()=>{over=true}},[query])
  async function answer(allow:boolean) {
    setBusy(true);setError('')
    try {leave((await post('/ai/authorize',{query,allow,scopes:given,compact,replaces:replace?asked?.before?.map(b=>b.id)??[]:[]})).redirect)}
    catch(e) {setError((e as Error).message);setBusy(false)}
  }
  if (error&&!asked) return <><h1>現在不能連線</h1><Problem title="這個連線沒有成立">{error}</Problem><p className="small-note">可以關閉這個分頁，回到 AI 軟體。<a href="/">前往暮盤</a></p></>
  if (left) return <p className="ai-state" role="status"><span className="spinner" aria-hidden/> 正在回到 AI 軟體…</p>
  if (!asked?.client) return <p role="status">讀取中…</p>
  const c=asked.client,known=c.software!=='other',before=asked.before??[]
  return <>
    <div className="ai-card-head"><AIMark software={c.software}/><h1>要讓「{known?c.software_name:c.name}」使用你的暮盤帳號嗎？</h1></div>
    <dl className="ai-facts"><dt>你的帳號</dt><dd>{user.display_name}（{user.username}） <button type="button" className="link-button" onClick={onOther}>換帳號</button></dd>
      <dt>會回到</dt><dd>{c.local?'這台電腦上的軟體':c.host}</dd>{!known&&<><dt>注意</dt><dd>這不是導覽列出的 AI。名稱是對方自己填的，請確認網站是你認得的。</dd></>}</dl>
    <p className="small-note">只有你自己剛剛在 AI 軟體按了連線，才同意。如果是別人傳來的連結，請按「不同意」。</p>
    <ScopeChoices value={given} onChange={setGiven} admin={user.role==='admin'}/>
    <label className="ai-check"><input type="checkbox" checked={compact} onChange={e=>setCompact(e.target.checked)}/><span><b>精簡模式</b>：工具較少、回答較短，適合小模型。一般的 AI 不用勾。</span></label>
    {!!before.length&&<label className="ai-check"><input type="checkbox" checked={replace} onChange={e=>setReplace(e.target.checked)}/><span>中斷之前接上的 {before.length} 個「{c.software_name}」（最近一次 {timeText(before[0].last_used_at??before[0].created_at)}）。用不同帳號或另一台電腦連線時不要勾。</span></label>}
    <p className="small-note">{c.local?'':'AI 查到的內容會傳到該 AI 公司。'}它拿不到你的密碼，之後可以在「AI 連線」修改權限或中斷。回測、估值與推論都是研究資料，不是投資建議。</p>
    {error&&<Problem>{error}</Problem>}
    <div className="ai-consent-actions"><button type="button" disabled={busy} onClick={()=>void answer(false)}>不同意</button><button type="button" className="primary" disabled={busy} onClick={()=>void answer(true)}>{busy?'處理中…':'同意並接上'}</button></div>
  </>
}
