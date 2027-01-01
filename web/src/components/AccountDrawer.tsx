import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {api,post,timeText,type Row} from '../api'
import {useAuth,memberRoles,memberStatuses} from './Membership'
import {OTPSecurity,type SecurityGuard} from './OTP'
import {ConfirmIdentity,PasskeyPanel} from './Passkeys'
import {StrategyModules} from './StrategyModules'
import '../account.css'

const emptyGuard:SecurityGuard={dirty:false,busy:false,locked:false}
type GuardProps={onGuard:(g:SecurityGuard)=>void}

export function AccountDrawer({start='profile',onClose,onAuth,onSignedOut}:{start?:string;onClose:()=>void;onAuth:(r:Row)=>void;onSignedOut:()=>void}){
 const [tab,setTab]=useState(start),[warning,setWarning]=useState(''),[confirm,setConfirm]=useState<string|null>(null)
 const panel=useRef<HTMLDivElement>(null),guard=useRef<SecurityGuard>(emptyGuard),confirmRef=useRef(confirm)
 confirmRef.current=confirm
 const updateGuard=useCallback((g:SecurityGuard)=>{guard.current=g},[])
 const navigate=async(next:string)=>{
  const g=guard.current
  if(g.busy){setWarning('正在處理，請稍候。');return}
  if(g.locked){setWarning('請先保存一次性備援碼，勾選確認並按「完成」。');return}
  if(g.dirty){setConfirm(next);return}
  if(next==='close')onClose();else{setTab(next);setWarning('');guard.current=emptyGuard}
 }
 const navigateRef=useRef(navigate);navigateRef.current=navigate
 useLayoutEffect(()=>{
  const trigger=document.activeElement as HTMLElement,root=document.getElementById('root'),oldInert=root?.inert,overflow=document.body.style.overflow
  if(root)root.inert=true
  document.body.style.overflow='hidden';panel.current?.focus()
  const key=(e:KeyboardEvent)=>{
   // A dialog opened from here has the keys to itself.
   if(panel.current?.querySelector('dialog[open]'))return
   if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();if(confirmRef.current)setConfirm(null);else void navigateRef.current('close')}
   if(e.key==='Tab'){
    const scope=panel.current?.querySelector('[role="alertdialog"]')||panel.current
    const focusables=Array.from(scope?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')||[]).filter(el=>el.getClientRects().length)
    const first=focusables[0],last=focusables.at(-1)
    if(!first){e.preventDefault();return}
    if(e.shiftKey&&(document.activeElement===first||!focusables.includes(document.activeElement as HTMLElement))){e.preventDefault();last?.focus()}
    else if(!e.shiftKey&&(document.activeElement===last||!focusables.includes(document.activeElement as HTMLElement))){e.preventDefault();first.focus()}
   }
  }
  const leave=(e:BeforeUnloadEvent)=>{if(guard.current.dirty||guard.current.locked||guard.current.busy){e.preventDefault();e.returnValue=''}}
  window.addEventListener('keydown',key,true);window.addEventListener('beforeunload',leave)
  return()=>{window.removeEventListener('keydown',key,true);window.removeEventListener('beforeunload',leave);if(root)root.inert=!!oldInert;document.body.style.overflow=overflow;trigger?.focus()}
 },[])
 useEffect(()=>{if(confirm)panel.current?.querySelector<HTMLButtonElement>('[role="alertdialog"] button')?.focus()},[confirm])
 async function discard(){const next=confirm!;try{await guard.current.cancel?.();guard.current=emptyGuard;setConfirm(null);setWarning('');if(next==='close')onClose();else setTab(next)}catch{setConfirm(null);setWarning('無法取消驗證器變更，請稍後重試。')}}
 return createPortal(<div className="account-overlay" onPointerDown={e=>{if(e.target===e.currentTarget)void navigate('close')}}><div className="account-drawer" role="dialog" aria-modal="true" aria-labelledby="account-title" tabIndex={-1} ref={panel}>
  <header className="account-heading"><div><span className="eyebrow">個人資料與安全</span><h2 id="account-title">我的帳號</h2></div><button type="button" aria-label="關閉我的帳號" onClick={()=>navigate('close')}>✕</button></header>
  <div className="account-tabs" role="tablist" aria-label="帳號分類">{[['profile','基本資料'],['password','修改密碼'],['otp','兩步驟驗證'],['passkeys','通行密鑰'],['modules','功能模組']].map(([key,label])=><button id={'account-tab-'+key} role="tab" aria-selected={tab===key} aria-controls="account-content" key={key} className={tab===key?'active':''} onClick={()=>key!==tab&&navigate(key)}>{label}</button>)}</div>
  <div className="account-body" id="account-content" role="tabpanel" aria-labelledby={'account-tab-'+tab}>
   {warning&&<p className="notice" role="alert">{warning}</p>}
   {tab==='profile'?<ProfileForm onAuth={onAuth} onGuard={updateGuard}/>:tab==='modules'?<section className="account-section"><h3>策略優化模組</h3><StrategyModules/></section>:tab==='password'?<PasswordForm onSignedOut={onSignedOut} onGuard={updateGuard} onPasskeys={()=>void navigate('passkeys')}/>:tab==='passkeys'?<PasskeyPanel onGuard={updateGuard}/>:<OTPSecurity onAuth={onAuth} onGuard={updateGuard}/>}
  </div>
  {confirm&&<div className="account-confirm-backdrop"><section className="account-confirm" role="alertdialog" aria-modal="true" aria-labelledby="discard-title"><h3 id="discard-title">放棄尚未儲存的編輯？</h3><p>尚未送出的內容將清除；驗證器更換流程會取消。已寄出的 Email 驗證申請仍可稍後回來完成。</p><div className="form-actions"><button onClick={()=>{setConfirm(null);panel.current?.focus()}}>繼續編輯</button><button className="primary" onClick={discard}>確認放棄</button></div></section></div>}
 </div></div>,document.body)
}

