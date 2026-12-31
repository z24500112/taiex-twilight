// The earlier scans of Pine 選股器, to delete the ones no longer wanted (user,
// 2027-01-01): all of them, picked by their boxes, in a dialog of its own.
import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {fmt,labels,post,timeText} from '../api'
import {screenTimeframes} from '../pine-screener'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'

type Scan={id:number;date:string;created_at:string;name:string;timeframe:string;state:string;done:number;total:number}
const removable=(scan:Scan)=>!['queued','running','waiting'].includes(scan.state)

export function PineScanHistory({current,onClose,onDeleted}:{current:number;onClose:()=>void;onDeleted:(scans:number[])=>void}) {
  const dialog=useRef<HTMLDialogElement>(null)
  const list=useResource<{items:Scan[]}>('/pine-screening-runs?all=1')
  const [picked,setPicked]=useState<number[]>([]),[removing,setRemoving]=useState<{done:number;all:number}|null>(null),[note,setNote]=useState('')
  const [ask,confirmDialog]=useConfirm()
  useEffect(()=>{dialog.current?.showModal();return ()=>dialog.current?.close()},[])
  const items=list.data?.items??[], free=items.filter(removable)
  async function remove() {
    if (!await ask({title:`刪除 ${fmt(picked.length)} 筆掃描紀錄？`,danger:true,confirm:'刪除',message:<>當時掃描到的股票與指標數值會一起刪除，<b>無法復原</b>。你的 Pine 腳本、自選股與條件選股的紀錄不受影響。</>})) return
    setNote('');setRemoving({done:0,all:picked.length})
    const gone:number[]=[],failed:string[]=[]
    for (const scan of picked) {
      try {await post(`/pine-screening-runs/${scan}`,{},'DELETE');gone.push(scan)}
      catch(e) {failed.push(`#${scan}：${e instanceof Error?e.message:'刪除失敗'}`)}
      setRemoving({done:gone.length+failed.length,all:picked.length})
    }
    setPicked(picked.filter(scan=>!gone.includes(scan)))
    if (gone.length) {onDeleted(gone);await list.reload()}
    setRemoving(null)
    setNote(failed.length?`已刪除 ${fmt(gone.length)} 筆；${failed.length} 筆沒有刪除。${failed.join('；')}`:`已刪除 ${fmt(gone.length)} 筆掃描紀錄`)
  }
  // Under <body>: inside the page's panel it would take the panel's styles.
  return createPortal(<dialog ref={dialog} className="pine-screener-inputs pine-scans" aria-labelledby="pine-scans-title" onCancel={e=>{e.preventDefault();if(!removing)onClose()}}>
    <header><h2 id="pine-scans-title">掃描紀錄</h2><button type="button" disabled={!!removing} onClick={onClose}>關閉</button></header>
    <div className="pine-scans-tools"><button type="button" disabled={!!removing||!free.length||picked.length===free.length} onClick={()=>setPicked(free.map(s=>s.id))}>全選</button>
      <button type="button" disabled={!!removing||!picked.length} onClick={()=>setPicked([])}>全部不選</button>
      <span aria-live="polite">{removing?`刪除中 ${fmt(removing.done)}／${fmt(removing.all)}`:`已選 ${fmt(picked.length)} 筆`}</span></div>
    {(note||list.error)&&<p className={'notice'+(list.error?' error':'')} role="status">{list.error||note}</p>}
    <div className="pine-scans-list">
      {!list.data&&!list.error&&<p role="status">載入掃描紀錄…</p>}
      {list.data&&!items.length&&<p className="small-note">沒有掃描紀錄。</p>}
      {items.map(scan=><label key={scan.id}><input type="checkbox" checked={picked.includes(scan.id)} disabled={!!removing||!removable(scan)}
        onChange={e=>setPicked(e.target.checked?[...picked,scan.id]:picked.filter(id=>id!==scan.id))}/>
        <span><b>#{scan.id} {scan.name}</b>{scan.id===current&&<small className="pine-scans-current">目前查看</small>}
          <small>{screenTimeframes.find(([id])=>id===scan.timeframe)?.[1]??scan.timeframe} · 分析日期 {scan.date} · {fmt(scan.total)} 檔 · {timeText(scan.created_at)} 執行{!removable(scan)?'，還在掃描，結束後才能刪除':scan.state!=='completed'?`（${labels[scan.state]||scan.state}）`:''}</small></span></label>)}
    </div>
    <footer><span className="small-note">刪除後無法復原。</span><span className="spacer"/><button type="button" className="danger" disabled={!!removing||!picked.length} onClick={()=>void remove()}>刪除所選</button></footer>
    {confirmDialog}
  </dialog>,document.body)
}
