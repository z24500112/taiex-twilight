import {useCallback,useEffect,useId,useRef,useState,type ReactNode} from 'react'
import {api,post,timeText,type Row} from '../api'
import {creationOptions,credentialJSON,passkeyProblem,passkeysSupported,requestOptions,tellAccepted,tellUnknown,type Passkey,type PasskeyList} from '../passkey'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {OTPCode,type SecurityGuard} from './OTP'
import './ConfirmDialog.css'
import './Passkeys.css'

// 通行密鑰 (user, 2027-01-02): signing in with a fingerprint, a face or the
// screen lock, and the same in place of the password and a code wherever the
// account asks for them again. docs/passkeys.md.

export const PasskeyIcon=({size=20}:{size?:number})=><svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="4"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6 1.3 0 2.5.3 3.5.9"/><circle cx="17.5" cy="13.5" r="2.5"/><path d="M17.5 16v5.5M17.5 19h2"/></svg>

const here=()=>passkeysSupported(window)
const get=async(options:Row,more:CredentialRequestOptions={})=>credentialJSON(await navigator.credentials.get({publicKey:requestOptions(options),...more}) as PublicKeyCredential)
const create=async(options:Row)=>credentialJSON(await navigator.credentials.create({publicKey:creationOptions(options)}) as PublicKeyCredential)
/** What went wrong: in the site's words, or in the browser's put into them. */
const problem=(e:unknown,adding=false)=>(e as Row).status?(e as Error).message:passkeyProblem(e,adding)

/** 「使用通行密鑰登入」, and the browser's own list at the account's field. */
export function PasskeyLogin({available,elsewhere,busy,onAuth,onError}:{available:boolean;elsewhere:string;busy:boolean;onAuth:(r:Row)=>void;onError:(m:string)=>void}) {
  const [asking,setAsking]=useState(false),[turn,setTurn]=useState(0),quiet=useRef<AbortController|null>(null),mounted=useRef(true)
  const usable=available&&here()
  const finish=async(options:Row,credential:Row)=>{
    try {onAuth(await post('/auth/passkey/login',{credential}))}
    catch (e) {if((e as Row).code==='passkey_unknown')tellUnknown(options.rpId,credential.id);throw e}
  }
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[])
  // The field's list waits for as long as the page is open; what the server
  // asked does not, so it is asked again before its time is up.
  useEffect(()=>{
    if (!usable||asking) return
    const stop=new AbortController();quiet.current=stop
    const again=setTimeout(()=>setTurn(n=>n+1),9*60_000)
    void (async()=>{
      if (!await PublicKeyCredential.isConditionalMediationAvailable?.()||stop.signal.aborted) return
      let options:Row
      try {options=(await post('/auth/passkey/login/options')).options} catch {return /* The button says so when it is pressed. */}
      if (stop.signal.aborted) return
      let credential:Row
      try {credential=await get(options,{mediation:'conditional',signal:stop.signal})} catch {return}
      onError('');setAsking(true)
      try {await finish(options,credential)} catch (e) {onError(problem(e))} finally {if(mounted.current)setAsking(false)}
    })()
    return ()=>{clearTimeout(again);stop.abort()}
  },[usable,asking,turn])
  async function press() {
    quiet.current?.abort();setAsking(true);onError('')
    try {const {options}=await post('/auth/passkey/login/options');await finish(options,await get(options))}
    catch (e) {onError(problem(e))} finally {if(mounted.current)setAsking(false)}
  }
  if (!available&&elsewhere) return <p className="passkey-elsewhere">通行密鑰要在正式網址使用：<a href={elsewhere}>{elsewhere}</a></p>
  return usable?<button type="button" className="passkey-login" disabled={busy||asking} onClick={press}><PasskeyIcon/>{asking?'請依照裝置的指示…':'使用通行密鑰登入'}</button>:null
}

export type Proof={password:string;code:string}|{passkey:Row}

/** Asks a member who is signed in to show it is still them: by a passkey when
 *  there is one, and by the password and a code. `children` are the form's own
 *  fields, above it; onProof throws what is wrong. */
