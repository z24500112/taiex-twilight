import {recoveryDone,recoveryTitle,type IntradayRecovery} from '../recovery'
import {useIsAdministrator} from './AuthContext'
const clock=(v:string)=>new Date(v).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
export function RecoveryNotice({items=[]}:{items?:IntradayRecovery[]}){
 const administrator=useIsAdministrator()
 if(!administrator||!items.length)return null
 const pending=items.filter(r=>!recoveryDone(r)),minutes=pending.reduce((sum,r)=>sum+Number(r.missing_minutes),0)
 return <aside className="notice recovery-notice" aria-label="分時資料補齊狀態"><strong role="status">{recoveryTitle(items)}</strong>{pending.length>0&&<p>待核對 {minutes} 分鐘。即時行情恢復後會持續收集；缺段另以正式資料補抓，完成後自動更新圖表。</p>}<details><summary>查看 {items.length} 段資料狀態</summary>{items.map(r=><p key={r.id}><time>{clock(r.start)} ～ {clock(new Date(new Date(r.end).getTime()-60000).toISOString())}</time>{r.contract?' · 合約 '+r.contract:''} · {r.session==='night'?'夜盤':'日盤'}<br/>{r.reason}{!recoveryDone(r)&&r.next_retry&&r.state!=='paused'&&<> · 預計檢查 {clock(r.next_retry)}</>}</p>)}</details></aside>
}
