import { useEffect, useState } from 'react'
import { post } from '../api'

export function ForgotPassword({onBack}:{onBack:()=>void}) {
 const [identifier,setIdentifier]=useState(''),[message,setMessage]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false)
 const [until,setUntil]=useState(0),[now,setNow]=useState(Date.now())
 useEffect(()=>{if(!until)return;const id=setInterval(()=>setNow(Date.now()),250);return()=>clearInterval(id)},[until])
 const remaining=Math.max(0,Math.ceil((until-now)/1000))
 async function submit(e:React.FormEvent){
  e.preventDefault();if(busy||remaining)return;setBusy(true);setError('')
  try {const r=await post('/auth/forgot-password',{identifier:identifier.trim()});setMessage(r.message);const at=Date.now();setNow(at);setUntil(at+60000)}
  catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 return <form className="auth-form forgot-password" onSubmit={submit}>
  <h2>忘記密碼</h2><p>輸入帳號或 Email，我們會將一次性密碼重設連結寄到帳號已驗證的信箱。</p>
  {error&&<p className="notice error" role="alert">{error}</p>}
  {message&&<p className="notice" role="status">{message}</p>}
  <label>帳號或 Email<input autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={identifier} onChange={e=>setIdentifier(e.target.value)} maxLength={254} required disabled={busy}/></label>
  <button className="primary full" disabled={busy||remaining>0}>{busy?'送出中…':remaining?`${remaining} 秒後可重新寄送`:message?'重新寄送重設信':'寄送重設連結'}</button>
  <p className="small-note">連結有效 30 分鐘，只能使用一次。重設密碼後，仍須使用原本的驗證器登入。</p>
  <p className="small-note">未驗證信箱、無法收信或帳號已停權，請聯絡管理者協助。</p>
  <button type="button" className="text-button" onClick={onBack} disabled={busy}>返回登入</button>
 </form>
}