export function ConfirmIdentity({label,note,busy,children,onProof,onCancel,onTouched}:{label:string;note?:ReactNode;busy?:boolean;children?:ReactNode;onProof:(p:Proof)=>Promise<void>;onCancel:()=>void;onTouched?:(touched:boolean)=>void}) {
  const [can,setCan]=useState<boolean|null>(()=>here()?null:false),[byPassword,setByPassword]=useState(false),[password,setPassword]=useState(''),[code,setCode]=useState(''),[working,setWorking]=useState(false),[error,setError]=useState('')
  useEffect(()=>{if(!here())return;let active=true;api<PasskeyList>('/auth/passkeys').then(l=>{if(active)setCan(l.available&&l.items.length>0)}).catch(()=>{if(active)setCan(false)});return ()=>{active=false}},[])
  useEffect(()=>{onTouched?.(!!(password||code))},[password,code])
  const byKey=can===true&&!byPassword,off=busy||working||can===null
  async function submit(e:React.FormEvent) {
    e.preventDefault();setWorking(true);setError('')
    try {await onProof(byKey?{passkey:await get((await post('/auth/passkey/confirm/options')).options)}:{password,code})}
    catch (e) {setError(problem(e))} finally {setPassword('');setCode('');setWorking(false)}
  }
  return <form className="confirm-identity" onSubmit={submit}>{children}
    {can===null?<p className="small-note">正在準備確認方式…</p>:!byKey&&<><label>目前密碼<input type="password" autoComplete="current-password" maxLength={256} required value={password} onChange={e=>setPassword(e.target.value)}/></label><OTPCode value={code} onChange={setCode}/><p className="small-note">驗證碼只能使用一次；剛使用過時，請等待 App 產生下一組。</p></>}
    {note&&<p className="small-note">{note}</p>}{error&&<p className="notice error" role="alert">{error}</p>}
    <div className="form-actions"><button className="primary" disabled={off}>{byKey?working?'請依照裝置的指示…':'用通行密鑰確認':label}</button>
      {can&&<button type="button" disabled={off} onClick={()=>{setByPassword(!byPassword);setPassword('');setCode('');setError('')}}>{byKey?'改用密碼和驗證碼':'改用通行密鑰'}</button>}
      <button type="button" disabled={busy||working} onClick={onCancel}>取消</button></div>
  </form>
}

/** 我的帳號's 通行密鑰. */
export function PasskeyPanel({onGuard}:{onGuard:(g:SecurityGuard)=>void}) {
  const list=useResource<PasskeyList>('/auth/passkeys'),data=list.data,[ask,dialog]=useConfirm()
  // Adding one: who it is, then the browser's part, which a press has to start.
  const [step,setStep]=useState<'confirm'|Row|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[naming,setNaming]=useState(0),[name,setName]=useState('')
  useEffect(()=>{onGuard({dirty:!!step||!!naming&&name!==data?.items.find(k=>k.id===naming)?.name,busy,locked:false,cancel:async()=>{setStep(null);setNaming(0)}})},[step,naming,name,data,busy,onGuard])
  const run=async(fn:()=>Promise<void>,adding=false)=>{setBusy(true);setError('');setMessage('');try{await fn()}catch(e){setError(problem(e,adding))}finally{setBusy(false)}}
  async function make(options:Row) {
    const made=await post('/auth/passkeys',{credential:await create(options)})
    setStep(null);await list.reload();setNaming(made.id);setName(made.name);setMessage('已新增，下次登入就能使用。可以取一個好認的名稱。')
  }
  const add=()=>run(async()=>{
    setNaming(0)
    let asked:Row
    try {asked=await post('/auth/passkeys/options')}
    catch (e) {if((e as Row).code==='confirm_required'){setStep('confirm');return}throw e}
    await make(asked.options)
  },true)
  async function remove(k:Passkey) {
    if (!await ask({title:`移除「${k.name}」？`,message:`以後不能再用它登入，用它登入的其他裝置會立刻登出${k.current?'；目前這台不受影響':''}。\n\n密碼和驗證器照舊可以使用。`,confirm:'移除',danger:true})) return
    await run(async()=>{
      const {signed_out:out}=await post('/auth/passkeys/'+k.id,undefined,'DELETE')
      const left=await api<PasskeyList>('/auth/passkeys');tellAccepted(left.accepted);await list.reload()
      setMessage(`已移除「${k.name}」。`+(out?`${out} 個用它登入的裝置已登出。`:''))
    })
  }
  const full=!!data&&data.items.length>=data.limit
  return <section className="account-section passkeys"><h3>通行密鑰</h3>
    <p>用指紋、臉部或螢幕鎖登入，不必輸入密碼和驗證碼。指紋和臉部資料只留在你的裝置，不會傳到暮盤。</p>
    {list.error&&!data&&<p className="notice error" role="alert">{list.error} <button type="button" onClick={()=>void list.reload()}>重新讀取</button></p>}
    {error&&<p className="notice error" role="alert">{error}</p>}{message&&<p className="notice" role="status">{message}</p>}
    {!data?!list.error&&<p className="small-note">正在讀取…</p>:<>
      {data.items.length?<ul className="passkey-list">{data.items.map(k=><li className="passkey-item" key={k.id}><PasskeyIcon size={24}/>
        {naming===k.id?<form onSubmit={e=>{e.preventDefault();void run(async()=>{await post('/auth/passkeys/'+k.id,{name},'PUT');await list.reload();setNaming(0)})}}>
          <label>名稱<input autoFocus maxLength={40} required value={name} onChange={e=>setName(e.target.value)} onFocus={e=>e.currentTarget.select()} placeholder="例如：我的手機"/></label>
          <div className="form-actions"><button className="primary" disabled={busy||!name.trim()}>儲存名稱</button><button type="button" disabled={busy} onClick={()=>setNaming(0)}>取消</button></div></form>
        :<><div className="passkey-text"><b>{k.name}</b><small>建立：{timeText(k.created_at)}<br/>上次使用：{k.last_used_at?timeText(k.last_used_at):'還沒用過'}</small>{k.current&&<span className="badge complete">目前登入使用</span>}<span className="badge none">{k.synced?'會同步到你的其他裝置':'只存在一台裝置'}</span></div>
          <div className="passkey-actions"><button type="button" disabled={busy} aria-label={`更改「${k.name}」的名稱`} onClick={()=>{setNaming(k.id);setName(k.name);setMessage('')}}>改名</button><button type="button" disabled={busy} aria-label={`移除「${k.name}」`} onClick={()=>void remove(k)}>移除</button></div></>}
      </li>)}</ul>:<p className="passkey-empty">還沒有設定通行密鑰。</p>}
      {!data.available?<p className="notice">{data.elsewhere?<>這個網址不能新增或使用通行密鑰，請到正式網址設定：<a href={data.elsewhere}>{data.elsewhere}</a></>:'這個網址不能使用通行密鑰，需要以 https 開啟網站。'}</p>
      :!here()?<p className="notice">這個瀏覽器不支援通行密鑰，請改用新版的 Chrome、Edge 或 Safari。</p>
      :step==='confirm'?<><h3>先確認是你本人</h3><ConfirmIdentity label="確認身分" busy={busy} onCancel={()=>setStep(null)} onProof={async p=>{setStep((await post('/auth/passkeys/options',p)).options)}}/></>
      :step?<><p>身分已確認。按「建立通行密鑰」，再依照裝置的指示完成。</p><div className="form-actions"><button type="button" className="primary" disabled={busy} onClick={()=>void run(()=>make(step),true)}>建立通行密鑰</button><button type="button" disabled={busy} onClick={()=>setStep(null)}>取消</button></div></>
      :<button type="button" className="primary" disabled={busy||full} onClick={()=>void add()}>{busy?'處理中…':'新增通行密鑰'}</button>}
      {full&&<p className="small-note">最多 {data.limit} 把，請先移除不用的。</p>}
    </>}
    <p className="small-note passkey-note">手機或電腦遺失時，先在這裡移除它的通行密鑰。密碼和驗證器仍然保留，通行密鑰不能用時可以改用它們登入。</p>{dialog}
  </section>
}

