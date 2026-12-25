import {useState} from 'react'
import {api,post} from '../api'
import {botTokenError} from '../notifications'
import {useConfirm} from './ConfirmDialog'

/** The site's own Telegram bot, which members link their chats through (moved
 *  here from 通知設定, user, 2026-12-26). Its token goes to the server once. */
export function NotifyBot({site,notify,onChange}:{site:{available:boolean;username?:string;members:number};notify:(text:string)=>void;onChange:()=>Promise<void>}) {
  const [token,setToken]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const [ask,confirmDialog]=useConfirm()
  async function act(work:()=>Promise<void>) {
    setBusy(true);setError('')
    try {await work()} catch (e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  const save=() => {
    const problem=botTokenError(token)
    if (problem) {setError(problem);return}
    void (async()=>{
      // Another bot cannot write to chats that pressed 開始 at this one.
      if (site.available&&site.members&&!await ask({title:`更換 @${site.username}？`,message:`有 ${site.members} 位會員透過它綁定。換成另一個機器人後，他們要重新按「連結 Telegram」才收得到通知；只是更新同一個機器人的權杖則不受影響。`,confirm:'更換',danger:true})) return
      await act(async()=>{
        const bot=await post('/notify/telegram-bot',{token:token.trim()},'PUT')
        setToken('');await onChange();notify(`網站機器人已設定為 @${bot.username}`)
      })
    })()
  }
  const remove=async () => {
    if (!await ask({title:'移除網站的 Telegram 機器人？',message:(site.members?`有 ${site.members} 位會員透過它綁定，移除後他們會收不到 Telegram 通知，`:'移除後會員不能再用「連結 Telegram」，')+'直到重新設定機器人。',confirm:'移除',danger:true})) return
    void act(async()=>{await api('/notify/telegram-bot',{method:'DELETE'});await onChange();notify('已移除網站的 Telegram 機器人')})
  }
  return <section className="panel notify-devices notify-bot" aria-label="網站機器人">
    {confirmDialog}
    <div className={'notify-hero '+(site.available?'ok':'')}>
      <span className="notify-method-icon" aria-hidden><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="8" width="16" height="11" rx="2"/><path d="M12 8V4M9 13h.01M15 13h.01"/></svg></span>
      <div><b role="status">{site.available?`目前使用 @${site.username}`:'還沒有設定網站的機器人'}</b>
        <p>{site.available?`${site.members} 位會員透過它綁定 Telegram。會員在「通知設定 › 通知方式 › Telegram」按「連結 Telegram」就能綁定。`:'設定後，會員按一下「連結 Telegram」就能綁定，不必自己申請機器人。'}</p></div>
      {site.available&&<div className="screener-actions"><button className="notify-danger" disabled={busy} onClick={()=>void remove()}>移除機器人</button></div>}
    </div>
    <h3>{site.available?'更換機器人':'設定機器人'}</h3>
    <div className="notify-add-grid">
      <ol className="notify-tips notify-steps">
        <li>在 Telegram 搜尋 @BotFather，傳「/newbot」並依指示命名。</li>
        <li>把它給的權杖貼到「機器人權杖」，按「{site.available?'更換機器人':'設定機器人'}」。</li>
        <li>這個機器人請只給本站使用：不要設定 Webhook，也不要讓其他程式讀取它的訊息。</li>
      </ol>
      <form className="notify-channel-form" onSubmit={e=>{e.preventDefault();save()}}>
        <label className="notify-field">機器人權杖<input type="password" autoComplete="off" spellCheck={false} value={token} placeholder="123456789:AA…" onChange={e=>setToken(e.target.value)}/></label>
        <p className="small-note">權杖加密保存在伺服器，不會再顯示。</p>
        {error&&<div className="save-problem" role="alert"><span aria-hidden>!</span><p><b>沒有完成</b>{error}</p></div>}
        <div className="screener-actions"><button className="primary" disabled={busy||!token.trim()}>{site.available?'更換機器人':'設定機器人'}</button></div>
      </form>
    </div>
  </section>
}
