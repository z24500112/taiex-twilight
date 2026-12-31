import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {fmt,labels,post,timeText,type Row} from '../api'
import {describe,type Condition} from '../conditions'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'

const pageSize=10
const storageKey='twstock:screening-history'
const unfinished=(run:Row)=>!run.completed_at&&['queued','running','waiting'].includes(run.state)

/**
 * The member's earlier condition screenings, newest first: the 選股範本 each
 * ran from, when, the day or range it judged, its conditions and what it
 * matched. A click on the number opens that result again; a click on the
 * conditions, cut to two lines, shows them whole. `refresh` changes when a
 * run on the page starts or finishes, so the list shows it at once. 刪除選股紀錄
 * (user, 2026-12-31) removes the ones picked for good; `onDeleted` tells which,
 * for the one shown above may be among them.
 */
export function ScreeningHistory({current,fields,refresh,onOpen,onDeleted}:{current:number;fields:Row[];refresh:string;onOpen:(run:number)=>void;onDeleted:(runs:number[])=>void}){
  const [page,setPage]=useState(1),[active,setActive]=useState(false)
  const [shown,setShown]=useState<{run:Row;text:string;trigger:HTMLButtonElement}|null>(null)
  const [open,setOpen]=useState(()=>{try{return localStorage.getItem(storageKey)!=='closed'}catch{return true}})
  const list=useResource(open?`/screening-runs?page=${page}&page_size=${pageSize}`:null,active?5000:0)
  const items:Row[]=list.data?.items||[],total=Number(list.data?.total||0),pages=Math.max(1,Math.ceil(total/pageSize))
  // While a listed run is still being judged its progress is read again.
  useEffect(()=>{setActive(items.some(unfinished))},[list.data])
  useEffect(()=>{void list.reload()},[refresh])
  // They go one at a time, over the pages: a year of the whole market takes a while.
  const [tidy,setTidy]=useState(false),[picked,setPicked]=useState<number[]>([]),[removing,setRemoving]=useState<{done:number;all:number}|null>(null),[note,setNote]=useState('')
  const [ask,confirmDialog]=useConfirm()
  const removable=(run:Row)=>!['queued','running','waiting'].includes(run.state)
  const pick=(test:(run:Row)=>boolean)=>setPicked([...new Set([...picked,...items.filter(run=>removable(run)&&test(run)).map(run=>run.id as number)])])
  async function remove(){
    if(!await ask({title:`刪除 ${fmt(picked.length)} 筆選股紀錄？`,danger:true,confirm:'刪除',message:<>當時選出的名單與每檔的判斷會一起刪除，<b>無法復原</b>。選股範本、自選股與回測不受影響；從這些結果做的二次篩選也會保留。</>}))return
    setNote('');setRemoving({done:0,all:picked.length})
    const failed:string[]=[],gone:number[]=[]
    for(const run of picked){
      try{await post(`/screening-runs/${run}`,{},'DELETE');gone.push(run)}
      catch(e){failed.push(`#${run}：${e instanceof Error?e.message:'刪除失敗'}`)}
      setRemoving({done:gone.length+failed.length,all:picked.length})
    }
    setPicked(picked.filter(run=>!gone.includes(run)));setRemoving(null)
    setNote(failed.length?`已刪除 ${fmt(gone.length)} 筆；${failed.length} 筆沒有刪除。${failed.join('；')}`:`已刪除 ${fmt(gone.length)} 筆選股紀錄`)
    if(gone.length)onDeleted(gone)
    // The last pages may be gone with their rows.
    const last=Math.max(1,Math.ceil((total-gone.length)/pageSize))
    if(page>last)setPage(last);else await list.reload()
  }
  const toggle=(next:boolean)=>{setOpen(next);try{localStorage.setItem(storageKey,next?'open':'closed')}catch{}}
  return <details className="screening-history panel" open={open} onToggle={e=>toggle(e.currentTarget.open)}>
    <summary><h2>選股紀錄</h2><span>{list.data?`共 ${fmt(total)} 次 · 點編號開啟當時的結果`:'之前跑過的條件選股'}</span></summary>
    <div className="screening-history-body">
      {list.error&&<p className="notice error" role="alert">{list.error}</p>}
      {!list.data&&!list.error&&<p role="status">載入選股紀錄…</p>}
      {list.data&&!items.length&&<p className="small-note">還沒有選股紀錄。按「開始選股」後，每一次的結果都會留在這裡。</p>}
      {items.length>0&&(tidy?<div className="screening-tidy" role="group" aria-label="刪除選股紀錄">
        <button type="button" disabled={!!removing} onClick={()=>pick(()=>true)}>選本頁全部</button>
        <button type="button" disabled={!!removing||!items.some(run=>removable(run)&&run.range_start)} onClick={()=>pick(run=>!!run.range_start)}>選本頁的區間選股</button>
        {picked.length>0&&<button type="button" disabled={!!removing} onClick={()=>setPicked([])}>全部不選</button>}
        <span aria-live="polite">{removing?`刪除中 ${fmt(removing.done)}／${fmt(removing.all)}，天數多的要等一下`:`已選 ${fmt(picked.length)} 筆`}</span>
        <button type="button" className="danger" disabled={!!removing||!picked.length} onClick={()=>void remove()}>刪除所選</button>
        <button type="button" disabled={!!removing} onClick={()=>{setTidy(false);setPicked([])}}>完成</button></div>
        :<div className="screening-tidy-start"><button type="button" onClick={()=>{setTidy(true);setNote('')}}>刪除選股紀錄</button><small>天數越多的區間選股，佔用的空間越大。</small></div>)}
      {note&&<p className="notice" role="status">{note}</p>}{confirmDialog}
      {items.length>0&&<div className="table-scroll"><table className="screening-history-table">
        <thead><tr>{tidy&&<th scope="col">刪除</th>}<th scope="col">編號</th><th scope="col">名稱</th><th scope="col">執行時間</th><th scope="col">分析日期</th><th scope="col">條件</th><th scope="col">結果</th></tr></thead>
        <tbody>{items.map(run=>{
          const text=describe(run.definition?.condition as Condition,fields as any)
          const done=run.state==='completed'&&!!run.completed_at
          return <tr key={run.id} aria-current={run.id===current?'true':undefined}>
            {tidy&&<td><input type="checkbox" aria-label={`刪除選股紀錄 #${run.id}`} checked={picked.includes(run.id)} disabled={!!removing||!removable(run)} title={removable(run)?undefined:'還在計算，等它結束後才能刪除'}
              onChange={e=>setPicked(e.target.checked?[...picked,run.id]:picked.filter(id=>id!==run.id))}/></td>}
            <td><button type="button" className="link-button" aria-label={`開啟選股結果 #${run.id}`} onClick={()=>onOpen(run.id)}>#{run.id}</button>
              {run.id===current&&<small>目前查看</small>}</td>
            <td className="screening-history-name"><span title={run.name||undefined}>{run.name||'—'}</span>{run.auto&&<small className="screening-history-auto">自動選股</small>}</td>
            <td>{timeText(run.created_at)}</td>
            <td>{run.range_start?<>{run.range_start} ～ {run.range_end}<small>{fmt(run.days)} 個交易日</small></>:run.date}</td>
            <td><button type="button" className="screening-history-condition-button" aria-haspopup="dialog"
              aria-label={`查看選股 #${run.id} 的完整條件`} onClick={e=>setShown({run,text,trigger:e.currentTarget})}>
              <span className="screening-history-condition">
                {run.parent_run_id&&<span className="refine-tag">二次篩選 #{run.parent_run_id}{run.parent_deleted&&'（已刪除）'}</span>}{text}</span></button></td>
            <td>{done?(run.range_start?<>共 {fmt(run.matched_symbols)} 檔<small>最後一日 {fmt(run.matched)} 檔</small></>:`符合 ${fmt(run.matched)} 檔`)
              :<>{labels[run.state]||run.state}<small>{fmt(run.done)}／{fmt(run.total)}</small></>}</td>
          </tr>
        })}</tbody>
      </table></div>}
      {pages>1&&<div className="pagination"><button disabled={page<=1} onClick={()=>setPage(page-1)}>上一頁</button>
        <span>{page}／{pages}</span>
        <button disabled={page>=pages} onClick={()=>setPage(page+1)}>下一頁</button></div>}
    </div>
    {/* Under <body>: inside the table the dialog would take its cells' styles. */}
    {shown&&createPortal(<ConditionDialog {...shown} onClose={()=>setShown(null)}/>,document.body)}
  </details>
}

/** One screening's conditions in full, with the run they belong to. */
function ConditionDialog({run,text,trigger,onClose}:{run:Row;text:string;trigger:HTMLButtonElement;onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const el=dialog.current!
    el.showModal()
    return ()=>{el.close();if(trigger.isConnected)trigger.focus({preventScroll:true})}
  },[trigger])
  const judged=run.range_start?`${run.range_start} ～ ${run.range_end}`:run.date
  return <dialog ref={dialog} className="screening-detail screening-condition-dialog" aria-labelledby="screening-condition-title"
    onCancel={e=>{e.preventDefault();onClose()}} onClick={e=>{if(e.target===e.currentTarget)onClose()}}>
    <header>
      <div><h2 id="screening-condition-title">#{run.id}{run.name?` ${run.name}`:''} · 選股條件</h2>
        <small>分析日期 {judged} · 執行於 {timeText(run.created_at)}</small></div>
      <button type="button" autoFocus onClick={onClose}>關閉</button>
    </header>
    <div className="screening-detail-body">
      {run.parent_run_id&&<p><span className="refine-tag">二次篩選 #{run.parent_run_id}{run.parent_deleted&&'（已刪除）'}</span></p>}
      <p className="screening-condition-full">{text}</p>
    </div>
  </dialog>
}
