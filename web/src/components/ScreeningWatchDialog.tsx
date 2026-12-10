import {useEffect,useRef,useState} from 'react'
import {post,type Row} from '../api'
import {useResource} from './DataHooks'
import {useIsAdministrator} from './AuthContext'
import {GroupChoices} from './WatchGroups'

export type ScreeningWatchSource={
  run:number
  kind:'rules'|'refine'|'pine'
  /** The trading day on screen. */
  date:string
  /** Stocks to add for that day: the day's matches, or the rows passing on a Pine Screener page. */
  count:number
  /** A date-range run: its first and last day, its trading days, the sum of every day's matches and the stocks matched on any day (each once). */
  range?:{start:string;end:string;days:number;matched:number;symbols?:number}
  /** Open on the whole range instead of the day on screen. */
  scope?:'day'|'range'
  /** Pine Screener: the passing symbols themselves. */
  symbols?:string[]
}

const label={rules:'選股',refine:'二次篩選',pine:'Pine 選股'}
const day=(date:string)=>date.slice(5).replace('-','/')
// Background downloads grow with an administrator's watchlist: past this many
// stocks the dialog says so before adding them.
const notableCount=200

/** Adds a screen's matched stocks to the member's watchlist groups, never removing any. */
export function ScreeningWatchDialog({source,onClose,onDone}:{source:ScreeningWatchSource;onClose:()=>void;onDone?:(message:string)=>void}){
  const groups=useResource('/watchlist-groups'),administrator=useIsAdministrator(),ref=useRef<HTMLDialogElement>(null)
  const [selected,setSelected]=useState<number[]>([]),[scope,setScope]=useState<'day'|'range'>(source.range&&source.scope==='range'?'range':'day')
  const [create,setCreate]=useState(false),[edited,setEdited]=useState(false),[name,setName]=useState('')
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState('')
  const suggested=`${label[source.kind]} #${source.run} ${scope==='range'&&source.range?day(source.range.start)+'–'+day(source.range.end):day(source.date)}`
  const groupName=edited?name:suggested
  // The whole range adds each stock once; without that count, the days' sum is its upper bound.
  const count=scope==='range'&&source.range?source.range.symbols??source.range.matched:source.count
  const items:Row[]=groups.data?.items||[]
  useEffect(()=>{const d=ref.current!,from=document.activeElement as HTMLElement;d.showModal();return()=>{d.close();from?.isConnected&&from.focus()}},[])
  const ready=!busy&&!result&&count>0&&(selected.length>0||(create&&!!groupName.trim()))
  async function submit(){
    setBusy(true);setError('')
    try{
      const body:Row={group_ids:selected}
      if(create)body.new_group=groupName.trim()
      if(source.symbols)body.symbols=source.symbols
      else if(scope==='range')body.scope='range'
      else body.date=source.date
      const r=await post(`/screening-runs/${source.run}/watchlist`,body)
      const names=(r.groups as Row[]).map(g=>`「${g.name}」`).join('、')
      const message=`已加入 ${r.added} 檔到${names}`+(r.existing?`；${r.existing} 檔原本已在群組`:'')
      setResult(message);onDone?.(message)
      // The groups' counts on screen now include what was added.
      void groups.reload()
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  return <dialog ref={ref} className="watch-import watch-group-dialog screening-watch" aria-label="加入自選群組" onCancel={e=>{e.preventDefault();if(!busy)onClose()}}>
    <header><h2>加入自選群組 · {scope==='range'&&source.range?(source.range.symbols==null?'整個區間':`整個區間共 ${count} 檔`):`共 ${count} 檔`}</h2><button disabled={busy} onClick={onClose}>關閉</button></header>
    <div className="watch-import-body">
      {source.range&&!source.symbols&&<fieldset className="screening-watch-scope" disabled={busy||!!result}>
        <legend>加入哪幾天的結果</legend>
        <label><input type="radio" name="screening-watch-scope" checked={scope==='day'} onChange={()=>setScope('day')}/>目前查看的 {source.date}（{source.count} 檔）</label>
        <label><input type="radio" name="screening-watch-scope" checked={scope==='range'} onChange={()=>setScope('range')}/>整個區間 {source.range.start} ～ {source.range.end}（{source.range.days} 個交易日{source.range.symbols==null?'':`，共 ${source.range.symbols} 檔`}；同一檔在多天符合只加入一次）</label>
      </fieldset>}
      {groups.error?<p role="alert" className="notice error">{groups.error}</p>:!groups.data?<p role="status">載入自選群組…</p>:
        <GroupChoices items={items} value={selected} onChange={setSelected} disabled={busy||!!result} legend="加入既有群組（可複選）"/>}
      <div className="screening-watch-new">
        <label className="checkbox"><input type="checkbox" checked={create} disabled={busy||!!result} onChange={e=>setCreate(e.target.checked)}/>同時新增群組</label>
        <input aria-label="新群組名稱" maxLength={50} value={groupName} disabled={busy||!!result||!create} onChange={e=>{setEdited(true);setName(e.target.value)}}/>
      </div>
      <p className="small-note">只加入，不移除群組原有股票；已在群組裡的不重複加入。</p>
      {administrator&&count>notableCount&&<p className="notice">{scope==='range'&&source.range?.symbols==null?`最多 ${count} 檔`:`${count} 檔`}加入自選後，背景工作會為這些股票補官方分鐘 K（首次最多補近 5 個交易日）與分點資料，之後約每檔每天多 1～2 次 FinMind 請求。</p>}
      {error&&<p role="alert" className="notice error">{error}</p>}
      {result&&<p role="status" className="notice">{result}</p>}
    </div>
    <footer>{result?<button className="primary" onClick={onClose}>完成</button>:
      <button className="primary" disabled={!ready} onClick={submit}>{busy?'加入中…':'加入自選群組'}</button>}</footer>
  </dialog>
}
