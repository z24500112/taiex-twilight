import { useEffect, useState, useCallback } from 'react'
import { api, post, setCSRF, timeText, type Row } from '../api'
import { useAuth } from './Membership'
import { ConfirmIdentity, type Proof } from './Passkeys'

export type SecurityGuard={dirty:boolean;busy:boolean;locked:boolean;cancel?:()=>Promise<void>}
export type OTPChallenge = {step:'otp_required'|'enrollment_required';csrf:string;expires_at:string;secret?:string;otpauth_uri?:string}
export const otpStatuses:Record<string,string>={unbound:'尚未綁定',enabled:'已綁定',reset_required:'待重新綁定'}
const otpRequest=(path:string,body:unknown,csrf:string)=>api(path,{method:'POST',headers:{'X-CSRF-Token':csrf},body:JSON.stringify(body)})
export function OTPCode({value,onChange}:{value:string;onChange:(v:string)=>void}){
 return <label>六位數驗證碼<input className="otp-input" aria-label="六位數驗證碼" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={value} onChange={e=>onChange(e.target.value.replace(/\s/g,''))} required placeholder="000000"/></label>
}
function BackupCodes({codes,onDone}:{codes:string[];onDone:()=>void}){
 const [message,setMessage]=useState(''),[saved,setSaved]=useState(false)
 async function copy(){try{await navigator.clipboard.writeText(codes.join('\n'));setMessage('已複製，請保存到安全的位置。')}catch{setMessage('無法複製，請使用下載或手動保存。')}}
 function download(){const url=URL.createObjectURL(new Blob(['暮盤一次性備援碼\n每組只能使用一次，請與密碼分開保存。\n\n'+codes.join('\n')],{type:'text/plain;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='暮盤-一次性備援碼.txt';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
 return <section className="otp-backup"><h2>請保存一次性備援碼</h2><p>這 10 組備援碼只顯示這一次。遺失驗證器時，可搭配密碼重新綁定；每組只能使用一次，舊備援碼已失效。</p><ul className="otp-code-list">{codes.map(c=><li key={c}><code>{c}</code></li>)}</ul><div className="form-actions"><button type="button" onClick={copy}>複製備援碼</button><button type="button" onClick={download}>下載備援碼</button></div>{message&&<p role="status">{message}</p>}<label className="checkbox"><input type="checkbox" checked={saved} onChange={e=>setSaved(e.target.checked)}/>我已將備援碼保存到安全的位置</label><button className="primary" type="button" disabled={!saved} onClick={onDone}>完成</button></section>
}
export function OTPFlow({initial,onComplete,onCancel,onGuard}:{initial:OTPChallenge;onComplete:(r:Row)=>void;onCancel:()=>void;onGuard?:(g:SecurityGuard)=>void}){
 const [challenge,setChallenge]=useState(initial),[code,setCode]=useState(''),[recovery,setRecovery]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[qr,setQR]=useState(''),[result,setResult]=useState<Row|null>(null),[remaining,setRemaining]=useState(0)
 useEffect(()=>{onGuard?.({dirty:true,busy,locked:!!result})},[busy,!!result,onGuard])
 const enroll=challenge.step==='enrollment_required'
 useEffect(()=>{let active=true;setQR('');if(challenge.otpauth_uri)import('qrcode').then(m=>m.toDataURL(challenge.otpauth_uri!,{width:240,margin:4,errorCorrectionLevel:'M'})).then(url=>{if(active)setQR(url)}).catch(()=>{if(active)setError('QR Code 無法顯示，請使用下方手動密鑰。')});return()=>{active=false}},[challenge.otpauth_uri])
 useEffect(()=>{const update=()=>setRemaining(Math.max(0,Math.ceil((Date.parse(challenge.expires_at)-Date.now())/1000)));update();const timer=setInterval(update,1000);return()=>clearInterval(timer)},[challenge.expires_at])
 async function submit(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');try{const path=enroll?'/auth/otp/enroll/confirm':recovery?'/auth/otp/recover':'/auth/otp/verify';const r=await otpRequest(path,{code:code.trim()},challenge.csrf);setCode('');if(r.step==='authenticated')setCSRF(r.csrf);if(r.step==='enrollment_required'){setChallenge(r);setRecovery(false)}else if(r.recovery_codes){setChallenge(c=>({...c,secret:undefined,otpauth_uri:undefined}));setResult(r)}else onComplete(r)}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 async function cancel(){setBusy(true);try{await otpRequest('/auth/otp/cancel',{},challenge.csrf)}catch{/* An expired challenge is already unusable. */}finally{setCode('');setQR('');onCancel()}}
 if(result)return <BackupCodes codes={result.recovery_codes} onDone={()=>onComplete(result)}/>
 return <form className="otp-flow" onSubmit={submit}><h2>{enroll?'綁定驗證器':recovery?'使用備援碼救援':'兩步驟登入驗證'}</h2><p>{enroll?'使用 Google Authenticator 或 Microsoft Authenticator 掃描 QR Code，再輸入 App 顯示的六位數驗證碼。':recovery?'輸入一組尚未使用的備援碼，接著重新綁定驗證器。':'請輸入驗證器 App 顯示的六位數動態驗證碼。'}</p>{enroll&&<><div className="otp-qr">{qr?<img src={qr} width={240} height={240} alt="驗證器綁定 QR Code"/>:<span>正在產生 QR Code…</span>}</div><details><summary>無法掃碼？手動設定</summary><p>帳戶名稱：暮盤；類型：依時間；六位數；每 30 秒更新。</p><label>手動設定密鑰<input className="otp-secret" readOnly value={challenge.secret||''} onFocus={e=>e.currentTarget.select()}/></label></details></>}{recovery&&!enroll?<label>一次性備援碼<input value={code} autoComplete="off" maxLength={64} required onChange={e=>setCode(e.target.value)} placeholder="輸入完整備援碼"/></label>:<OTPCode value={code} onChange={setCode}/>}<p className="small-note">{remaining>0?`此流程剩餘 ${Math.floor(remaining/60)} 分 ${remaining%60} 秒。`:'此流程已到期，請返回登入重新開始。'}<br/>驗證碼只能使用一次；剛使用過時，請等待 App 產生下一組。手機與電腦請開啟自動校時。</p>{error&&<p className="notice error" role="alert">{error}</p>}<button className="primary full" disabled={busy||remaining<=0}>{busy?'驗證中…':enroll?'確認綁定':recovery?'驗證備援碼':'驗證並登入'}</button>{!enroll&&<button className="text-button" type="button" disabled={busy} onClick={()=>{setRecovery(!recovery);setCode('');setError('')}}>{recovery?'返回動態驗證碼':'遺失驗證器？使用備援碼'}</button>}<button className="text-button" type="button" disabled={busy} onClick={cancel}>取消並返回</button></form>
}
export function OTPSecurity({onAuth,onGuard}:{onAuth:(r:Row)=>void;onGuard?:(g:SecurityGuard)=>void}){
 const auth=useAuth(),[action,setAction]=useState(''),[busy,setBusy]=useState(false),[challenge,setChallenge]=useState<OTPChallenge|null>(null),[codes,setCodes]=useState<string[]|null>(null)
 const [flowGuard,setFlowGuard]=useState<SecurityGuard>({dirty:false,busy:false,locked:false})
 const updateFlow=useCallback((g:SecurityGuard)=>setFlowGuard(g),[])
 useEffect(()=>{onGuard?.({dirty:!!(action||challenge),busy:busy||!!challenge&&flowGuard.busy,locked:!!codes||!!challenge&&flowGuard.locked,cancel:async()=>{if(challenge)await otpRequest('/auth/otp/cancel',{},challenge.csrf).catch(()=>{});clear()}})},[action,challenge,codes,busy,flowGuard,onGuard])
 function clear(){setFlowGuard({dirty:false,busy:false,locked:false});setAction('');setChallenge(null);setCodes(null)}
 async function prove(proof:Proof){setBusy(true);try{const r=await post('/auth/otp/'+(action==='replace'?'replace':'recovery-codes'),proof);if(r.step)setChallenge(r);else setCodes(r.recovery_codes)}finally{setBusy(false)}}
 return <section className="panel otp-security"><div className="panel-header"><div><h2>兩步驟驗證</h2><p>驗證器：{otpStatuses[auth?.otp_status]||'尚未綁定'}{auth?.otp_enabled_at&&` · ${timeText(auth.otp_enabled_at)}`}</p></div></div><div className="panel-body">{challenge?<OTPFlow initial={challenge} onGuard={updateFlow} onComplete={r=>{onAuth(r);clear()}} onCancel={clear}/>:codes?<BackupCodes codes={codes} onDone={clear}/>:action?<ConfirmIdentity label="確認身分並繼續" onProof={prove} onCancel={clear}><h3>{action==='replace'?'更換驗證器':'重新產生備援碼'}</h3><p>請先確認是你本人。{action==='replace'?'新驗證器確認成功後，舊驗證器、備援碼與其他登入將失效。':'完成後舊備援碼立即失效。'}</p></ConfirmIdentity>:<><p>用密碼登入時，都需要再輸入動態驗證碼；用通行密鑰登入則不必。無法使用驗證器時，請在登入畫面使用備援碼，或聯絡管理者。</p><div className="form-actions"><button onClick={()=>setAction('replace')}>更換驗證器</button><button onClick={()=>setAction('codes')}>重新產生備援碼</button></div></>}</div></section>
}
export function AdminOTPReset({userID,reason,onLink}:{userID:number;reason:string;onLink:(r:Row)=>void}){
 const [open,setOpen]=useState(false)
 async function reset(proof:Proof){if(!reason.trim())throw new Error('請先填寫上方異動／重設原因');const r=await post('/admin/users/'+userID+'/otp-reset-link',{reason,...proof});setOpen(false);onLink({...r,kind:'otp'})}
 return open?<div className="otp-admin-reset"><ConfirmIdentity label="確認重設並產生連結" onProof={reset} onCancel={()=>setOpen(false)}><h3>確認 OTP 重設</h3><p>請先確認會員身分，再確認是你本人操作。此操作將立即撤銷該會員的登入、驗證器、備援碼與通行密鑰；連結有效 30 分鐘，仍須會員原密碼才能重新綁定。</p></ConfirmIdentity></div>:<button type="button" onClick={()=>setOpen(true)}>重設會員 OTP 驗證器</button>
}