function ProfileForm({onAuth,onGuard}:{onAuth:(r:Row)=>void}&GuardProps){
 const u=useAuth()!,[name,setName]=useState(u.display_name||''),[email,setEmail]=useState(u.email||''),[touched,setTouched]=useState(false),[code,setCode]=useState(''),[flow,setFlow]=useState<Row|null>(null),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[message,setMessage]=useState(''),[now,setNow]=useState(Date.now()),[changing,setChanging]=useState(false)
 const dirty=name!==(u.display_name||'')||changing&&(email!==(u.email||'')||touched)||!!code
 useEffect(()=>{onGuard({dirty,busy,locked:false})},[dirty,busy,onGuard])
 useEffect(()=>{let active=true;api('/auth/email-change').then(r=>{if(active)setFlow(r.challenge)}).catch(e=>{if(active)setError(e.message)}).finally(()=>{if(active)setLoading(false)});const t=setInterval(()=>setNow(Date.now()),1000);return()=>{active=false;clearInterval(t)}},[])
 async function run(fn:()=>Promise<void>){setBusy(true);setError('');setMessage('');try{await fn()}catch(e){setError((e as Error).message);if(flow)api('/auth/email-change').then(r=>setFlow(r.challenge)).catch(()=>{})}finally{setBusy(false)}}
 const remaining=flow?Math.max(0,Math.ceil((Date.parse(flow.resend_at)-now)/1000)):0
 return <><div className="account-identity"><span className="avatar">{u.username.slice(0,1).toUpperCase()}</span><div><h3>{u.display_name||u.username}</h3><span>{memberRoles[u.role]} · {memberStatuses[u.status]}</span></div></div>
  <dl className="account-facts"><div><dt>登入帳號</dt><dd>{u.username}</dd></div><div><dt>加入日期</dt><dd>{u.created_at?new Date(u.created_at).toLocaleDateString('zh-TW',{timeZone:'Asia/Taipei'}):'—'}</dd></div><div><dt>角色</dt><dd>{memberRoles[u.role]}</dd></div><div><dt>會員狀態</dt><dd>{memberStatuses[u.status]}</dd></div></dl>
  {error&&<p role="alert" className="notice error">{error}</p>}{message&&<p role="status" className="notice">{message}</p>}
  <form className="account-section" onSubmit={e=>{e.preventDefault();void run(async()=>{const r=await post('/auth/profile',{display_name:name},'PUT');onAuth(r);setName(r.user.display_name);setMessage('顯示名稱已儲存。')})}}><h3>個人資料</h3><label>顯示名稱<input maxLength={50} required value={name} onChange={e=>setName(e.target.value)}/></label><button className="primary" disabled={busy||name===(u.display_name||'')}>儲存顯示名稱</button></form>
  <section className="account-section"><div className="account-section-heading"><h3>Email</h3><span className={'badge '+(u.email_verified_at?'complete':'none')}>{u.email_verified_at?'已驗證':u.email?'尚未驗證':'尚未提供'}</span></div><p className="account-email">{u.email||'新增信箱後，也可使用 Email 登入。'}</p>
  {loading?<p>正在讀取驗證狀態…</p>:flow?<form onSubmit={e=>{e.preventDefault();void run(async()=>{const r=await post('/auth/email-change/verify',{code});onAuth(r);setEmail(r.user.email);setFlow(null);setCode('');setChanging(false);setMessage(r.message)})}}>
   <p>驗證碼已申請寄往 <strong className="account-email">{flow.email}</strong></p><p className="small-note">{flow.delivery_state==='sent'?'請查看收件匣或垃圾郵件。':flow.delivery_state==='failed'?'寄送失敗，請稍後重新寄送。':'寄送狀態尚待確認，可稍後重寄。'}<br/>有效至 {timeText(flow.expires_at)}；尚可嘗試 {flow.attempts_remaining} 次。成功前原信箱保持有效。</p>
   <label>Email 六位數驗證碼<input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,''))} required/></label>
   <div className="form-actions"><button className="primary" disabled={busy||code.length!==6||Date.parse(flow.expires_at)<=now}>確認並更新 Email</button><button type="button" disabled={busy||remaining>0} onClick={()=>run(async()=>{const r=await post('/auth/email-change/resend');setFlow(r.challenge);setCode('');setNow(Date.now())})}>{remaining?`${remaining} 秒後可重寄`:'重新寄送'}</button><button type="button" disabled={busy} onClick={()=>run(async()=>{await post('/auth/email-change',{},'DELETE');setFlow(null);setCode('');setChanging(false);setEmail(u.email||'')})}>取消申請</button></div>
  </form>:changing?<ConfirmIdentity label="確認身分並寄送驗證信" busy={busy} onTouched={setTouched} onCancel={()=>{setChanging(false);setTouched(false);setEmail(u.email||'')}} note="Email 驗證碼有效 15 分鐘，每分鐘可寄一次，每小時最多五次。驗證成功會撤銷其他裝置登入，保留目前登入到期時間。" onProof={async proof=>{setMessage('');const r=await post('/auth/email-change',{email,...proof});setFlow(r.challenge);setChanging(false);setTouched(false)}}>
   <label>要驗證的 Email<input type="email" autoComplete="email" maxLength={254} required value={email} onChange={e=>setEmail(e.target.value)}/></label>
  </ConfirmIdentity>:<button disabled={busy} onClick={()=>setChanging(true)}>{!u.email?'新增 Email':u.email_verified_at?'更換 Email':'驗證或更換 Email'}</button>}
  </section></>
}
function PasswordForm({onSignedOut,onGuard,onPasskeys}:{onSignedOut:()=>void;onPasskeys:()=>void}&GuardProps){
 const [current,setCurrent]=useState(''),[password,setPassword]=useState(''),[confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
 useEffect(()=>{onGuard({dirty:!!(current||password||confirm),busy,locked:false})},[current,password,confirm,busy,onGuard])
 async function save(e:React.FormEvent){e.preventDefault();setError('');if(password!==confirm){setError('兩次輸入的新密碼不一致。');return}setBusy(true);try{await post('/auth/password',{current_password:current,new_password:password});onSignedOut()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 return <form className="account-section" onSubmit={save}><h3>修改密碼</h3><p className="small-note">密碼更新後，包含目前裝置的所有登入都會失效。請使用新密碼與驗證器重新登入。通行密鑰不受影響；懷疑帳號被別人用過時，請一併<button type="button" className="text-button" onClick={onPasskeys}>檢查通行密鑰</button>。</p>{error&&<p role="alert" className="notice error">{error}</p>}<label>目前密碼<input type="password" autoComplete="current-password" maxLength={256} required value={current} onChange={e=>setCurrent(e.target.value)}/></label><label>新密碼<input type="password" autoComplete="new-password" minLength={12} maxLength={256} required value={password} onChange={e=>setPassword(e.target.value)} placeholder="至少 12 個字元"/></label><label>確認新密碼<input type="password" autoComplete="new-password" minLength={12} maxLength={256} required value={confirm} onChange={e=>setConfirm(e.target.value)}/></label><button className="primary" disabled={busy}>更新密碼並重新登入</button></form>
}
