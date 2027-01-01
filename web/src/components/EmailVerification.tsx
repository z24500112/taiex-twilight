import { useEffect, useState } from 'react'
import { api, post, timeText, type Row } from '../api'

export function EmailVerification({initial,onDone}:{initial:Row;onDone:(message:string)=>void}) {
 const [flow,setFlow]=useState(initial),[code,setCode]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[now,setNow]=useState(Date.now())
 useEffect(()=>{const timer=window.setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer)},[])
 const remaining=Math.max(0,Math.ceil((Date.parse(flow.resend_at)-now)/1000))
 const expired=Date.parse(flow.expires_at)<=now
 async function send(action:'verify'|'resend'|'cancel') {
  setBusy(true);setError('')
  try {
   const r=await api('/auth/email/'+action,{method:'POST',headers:{'X-CSRF-Token':flow.csrf},body:JSON.stringify(action==='verify'?{code}:{})})
   if(action==='resend'){setFlow(r);setCode('');setNow(Date.now())}else onDone(action==='verify'?r.message:'')
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 return <form onSubmit={e=>{e.preventDefault();void send('verify')}} className="email-verification">
  <span className="eyebrow">會員註冊 · 信箱驗證</span><h2>驗證你的 Email</h2>
  <p className="small-note">{flow.email_hint}</p><p className="notice" role="status">{flow.message}</p>
  {error&&<p className="notice error" role="alert">{error}</p>}
  {expired?<p className="notice">驗證流程已到期，請返回登入後重新寄送。</p>:<><label>六位數 Email 驗證碼<input autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,'').slice(0,6))} required/></label><p className="small-note">有效至 {timeText(flow.expires_at)}。請使用最新一封信的驗證碼。</p><button className="primary full" disabled={busy||code.length!==6}>確認信箱</button><button type="button" className="full" disabled={busy||remaining>0} onClick={()=>send('resend')}>{remaining>0?`${remaining} 秒後可重新寄送`:'重新寄送驗證信'}</button></>}
  <button type="button" className="text-button" disabled={busy} onClick={()=>expired?onDone('請使用帳號或 Email 與密碼登入，重新取得驗證信。'):void send('cancel')}>返回登入</button>
  <p className="small-note">信箱驗證完成後，須經管理者核准，再設定驗證器。Email 驗證碼不會取代登入用的 OTP。</p>
 </form>
}