/** After signing in with the password: set one up now, later or never (user,
 *  2027-01-02: 提醒一次). Shown only where the device can have one. */
export function PasskeyReminder({onClose,notify}:{onClose:()=>void;notify:(m:string)=>void}) {
  const [show,setShow]=useState(false)
  useEffect(()=>{
    let active=true
    void (async()=>{
      try {
        if (!here()||!await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()) return onClose()
        const list=await api<PasskeyList>('/auth/passkeys')
        if (!active) return
        if (list.available&&!list.items.length&&!list.hint_off) setShow(true);else onClose()
      } catch {if(active)onClose()}
    })()
    return ()=>{active=false}
  },[])
  return show?<ReminderDialog onClose={onClose} notify={notify}/>:null
}

function ReminderDialog({onClose,notify}:{onClose:()=>void;notify:(m:string)=>void}) {
  const ref=useRef<HTMLDialogElement>(null),id=useId(),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const close=useCallback(()=>{if(!busy)onClose()},[busy,onClose])
  useEffect(()=>{const d=ref.current!;d.showModal();d.querySelector<HTMLButtonElement>('.primary')?.focus();return ()=>d.close()},[])
  async function setUp() {
    setBusy(true);setError('')
    try {
      const {options}=await post('/auth/passkeys/options')
      await post('/auth/passkeys',{credential:await create(options)})
      notify('通行密鑰已設定，下次登入可以直接使用。要管理請到「我的帳號」。');onClose()
    } catch (e) {setError((e as Row).code==='confirm_required'?'登入已經有一段時間，請到「我的帳號 → 通行密鑰」設定。':problem(e,true))} finally {setBusy(false)}
  }
  async function never() {setBusy(true);try{await post('/auth/passkeys/hint',{off:true},'PUT')}catch{/* Asked once more the next time. */}onClose()}
  return <dialog ref={ref} className="confirm-dialog passkey-dialog" aria-labelledby={id+'-title'} aria-describedby={id+'-message'} onCancel={e=>{e.preventDefault();close()}} onKeyDown={e=>e.stopPropagation()}>
    <div className="confirm-surface"><div className="passkey-dialog-icon"><PasskeyIcon size={34}/></div><h2 id={id+'-title'}>下次用指紋或臉部登入？</h2>
      <div id={id+'-message'} className="confirm-message">設定通行密鑰後，按一下指紋、臉部或螢幕鎖就能登入，不必再輸入密碼和驗證碼。{'\n\n'}指紋和臉部資料只留在你的裝置。原本的登入方式照舊可以使用。</div>
      {error&&<p className="notice error" role="alert">{error}</p>}
      <div className="confirm-actions"><button type="button" disabled={busy} onClick={()=>void never()}>不再提醒</button><button type="button" disabled={busy} onClick={close}>下次再說</button><button type="button" className="primary" disabled={busy} onClick={()=>void setUp()}>{busy?'請依照裝置的指示…':'現在設定'}</button></div>
    </div>
  </dialog>
}
