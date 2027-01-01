import type {StrategyChartLink} from './StrategyChartDate'
import { AdminOnly } from './AdminOnly'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, post, type Row } from '../api'
import { useResource } from './DataHooks'
import { ExplanationTree } from './Strategies'
import { usePhoneView } from '../phone'
export type PanelLayout={order:string[];height:number;volume:boolean;institutional:boolean;brokerBranchCounts:boolean}
const defaults:PanelLayout={order:['holders','margin_ratio','bandwidth','kd','macd'],height:150,volume:true,institutional:true,brokerBranchCounts:true}
const Layout=createContext(defaults)
export const usePanelLayout=()=>useContext(Layout)
const LayoutControls=createContext<ReactNode>(null)
/** 副圖版面設定's controls, for the phone's 圖表設定. */
export const usePanelLayoutControls=()=>useContext(LayoutControls)
export function PanelLayoutProvider({children,daily=true}:{children:ReactNode;daily?:boolean}){
 const [value,setValue]=useState(defaults),[ready,setReady]=useState(false),[error,setError]=useState('');const chain=useRef(Promise.resolve())
 useEffect(()=>{let active=true;api('/preferences/workbench').then(r=>{if(active){const p=r.value?.panels;if(p)setValue({...defaults,...p,order:[...p.order.filter((k:string)=>k!=='volume_ratio'),...defaults.order.filter(k=>!p.order.includes(k))]});setReady(true)}}).catch(e=>setError(e.message));return()=>{active=false}},[])
 function save(next:PanelLayout){setValue(next);chain.current=chain.current.catch(()=>{}).then(()=>post('/preferences/workbench',{value:{panels:next}},'PUT')).catch(e=>setError(e.message))}
 const phone=usePhoneView()
 const controls=<><label>副圖高度<input type="range" min="100" max="320" step="10" disabled={!ready} value={value.height} onChange={e=>save({...value,height:Number(e.target.value)})}/>{value.height}px</label><label><input type="checkbox" checked={value.volume} disabled={!ready} onChange={e=>save({...value,volume:e.target.checked})}/>成交量</label><label><input type="checkbox" checked={value.institutional} disabled={!ready} onChange={e=>save({...value,institutional:e.target.checked})}/>法人／主力</label>{daily&&<label><input type="checkbox" checked={value.brokerBranchCounts} disabled={!ready} onChange={e=>save({...value,brokerBranchCounts:e.target.checked})}/>買賣家數差</label>}{value.order.map((key,i)=><label key={key}>{({volume_ratio:'平均成交量％比',holders:'大戶持股比例',margin_ratio:'資券占股本比例',bandwidth:'布林帶寬（國際）',kd:'KD',macd:'MACD'} as Row)[key]}<button disabled={i===0||!ready} onClick={()=>{const order=[...value.order];[order[i-1],order[i]]=[order[i],order[i-1]];save({...value,order})}}>上移</button></label>)}{error&&<p className="notice error">{error}</p>}</>
 return <Layout.Provider value={value}>{phone?<LayoutControls.Provider value={controls}>{children}</LayoutControls.Provider>:<><details className="panel-layout-controls"><summary>副圖版面設定</summary>{controls}</details>{children}</>}</Layout.Provider>
}
export function StockList({symbol,onSelect}:{symbol:string;onSelect:(symbol:string)=>void}){
 const [q,setQ]=useState(''),[watch,setWatch]=useState(false),[page,setPage]=useState(1);const data=useResource(`/instruments?${new URLSearchParams({q,page:String(page),page_size:'50',watch:watch?'true':''})}`)
 return <><h3>研究清單</h3><input aria-label="研究清單搜尋" placeholder="代號或名稱" value={q} onChange={e=>{setQ(e.target.value);setPage(1)}}/><label className="checkbox"><input type="checkbox" checked={watch} onChange={e=>{setWatch(e.target.checked);setPage(1)}}/>自選股</label>{data.data?.items?.map((r:Row)=><button key={r.symbol} className={symbol===r.symbol?'selected':''} onClick={()=>onSelect(r.symbol)}><span>{r.symbol}</span><span>{r.name}</span></button>)}{data.error&&<p>{data.error}</p>}<div className="pagination"><button disabled={page<=1} onClick={()=>setPage(page-1)}>←</button><span>{page}</span><button disabled={(data.data?.items?.length||0)<50} onClick={()=>setPage(page+1)}>→</button></div></>
}
export function StrategyInspector({symbol,date,cutoff,link,mode}:{
  symbol:string; date:string; cutoff:string; link:StrategyChartLink; mode:string
}){
  const list=useResource('/strategies')
  const [id,setId]=useState('')
  const [retry,setRetry]=useState(0)
  const [feedback,setFeedback]=useState<{day:string;message:string}|null>(null)
  const pendingPick=useRef<AbortController|null>(null)
  const strategy=list.data?.items?.find((s:Row)=>String(s.id)===id)
  const body=strategy && date ? JSON.stringify({definition:strategy.draft,symbol,date}) : ''
  const requestKey=JSON.stringify([id,body,retry])
  const [reply,setReply]=useState<{key:string;result?:Row;error?:string}|null>(null)
  useEffect(()=>{
    setFeedback(null)
    return ()=>pendingPick.current?.abort()
  },[symbol,mode,cutoff])
  useEffect(()=>{
    if(!body) return
    const controller=new AbortController()
    api<Row>('/strategies/preview',{method:'POST',body,signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setReply({key:requestKey,result})})
      .catch(error=>{if(!controller.signal.aborted)setReply({key:requestKey,error:error.message})})
    return ()=>controller.abort()
  },[body,requestKey])
  async function pick(day:string){
    pendingPick.current?.abort()
    const controller=new AbortController()
    pendingPick.current=controller
    if(!day || day>cutoff){setFeedback({day:date,message:'請選擇截止日以前的有效日期。'});return}
    try{
      const selection=await link.picker.current?.(day,controller.signal)
      if(!controller.signal.aborted)setFeedback({day:selection?.date??date,message:selection?.message??'尚無可用的 K 棒。'})
    }catch(error){if(!controller.signal.aborted)setFeedback({day:date,message:(error as Error).message})}
  }
  const response=reply?.key===requestKey ? reply : null
  return <section><h3>自訂策略判定</h3>
    <label className="strategy-date">判定日期<input type="date" max={cutoff} value={date} onChange={e=>pick(e.target.value)}/></label>
    {feedback?.day===date&&feedback.message&&<p role="status">{feedback.message}</p>}
    <select aria-label="研究策略" value={id} onChange={e=>setId(e.target.value)}><option value="">選擇策略草稿</option>{list.data?.items?.map((s:Row)=><option key={s.id} value={s.id}>{s.name}</option>)}</select>
    {list.error&&<p role="alert">{list.error}</p>}
    {strategy&&!date&&<p>等待可判定的 K 線日期</p>}
    {body&&!response&&<p role="status">計算中…</p>}
    {response?.error&&<p role="alert">{response.error} <button onClick={()=>setRetry(n=>n+1)}>重試</button></p>}
    {response?.result&&<><p>判定時間 {String(response.result.date).replace('T',' ')}</p>{(response.result.sets?.length>1?response.result.sets:[{entry:response.result.entry,exit:response.result.exit}]).map((s:Row,i:number,all:Row[])=><div key={i} className="strategy-check-set">{all.length>1&&<h4>{s.name}</h4>}<h4>入場</h4><ExplanationTree value={s.entry}/><h4>出場</h4><ExplanationTree value={s.exit}/></div>)}</>}
  </section>
}
const releaseState:Record<string,string>={scheduled:'等待派工或前置工作',queued:'佇列中',running:'執行中',waiting:'等待重試',paused:'已暫停',needs_input:'需要設定'}
function releaseTime(value:string){return new Date(value).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false})}
function PostcloseSummary({status,now}:{status:Row;now:string}){
 if(!status.active)return <p className="small-note">一般背景任務可執行{status.next_start&&<> · 下次盤後優先時段 {releaseTime(status.next_start)}</>}</p>
 const pending:Row[]=status.pending||[]
 const dates=[...new Set(pending.map(r=>r.day))]
 return <details className="schedule-strip" open><summary>盤後更新優先 · {dates.join('、')} · 空檔接續背景工作</summary>
 {pending.map(r=><span key={[r.day,r.source,r.dataset].join('/')}><b>{r.name}</b> · {r.day}<br/>
 {Date.parse(r.due_at)>Date.parse(now)?'等待發布 '+releaseTime(r.due_at):releaseState[r.state]||r.state}
 {r.next_retry&&<> · 下次重試 {releaseTime(r.next_retry)}</>}</span>)}</details>
}
export function TaskSummary({onState,showSchedules=true}:{onState:(v:string)=>void;showSchedules?:boolean}){const data=useResource('/jobs/schedules',15000);const count=(state:string)=>(data.data?.counts||[]).filter((r:Row)=>state==='errors'?['needs_input','completed_with_errors'].includes(r.state):r.state===state).reduce((n:number,r:Row)=>n+r.count,0);return <><div className="task-summary">{[['running','執行中'],['waiting','等待重試'],['paused','已暫停'],['queued','佇列中'],['errors','待處理異常'],...(showSchedules?[['data_pending','資料待核對']]:[])].map(([k,v])=><button key={k} onClick={()=>onState(k)}>{v}<strong>{count(k)}</strong></button>)}</div>{showSchedules&&data.data?.postclose_priority&&<AdminOnly><PostcloseSummary status={data.data.postclose_priority} now={data.data.server_time}/></AdminOnly>}{showSchedules&&<AdminOnly><p className="small-note">資料待核對包含等待發布或來源修訂的工作，已計入等待重試；相同缺口持續沿用原工作。<button className="link-button" onClick={()=>onState('resolved')}>查看已處理異常（{count('resolved')}）</button></p></AdminOnly>}{showSchedules&&<AdminOnly><details className="schedule-strip"><summary>排程時間與最近執行</summary>{data.data?.items?.map((r:Row)=><span key={r.name}><b>{r.name}</b> · {r.time}{r.on_demand?'（按需）':''}<br/>下次 {new Date(r.next_run).toLocaleString('zh-TW')} · 最近 {r.last_run?new Date(r.last_run).toLocaleString('zh-TW'):'—'}<br/>{r.note}{r.run&&<><br/>預定 {new Date(r.run.due_at).toLocaleString('zh-TW')} · {({scheduled:'未到發布時間',queued:'佇列中',running:'執行中',waiting:'等待重試',paused:'已暫停',needs_input:'需處理',completed:'已處理',completed_with_errors:'已處理／有缺漏'} as Row)[r.run.state]||'待查核'} · 工作 #{r.run.job_id||'—'}<br/>已處理 {r.run.done||0}／{r.run.total||0} · 並行 {r.run.parallelism||'—'}{r.run.next_retry&&<> · 下次重試 {new Date(r.run.next_retry).toLocaleString('zh-TW')}</>}{r.run.finished_at&&<> · 完成 {new Date(r.run.finished_at).toLocaleString('zh-TW')}</>}</>}</span>)}</details></AdminOnly>}</>}