export function MailSettings(){
 const [deliveries,setDeliveries]=useState<Row[]>([])
 useEffect(()=>{const id=setInterval(()=>api('/admin/mail-settings').then(r=>setDeliveries(r.deliveries||[])).catch(()=>{}),15000);return()=>clearInterval(id)},[])
 const [template,setTemplate]=useState('registration'),[preview,setPreview]=useState<Row|null>(null),[size,setSize]=useState('desktop')
 useEffect(()=>{let active=true;setPreview(null);api('/admin/mail-settings/preview?template='+template).then(r=>{if(active)setPreview(r)}).catch(e=>{if(active)setError(e.message)});return()=>{active=false}},[template])
 const [config,setConfig]=useState<Row|null>(null),[enabled,setEnabled]=useState(false),[fromEmail,setFromEmail]=useState(''),[fromName,setFromName]=useState('暮盤'),[token,setToken]=useState(''),[remove,setRemove]=useState(false),[to,setTo]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('')
 function apply(r:Row){setDeliveries(r.deliveries||[]);setConfig(r.settings);setEnabled(r.settings.enabled);setFromEmail(r.settings.from_email);setFromName(r.settings.from_name)}
 useEffect(()=>{api('/admin/mail-settings').then(apply).catch(e=>setError(e.message))},[])
 async function save(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');setMessage('');try{const r=await post('/admin/mail-settings',{enabled,from_email:fromEmail,from_name:fromName,token,remove_token:remove},'PUT');apply(r);setToken('');setRemove(false);setMessage('寄信設定已保存。可發送測試信，確認信箱實際收到。')}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 async function test(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');setMessage('');try{const r=await post('/admin/mail-settings/test',{to,template});setMessage(r.message)}catch(e){setError((e as Error).message)}finally{setBusy(false);api('/admin/mail-settings').then(r=>setConfig(r.settings)).catch(()=>{})}}
 return <section className="panel mail-settings"><div className="panel-header"><div><h2>寄信服務與品牌模板</h2><p>Cloudflare Email Sending · SMTP 寄信設定</p></div></div><div className="panel-body">
  <p className="small-note">新會員須先驗證 Email，再由管理者核准；尚未設定時，申請會保留並顯示等待寄信服務啟用。</p>
  {error&&<p className="notice error" role="alert">{error}</p>}{message&&<p className="notice" role="status">{message}</p>}
  <form onSubmit={save}><div className="mail-settings-fields"><label>寄件 Email<input type="email" autoComplete="off" maxLength={254} value={fromEmail} onChange={e=>setFromEmail(e.target.value)} required={enabled}/></label><label>寄件名稱<input maxLength={80} value={fromName} onChange={e=>setFromName(e.target.value)} required/></label></div>
   <label>Cloudflare 寄信 API Token<input type="password" autoComplete="new-password" maxLength={4096} value={token} onChange={e=>setToken(e.target.value)} placeholder={config?.configured?'已保存 ••••••••，留空維持原金鑰':'尚未設定'}/></label>
   <p className="small-note">SMTP：smtp.mx.cloudflare.net · 465 · 直接 TLS · 帳號 api_token。密碼為具 Email Sending: Edit 權限的 API Token，後端加密保存。寄件網域須先在 Cloudflare 啟用 Email Sending。</p>
   <label className="checkbox"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>啟用信箱驗證郵件</label>{config?.configured&&<label className="checkbox"><input type="checkbox" checked={remove} onChange={e=>setRemove(e.target.checked)}/>移除已保存的寄信金鑰並停用服務</label>}
   <button className="primary" disabled={busy||!config}>儲存寄信設定</button>
  </form>
  <form className="mail-test" onSubmit={test}><h3>品牌郵件預覽</h3><p className="small-note">與正式驗證信共用模板。測試內容僅供預覽，不會建立有效驗證碼、重設連結或變更帳號。</p><div className="mail-preview-toolbar"><label>郵件模板<select value={template} disabled={busy} onChange={e=>setTemplate(e.target.value)}><option value="registration">註冊信箱驗證</option><option value="email_change">變更信箱驗證</option><option value="password_reset">密碼重設連結</option></select></label><div className="mail-preview-size"><button type="button" aria-pressed={size==='desktop'} onClick={()=>setSize('desktop')}>桌面</button><button type="button" aria-pressed={size==='mobile'} onClick={()=>setSize('mobile')}>手機</button></div></div>{preview?<><p className="mail-preview-subject">主旨：{preview.subject}</p><div className={'mail-preview-stage '+size}><iframe sandbox="" title="品牌郵件模板預覽" srcDoc={preview.html}/></div><details><summary>純文字替代內容</summary><p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{preview.text}</p></details></>:<p>正在載入模板…</p>}<label>測試收件 Email<input type="email" value={to} onChange={e=>setTo(e.target.value)} maxLength={254} required/></label><button disabled={busy||!config?.enabled||!config?.configured}>寄送此模板測試信</button><p className="small-note">{config?.last_test_at?`${timeText(config.last_test_at)} · ${config.last_test_ok?'寄信服務已接受，仍須確認收件匣':'寄送失敗，請檢查設定'}`:'尚未完成實際寄信驗證。'}</p></form>
  <a href="https://developers.cloudflare.com/email-service/api/send-emails/smtp/" target="_blank" rel="noreferrer">Cloudflare SMTP 官方設定說明 ↗</a>
 <details className="mail-deliveries"><summary>最近帳號郵件寄送狀態</summary><p className="small-note">顯示最近 20 筆，每 15 秒更新；服務接受不等於已送達收件匣。</p><div className="table-scroll"><table><thead><tr><th>會員</th><th>用途</th><th>狀態</th><th>嘗試次數</th><th>時間／診斷</th></tr></thead><tbody>{deliveries.map(r=><tr key={r.id}><td>{r.display_name}</td><td>{r.kind==='password_reset'?'密碼重設連結':r.kind==='ai_notice'?'AI 連線或通行密鑰通知':'密碼變更通知'}</td><td>{({pending:r.attempts?'等待重試':'等待寄送',sending:'寄送中',sent:'寄信服務已接受',failed:'寄送失敗',cancelled:'已取消'} as Record<string,string>)[r.state]||'狀態待確認'}</td><td>{r.attempts}／3</td><td>{timeText(r.created_at)}{r.state==='pending'&&r.attempts>0&&<div>下次重試 {timeText(r.next_attempt)}</div>}{r.error_code&&<div>{({mail_not_configured:'寄信服務未啟用或設定無法讀取',invalid_origin:'正式 HTTPS 網址未設定',send_failed:'寄送失敗，請檢查服務設定及網路',template_failed:'郵件模板無法產生',account_changed:'帳號狀態或認證已變更',interrupted:'多次中斷，請重新申請'} as Record<string,string>)[r.error_code]||'寄送異常'}</div>}</td></tr>)}</tbody></table>{!deliveries.length&&<p>目前沒有帳號郵件寄送紀錄。</p>}</div></details>
 </div></section>
}
