import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {fmt,labels,timeText,type Row} from '../api'
import {describe,type Condition} from '../conditions'
import {useResource} from './DataHooks'

const pageSize=10
const storageKey='twstock:screening-history'
const unfinished=(run:Row)=>!run.completed_at&&['queued','running','waiting'].includes(run.state)

/**
 * The member's earlier condition screenings, newest first: the 選股範本 each
 * ran from, when, the day or range it judged, its conditions and what it
 * matched. A click on the number opens that result again; a click on the
 * conditions, cut to two lines, shows them whole. `refresh` changes when a
 * run on the page starts or finishes, so the list shows it at once.
 */
export function ScreeningHistory({current,fields,refresh,onOpen}:{current:number;fields:Row[];refresh:string;onOpen:(run:number)=>void}){
  const [page,setPage]=useState(1),[active,setActive]=useState(false)
  const [shown,setShown]=useState<{run:Row;text:string;trigger:HTMLButtonElement}|null>(null)
  const [open,setOpen]=useState(()=>{try{return localStorage.getItem(storageKey)!=='closed'}catch{return true}})
  const list=useResource(open?`/screening-runs?page=${page}&page_size=${pageSize}`:null,active?5000:0)
  const items:Row[]=list.data?.items||[],total=Number(list.data?.total||0),pages=Math.max(1,Math.ceil(total/pageSize))
  // While a listed run is still being judged its progress is read again.
  useEffect(()=>{setActive(items.some(unfinished))},[list.data])
  useEffect(()=>{void list.reload()},[refresh])
  const toggle=(next:boolean)=>{setOpen(next);try{localStorage.setItem(storageKey,next?'open':'closed')}catch{}}
  return <details className="screening-history panel" open={open} onToggle={e=>toggle(e.currentTarget.open)}>
    <summary><h2>選股紀錄</h2><span>{list.data?`共 ${fmt(total)} 次 · 點編號開啟當時的結果`:'之前跑過的條件選股'}</span></summary>
    <div className="screening-history-body">
      {list.error&&<p className="notice error" role="alert">{list.error}</p>}
      {!list.data&&!list.error&&<p role="status">載入選股紀錄…</p>}
      {list.data&&!items.length&&<p className="small-note">還沒有選股紀錄。按「開始選股」後，每一次的結果都會留在這裡。</p>}
      {items.length>0&&<div className="table-scroll"><table className="screening-history-table">
        <thead><tr><th scope="col">編號</th><th scope="col">名稱</th><th scope="col">執行時間</th><th scope="col">分析日期</th><th scope="col">條件</th><th scope="col">結果</th></tr></thead>
        <tbody>{items.map(run=>{
          const text=describe(run.definition?.condition as Condition,fields as any)
          const done=run.state==='completed'&&!!run.completed_at
          return <tr key={run.id} aria-current={run.id===current?'true':undefined}>
            <td><button type="button" className="link-button" aria-label={`開啟選股結果 #${run.id}`} onClick={()=>onOpen(run.id)}>#{run.id}</button>
              {run.id===current&&<small>目前查看</small>}</td>
            <td className="screening-history-name"><span title={run.name||undefined}>{run.name||'—'}</span>{run.auto&&<small className="screening-history-auto">自動選股</small>}</td>
            <td>{timeText(run.created_at)}</td>
            <td>{run.range_start?<>{run.range_start} ～ {run.range_end}<small>{fmt(run.days)} 個交易日</small></>:run.date}</td>
            <td><button type="button" className="screening-history-condition-button" aria-haspopup="dialog"
              aria-label={`查看選股 #${run.id} 的完整條件`} onClick={e=>setShown({run,text,trigger:e.currentTarget})}>
              <span className="screening-history-condition">
                {run.parent_run_id&&<span className="refine-tag">二次篩選 #{run.parent_run_id}</span>}{text}</span></button></td>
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
      {run.parent_run_id&&<p><span className="refine-tag">二次篩選 #{run.parent_run_id}</span></p>}
      <p className="screening-condition-full">{text}</p>
    </div>
  </dialog>
}
