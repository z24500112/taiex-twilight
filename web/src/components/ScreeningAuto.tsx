import {useRef,useState,type ReactNode} from 'react'
import {api} from '../api'
import {kindLabels,kinds,missingKinds,type ChannelList,type NotifyDevice,type NotifyKind} from '../notifications'
import {autoLastText,autoPlan,type AutoSettings} from '../screening-auto'
import {useResource} from './DataHooks'
import './ScreeningAuto.css'

/** 自動選股通知 of the 選股範本 in the editor: on or off, where it is told, what
 *  it waits for and what became of the latest day. Each change is kept at
 *  once, apart from the template's own 保存. */
export function ScreeningAuto({template,revision,latest,dirty,onChanged,onMethods,onOpenRun}:{
  template:number;revision:string;latest:boolean;dirty:boolean;onChanged:()=>void;onMethods:()=>void;onOpenRun:(run:number)=>void
}) {
  const saved=useResource<AutoSettings>(template?`/screeners/${template}/auto`:null,30000,revision)
  const devices=useResource<{items:NotifyDevice[]}>(template?'/notify/subscriptions':null,60000), channelList=useResource<ChannelList>(template?'/notify/channels':null,60000)
  // The choice on its way to the server, until the answer is read.
  const [draft,setDraft]=useState<{template:number;enabled:boolean;channels:NotifyKind[]}|null>(null)
  const [state,setState]=useState<''|'saving'|'saved'>(''),[error,setError]=useState('')
  const turn=useRef(0)
  const shell=(children:ReactNode)=><section className="screening-auto" aria-label="自動選股通知">{children}</section>
  if (!template) return latest?shell(<p className="small-note">想在每天資料更新完就自動選股並收到通知？先按上方「保存範本」，就能在這裡開啟。</p>):null
  const data=saved.data
  if (!data) return shell(<p className={saved.error?'notice error':'small-note'} role="status">{saved.error||'載入自動選股通知…'}</p>)
  const now=draft?.template===template?draft:{enabled:data.enabled,channels:data.channels}
  const change=async(next:{enabled:boolean;channels:NotifyKind[]})=>{
    const mine=++turn.current
    setDraft({template,...next});setState('saving');setError('')
    let problem=''
    try {await api(`/screeners/${template}/auto`,{method:'PUT',body:JSON.stringify(next)})} catch(e) {problem=(e as Error).message}
    if (turn.current!==mine) return
    await saved.reload()
    if (turn.current!==mine) return
    setDraft(null);setError(problem);setState(problem?'':'saved')
    onChanged()
  }
  const plan=autoPlan(data.sources),last=data.last&&autoLastText(data.last)
  const full=!now.enabled&&data.others>=data.limit
  const blocked=data.problem||(full?`已有 ${data.others} 個範本自動選股，最多 ${data.limit} 個，請先關閉不用的。`:'')
  const missing=devices.data&&channelList.data?missingKinds(now.channels,devices.data.items.filter(d=>!d.disabled_at).length,channelList.data.items):[]
  // Another day's screening is the member's to start; what is on stays on.
  if (!latest) return shell(<p className="small-note">{now.enabled?'這個範本已開啟自動選股，每天會用「最新正式資料日」執行，不受這裡選的日期影響。':'自動選股通知只支援「最新正式資料日」。'}</p>)
  return shell(<>
    <label className="screening-auto-switch"><input type="checkbox" role="switch" checked={now.enabled} disabled={state==='saving'||!now.enabled&&!!blocked}
      onChange={e=>void change({enabled:e.target.checked,channels:now.channels})}/>
      <span><b>資料更新完就自動選股並通知</b><small>開始時通知一次，完成時再通知一次並附上 Excel。</small></span></label>
    {blocked&&<p className={'small-note'+(now.enabled?' screening-auto-warn':'')} role="status">{now.enabled?`目前無法執行：${blocked}。請修改條件，或關閉自動選股。`:blocked}</p>}
    {(now.enabled||!blocked)&&<p className="small-note">等這些資料到齊：{plan.list}。{plan.last&&<>通常<b>約 {plan.last}</b> 開始。</>}</p>}
    {now.enabled&&<>
      <div className="screening-auto-kinds" role="group" aria-label="自動選股通知送到哪裡"><span>通知送到</span>
        {kinds.map(k=><label key={k}><input type="checkbox" checked={now.channels.includes(k)} disabled={state==='saving'||now.channels.length===1&&now.channels[0]===k}
          onChange={e=>void change({enabled:true,channels:kinds.filter(x=>x===k?e.target.checked:now.channels.includes(x))})}/>{kindLabels[k]}</label>)}
      </div>
      {missing.length>0&&<p className="small-note screening-auto-warn" role="status">{missing.map(k=>kindLabels[k]).join('、')} 還沒有可用的{missing.length>1?'管道':missing[0]==='browser'?'瀏覽器':'聊天室'}，收不到通知。
        <button type="button" className="link-button" onClick={onMethods}>到「通知方式」加入</button></p>}
      {now.channels.every(k=>k==='browser')&&<p className="small-note">瀏覽器推播不能附檔案：點開通知後，可以在結果頁或通知紀錄下載 Excel。</p>}
      {dirty&&<p className="small-note screening-auto-warn" role="status">範本有還沒保存的修改：自動選股用的是已保存的內容。</p>}
      {last&&<p className={'small-note'+(last.warn?' screening-auto-warn':'')}>{last.text}{last.run>0&&<button type="button" className="link-button" onClick={()=>onOpenRun(last.run)}>看結果</button>}</p>}
    </>}
    {(error||state)&&<p className="small-note" role="status">{error?<b className="screening-auto-warn">沒有儲存：{error}</b>:state==='saving'?'儲存中…':now.enabled?'已開啟，設定已儲存。':'已關閉。'}</p>}
  </>)
}
