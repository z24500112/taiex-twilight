import { useIsAdministrator } from './AuthContext'
import {usePhone} from '../phone'
import {ItemShelf,PhoneAbout,PhoneBehind} from './PhoneList'
import { CapitalFilter,CapitalValue } from './Capital'
import { AdminOnly } from './AdminOnly'
import {formatConditionValue,fieldEvidenceText} from '../conditions'
import {publicText} from '../display'
import React,{useEffect,useMemo,useRef,useState} from 'react'
// The Pine Screener calculates on the server, so every build offers it.
const PineScreener=React.lazy(()=>import('./PineScreener'))
import {api,post,fmt,pct,today,labels,type Row} from '../api'
import {useResource} from './DataHooks'
import {useManageData} from './Membership'
import {useReadiness} from './DataReadiness'
import {ConditionEditor,OperandEditor} from './ConditionEditor'
import { ScriptLines } from './Strategies'
import { ScreeningDetailDialog, type ScreeningSelection } from './ScreeningDetailDialog'
import { ScreeningRefineDialog, splitRefinement, type RefineSource } from './ScreeningRefineDialog'
import { ScreeningWatchDialog, type ScreeningWatchSource } from './ScreeningWatchDialog'
import { ScreeningHistory } from './ScreeningHistory'
import {ScreeningAuto} from './ScreeningAuto'
import {sameDefinition} from '../screening-auto'
import type {NotifyTask} from '../notifications'
import './Screeners.css'
import { EChart } from './EChart'
import { tone } from '../theme-colors'
import {GroupChoices} from './WatchGroups'
import {applyShortcuts,hornFields,groupRoot,clean,describe,operandText,conditionError,foreignTrustShortcuts,usesIntraday,textRules,type Condition} from '../conditions'
import { QuickApplyDialog, appliedShortcutNames } from './QuickApplyDialog'
import { OwnItemTools, SharedButton } from './SharedItems'
function editable(d:Row){return {horn_lookback:60,...d,condition:groupRoot(d.condition)}}
// The earlier rounds of a refined screening, oldest first, read from each
// run's parent_run_id.
function useLineage(run:number,parent?:number){
 const [chain,setChain]=useState<{run:number;data:Row}[]>([])
 useEffect(()=>{
   let alive=true
   if(!parent){setChain([]);return}
   void (async()=>{
     const rounds:{run:number;data:Row}[]=[]
     for(let next:number|undefined=parent;next&&rounds.length<20;){
       const data:Row=await api<Row>(`/screening-runs/${next}`)
       // A round that was deleted ends them.
       rounds.unshift({run:next,data});next=data.parent_deleted?undefined:data.parent_run_id||undefined
     }
     if(alive)setChain(rounds)
   })().catch(()=>{if(alive)setChain([])})
   return()=>{alive=false}
 },[run,parent])
 return chain
}
function wire(d:Row){const {_prefilled,...definition}=d;return {...definition,condition:clean(d.condition)}}
const display=formatConditionValue
/** `task` is what a notification led here for (user, 2026-12-23): a run, whose
 *  result is brought into view, or a 選股範本 that did not run by itself;
 *  `onTask` tells that it is shown. */
export function Screeners({openStock,notify,onStrategy,onMethods,task,onTask}:{openStock:(symbol:string,date:string,hornLookback?:60|120)=>void;notify:(s:string)=>void;onStrategy:(id:number)=>void;onMethods:()=>void;task:NotifyTask|null;onTask:()=>void}){
 // On a phone one of the editor's parts is open at a time, the conditions first.
 const phone=usePhone(),[step,setStep]=useState(3)
 const canManage=useManageData(),administrator=useIsAdministrator()
 const [ready,readyDialog]=useReadiness()
 const catalog=useResource('/rule-fields'),templates=useResource('/screeners'),strategies=useResource('/strategies')
 const [d,setD]=useState<Row|null>(null),[id,setId]=useState(0),[name,setName]=useState('我的選股條件'),[date,setDate]=useState(''),[run,setRun]=useState(Number(new URLSearchParams(location.search).get('screen_run'))||0),[page,setPage]=useState(1),[size,setSize]=useState(50),[status,setStatus]=useState('matched'),[sort,setSort]=useState('sort_value'),[direction,setDirection]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[detail,setDetail]=useState<ScreeningSelection|null>(null),[symbolText,setSymbolText]=useState(''),[source,setSource]=useState(0),[version,setVersion]=useState(0)
 const [dateMode,setDateMode]=useState<'latest'|'single'|'range'|'recent'|'intraday'>('latest'),[start,setStart]=useState(''),[end,setEnd]=useState('')
 // A fixed span: that many trading days back from the latest market day.
 const [recentDays,setRecentDays]=useState(20)
 const recentSpan=useResource(dateMode==='recent'?`/screening-dates?recent=${recentDays}`:null)
 const [selectedDate,setSelectedDate]=useState(new URLSearchParams(location.search).get('screen_date')||'')
 const [exportScope,setExportScope]=useState<'day'|'range'>('day')
 const [finishedRun,setFinishedRun]=useState(0)
 const editor=useRef<HTMLElement>(null)
 // 快速套用's button while its picker is open.
 const [quickApply,setQuickApply]=useState<HTMLElement|null>(null)
 // A result opened from the record list is brought into view.
 const resultSection=useRef<HTMLElement>(null),[opened,setOpened]=useState(0)
 useEffect(()=>{if(opened)resultSection.current?.scrollIntoView({block:'start'})},[opened])
 const groups=useResource(d?.watch_only?'/watchlist-groups':null)
 const [refineSource,setRefineSource]=useState<RefineSource|null>(null),[watchSource,setWatchSource]=useState<ScreeningWatchSource|null>(null)
 const [exporting,setExporting]=useState(false),[exportError,setExportError]=useState('')
 const versions=useResource(source?`/strategies/${source}/versions`:null)
 const progress=useResource(run?`/screening-runs/${run}`:null,run===finishedRun?30000:2500)
 const lineage=useLineage(run,progress.data?.parent_deleted?undefined:progress.data?.parent_run_id||undefined)
 useEffect(()=>{if(progress.data?.state==='completed'&&progress.data.completed_at)setFinishedRun(run)},[run,progress.data?.state,progress.data?.completed_at])
 const days:Row[]=progress.data?.days||[]
 const day=days.find(item=>item.date===selectedDate)||days.at(-1)
 const resultDate=day?.date||''
 const rangeRun=!!progress.data?.range_start
 // Another member's run, opened by an administrator from the data center: read and download only.
 const foreign=progress.data?.mine===false
 const complete=progress.data?.state==='completed'&&!!progress.data?.completed_at
 const dayComplete=!!day?.completed_at
 const results=useResource(run&&resultDate?`/screening-runs/${run}/results?`+new URLSearchParams({date:resultDate,status,page:String(page),page_size:String(size),sort,direction}):null,dayComplete?0:2500)
 useEffect(()=>{if(catalog.data?.screening_defaults&&!d)load(catalog.data.screening_defaults,true)},[catalog.data])
 const load=(value:Row,prefilled=false)=>{setD({...editable(value),_prefilled:prefilled});setSymbolText((value.symbols||[]).join(', '))}
 // The result a notification leads to is under the editor: it is brought into
 // view once its first rows are there, when the page has its height.
 useEffect(()=>{
   if(task?.kind!=='screening'||!task.run||run!==task.run||!d||!(results.data||results.error||progress.error))return
   const frame=requestAnimationFrame(()=>{setOpened(n=>n+1);onTask()})
   return ()=>cancelAnimationFrame(frame)
 },[task,run,!!d,!!results.data,results.error,progress.error])
 // A 選股範本 that could not run by itself opens in the editor.
 useEffect(()=>{
   if(task?.kind!=='screening'||task.run||!d||!templates.data)return
   const t=templates.data.items.find((s:Row)=>s.id===task.screener)
   if(t){setId(t.id);setName(t.name);load(t.definition)}
   else if(task.screener)notify('這個選股範本已經刪除')
   onTask()
 },[task,!!d,templates.data])
 // A position's fields (持有報酬率…) need a held stock: a strategy's take-profit and stop-loss conditions only.
 const fields:Row[]=(catalog.data?.items||[]).map((f:Row)=>f.position?{...f,disabled:true}:f)
 const act=async(f:()=>Promise<void>)=>{setBusy(true);setMessage('');try{await f()}catch(e){setMessage((e as Error).message);if(d?.watch_group_ids)groups.reload()}finally{setBusy(false)}}
 const [mode,setMode]=useState<'rules'|'pine'>(()=>new URLSearchParams(location.search).get('screen_mode')==='pine'?'pine':'rules')
 const modes=<div className="research-tabs screener-mode" role="tablist" aria-label="選股方式">{([['rules','條件選股'],['pine','Pine 選股器']] as const).map(([id,label])=><button key={id} role="tab" aria-selected={mode===id} className={mode===id?'active':''} onClick={()=>setMode(id)}>{label}</button>)}</div>
 if(mode==='pine')return <>{modes}<React.Suspense fallback={<div className="loading-row" role="status">載入 Pine 選股器…</div>}><PineScreener openStock={(symbol,date)=>openStock(symbol,date)}/></React.Suspense></>
 if(!d)return <>{modes}<p>{catalog.error||'載入選股欄位…'}</p></>
 const groupIds:number[]|undefined=d.watch_group_ids??undefined
 const groupItems:Row[]=groups.data?.items||[]
 const missingGroups=groupIds?.filter(id=>!groupItems.some(group=>group.id===id))||[]
 let groupError=''
 if(d.watch_only&&groupIds){
   if(!groupIds.length)groupError='請至少選擇一個自選群組'
   else if(groups.error)groupError=groups.error
   else if(!groups.data)groupError='正在載入自選群組'
   else if(missingGroups.length)groupError='原選擇的群組已無法使用，請重新選擇群組'
 }
 const error=groupError||conditionError(d.condition,fields as any)
 const used=new Set<string>();const walk=(c:Condition)=>{if(c.left?.field)used.add(c.left.field);if(c.right?.field)used.add(c.right.field);c.children?.forEach(walk)};walk((progress.data?.definition?.condition||d.condition) as Condition);const currentFields=new Set<string>();const currentWalk=(c:Condition)=>{if(c.left?.field)currentFields.add(c.left.field);if(c.right?.field)currentFields.add(c.right.field);c.children?.forEach(currentWalk)};currentWalk(d.condition)
 const quickNames=appliedShortcutNames(d.condition)
 // The picked items replace the ready-made ones in the conditions. The results
 // list from the largest 外投本比 share down: the first period just added, or,
 // when the period the list was sorted by is taken out, one still kept.
 const applyQuick=(wanted:string[],lookback:number)=>{
   const {condition,added,removed}=applyShortcuts(d.condition,wanted,id===0&&d._prefilled)
   const share=(period:number)=>`foreign_trust_capital${period}`,kept=foreignTrustShortcuts(condition)
   const sorted=added.length?added[0]:removed.some(period=>d.sort?.field===share(period))&&kept.length?kept[0]:0
   setD({...d,...(condition===d.condition?{}:{_prefilled:false}),condition,horn_lookback:lookback,
     ...(sorted?{sort:{field:share(sorted)},descending:true,sort_capital:false}:{})})
   setQuickApply(null)
 }
 const resultLookback=hornFields.some(field=>used.has(field)) ? progress.data?.definition?.horn_lookback as 60|120|undefined : undefined
 const openResultStock=(symbol:string,date:string)=>openStock(symbol,date,resultLookback)
 const counts=day||{}
 const matched=Number(counts.matched||0)
 const refineReason=!dayComplete?'當日選股完成後可再篩選':matched===0?'當日沒有符合的股票':''
 const rangeMatched=days.reduce((sum,item)=>sum+Number(item.matched||0),0)
 // A range run whose day on screen matched nothing can still add the other days.
 const watchReady=dayComplete&&(matched>0||rangeRun&&complete&&rangeMatched>0)
 // A date-range run as a whole: its days, the sum of their matches and the
 // stocks matched on any day, for refining or adding every day at once.
 const range=rangeRun?{start:progress.data.range_start as string,end:progress.data.range_end as string,days:days.length,matched:rangeMatched,symbols:progress.data.matched_symbols as number|undefined}:undefined
 const rangeReason=!rangeRun?'':!complete?'整個區間選股完成後可一次處理':rangeMatched===0?'整個區間沒有符合的股票':''
 const watchKind=progress.data?.parent_run_id?'refine' as const:'rules' as const
 const dateError=dateMode==='intraday'?(usesIntraday(d.condition,fields)||usesIntraday({op:'gt',left:d.sort},fields)?'':'今天盤中需要至少一個盤中價欄位'):dateMode==='latest'||dateMode==='recent'?'':dateMode==='single'?
   (!date?'請選擇分析日期':date>today()?'分析日期不可晚於今天':''):
   !start||!end?'請選擇起日與迄日':start>end?'起日須早於或等於迄日':end>today()?'迄日不可晚於今天':''
 const rangeExport=rangeRun&&exportScope==='range'
 const exportCount=rangeExport?days.reduce((sum,item)=>sum+Number(item[status||'done']||0),0):Number(counts[status||'done']||0)
 const updateURL=(next:number,date:string)=>{
   const q=new URLSearchParams(location.search)
   if(next)q.set('screen_run',String(next));else q.delete('screen_run')
   if(date)q.set('screen_date',date);else q.delete('screen_date')
   history.replaceState(null,'',location.pathname+'?'+q)
 }
 const changeResultDate=(date:string)=>{
   setRefineSource(null);setWatchSource(null);setSelectedDate(date);setPage(1);setDetail(null);setExportError('');updateURL(run,date)
 }
 const selectRun=(next:number,date='')=>{
   setRefineSource(null);setWatchSource(null)
   setRun(next);setStatus('matched');setPage(1);setSort('sort_value');setDirection('');setDetail(null);setExportError('')
   setSelectedDate(date);setExportScope('day');updateURL(next,date)
 }
 const screenRequest=()=>({
   ...(dateMode==='intraday'?{intraday:true}:dateMode==='range'?{start,end}:dateMode==='single'?{date}:dateMode==='recent'?{recent:recentDays}:{}),
   definition:wire(d),name
 })
 // The evening's import may still be bringing what the conditions read: the
 // member is told first, and may take the last day all of it is in for.
 const startRun=()=>act(async()=>{
   const request:Row=screenRequest(),ranged=dateMode==='range'||dateMode==='recent'
   const answer=await ready('/screening-check',request,{ranged,fixed:dateMode==='intraday',effect:'缺少的資料會當成未知，用到它的條件不會成立，符合的股票可能比實際少。'})
   if(!answer)return
   if(answer!=='run'){
     delete request.recent
     Object.assign(request,ranged?{start:answer.start,end:answer.day}:{date:answer.day})
   }
   const r=await post('/screening-runs',request)
   selectRun(r.id);setOpened(n=>n+1);notify(`快速選股 #${r.id} 已排入工作 #${r.job_id}`)
 })
 const download=async(format:string)=>{
   setExporting(true);setExportError('')
   try{
     const params=new URLSearchParams({format,status,sort,direction})
     if(rangeExport)params.set('scope','range');else params.set('date',resultDate)
     const response=await fetch(`/api/v1/screening-runs/${run}/export?${params}`)
     if(!response.ok){
       if(response.status===401)window.dispatchEvent(new Event('session-expired'))
       const body=await response.json().catch(()=>({}))
       throw new Error(body.error||'匯出失敗，請再試一次')
     }
     const file=URL.createObjectURL(await response.blob())
     const link=document.createElement('a');link.href=file
     link.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1]||`screening-${rangeExport?progress.data.range_start+'_'+progress.data.range_end:resultDate}-${run}-${status||'all'}.${format}`
     link.click();window.setTimeout(()=>URL.revokeObjectURL(file),1000)
   }catch(e){setExportError(publicText((e as Error).message))}
   finally{setExporting(false)}
 }
 const save=(copy=false)=>act(async()=>{const r=await post(id&&!copy?`/screeners/${id}`:'/screeners',{name,definition:wire(d)},id&&!copy?'PUT':'POST');setId(r.id);templates.reload();setMessage('選股範本已保存')})
 const stepOf=(n:number)=>phone?{open:step===n,onToggle:()=>setStep(step===n?0:n)}:{}
 const fresh=()=>{setId(0);setName('新的選股範本');setDateMode('latest');load(catalog.data.screening_defaults,true)}
 const current:Row|undefined=templates.data?.items?.find((s:Row)=>s.id===id)
 const unsaved=!!current&&(name!==current.name||!sameDefinition(wire(d),wire(editable(current.definition))))
 // Another member's template, as 他人分享 shows it.
 const sharedSummary=(item:Row)=>{const x=item.definition||{};return <>
   <p>市場：{(x.markets||[]).map((m:string)=>labels[m]||m).join('、')||'—'}{x.include_etf?'，含 ETF':''}</p>
   {x.watch_only&&<p>只選自選股{item.watch_groups?'：分享者原本限定自己的自選群組，複製後改為你的全部自選股':'：複製後用你的自選股'}</p>}
   {!!x.symbols?.length&&<p>指定代號：{x.symbols.join('、')}</p>}
   <p>條件：{x.condition?describe(groupRoot(x.condition),fields as any)||'無':'無'}</p>
 </>}
 const leaves=(c?:Condition):number=>!c?0:c.children?.length?c.children.reduce((n,x)=>n+leaves(x),0):c.op&&!['and','or','not'].includes(c.op)?1:0
 const conditionCount=leaves(d.condition),usesScripts=textRules(d.condition).length>0
 const dateText=dateMode==='intraday'?'今天盤中（即時報價）':dateMode==='latest'?'最新正式資料日':dateMode==='single'?(date||'未選日期'):dateMode==='recent'?`最近 ${recentDays} 個交易日`:(start&&end?`${start}～${end}`:'未選區間')
 const scopeText=d.watch_only?(groupIds?`自選群組 ${groupIds.length} 個`:'全部自選股'):d.markets.map((m:string)=>labels[m]||m).join('、')||'未選市場'
 const scriptError=usesScripts&&(dateMode==='range'||dateMode==='recent')?'腳本文字條件一次計算一個分析日期，請選「最新正式資料日」或「指定日期」':usesScripts&&dateMode==='intraday'?'腳本文字條件看的是收盤後的日 K，不能用在今天盤中':''
 const runReason=dateError||scriptError||error||(!d.markets.length?'請至少選擇一個市場':'')
 const state=progress.data?.state as string|undefined
 const running=!!state&&!['completed','completed_with_errors'].includes(state)
 const statusCounts:[string,string][]=[['matched','符合'],['unmatched','未符合'],['unknown','未知'],['','全部']]
 return <>{modes}<div className="strategy-layout screener-layout"><ItemShelf className="strategy-list panel" noun="範本" current={name}><button onClick={fresh}>＋新增選股範本</button>{templates.data?.items?.map((s:Row)=><button key={s.id} className={id===s.id?'selected':''} onClick={()=>{setId(s.id);setName(s.name);load(s.definition)}}>{s.name}{s.shared_at&&<span className="shared-tag">已分享</span>}{s.auto&&<span className="screener-auto-tag">自動</span>}</button>)}
 <SharedButton kind="screeners" noun="範本" summary={sharedSummary} onCopied={(copy,copied)=>act(async()=>{const t=await api<Row>(`/screeners/${copy}`);setId(t.id);setName(t.name);load(t.definition);templates.reload();setMessage(`已複製「${copied}」到你的選股範本`)})}/></ItemShelf><section className="screener-editor panel" ref={editor} tabIndex={-1} aria-label="選股條件編輯器">
 <div className="screener-head">
   <label className="screener-name">範本名稱<input value={name} maxLength={100} onChange={e=>setName(e.target.value)}/></label>
   <div className="screener-save"><button disabled={busy||!!error} onClick={()=>save()}>保存範本</button><button disabled={busy||!!error} onClick={()=>save(true)}>另存新範本</button></div>
 </div>
 {current&&<OwnItemTools kind="screeners" item={current} noun="範本" deleteNote="刪除後無法復原。用這個範本跑過的選股紀錄會保留。" shareNote={textRules(current.definition?.condition).length?`這個範本用到 Pine 腳本「${[...new Set(textRules(current.definition.condition).map(t=>t.name))].join('、')}」。複製範本的會員可以用它選股，看得到它會顯示的文字，但看不到原始碼。`:undefined} onChanged={templates.reload} onDeleted={deleted=>{fresh();templates.reload();setMessage(`已刪除選股範本「${deleted}」`)}}/>}
 <AdminOnly><PhoneAbout title="資料說明"><p className="research-readonly">正式日線選股 · 使用已匯入資料。缺少公告證據的財報、營收及未完成資料列為未知。</p></PhoneAbout></AdminOnly>
 <ScreenerStep n={1} {...stepOf(1)} title="日期" note={dateText}>
   <div className="strategy-fields screener-date-fields">
     <label>日期模式<select value={dateMode} onChange={e=>setDateMode(e.target.value as typeof dateMode)}>
       <option value="latest">最新正式資料日</option><option value="single">指定單日</option><option value="range">日期區間</option><option value="recent">固定天數（最後開盤日往前）</option><option value="intraday">今天盤中（即時）</option>
     </select></label>
     {dateMode==='intraday'&&<p className="small-note screener-intraday-note">開盤後到今天正式日資料匯入前可用。條件須含「盤中價」欄位；其他日資料（收盤價、均線、籌碼…）取前一交易日。</p>}
     {dateMode==='single'&&<label>分析日期<input type="date" value={date} max={today()} onChange={e=>setDate(e.target.value)}/></label>}
     {dateMode==='recent'&&<><label>天數<select value={recentDays} onChange={e=>setRecentDays(Number(e.target.value))}>
       {[5,10,20,30,60,90,120].map(n=><option key={n} value={n}>{n} 個交易日</option>)}
     </select></label>
     <p className="small-note recent-span" role="status">{recentSpan.data?`${recentSpan.data.start} ～ ${recentSpan.data.end} · ${recentSpan.data.count} 個交易日`:recentSpan.error||'計算日期中…'}</p></>}
     {dateMode==='range'&&<><label>選股起日<input type="date" value={start} max={end||today()} onChange={e=>setStart(e.target.value)}/></label>
     <label>選股迄日<input type="date" value={end} min={start} max={today()} onChange={e=>setEnd(e.target.value)}/></label></>}
   </div>
   <ScreeningAuto key={id} template={current?id:0} revision={String(current?.updated_at||'')} latest={dateMode==='latest'} dirty={unsaved} onChanged={templates.reload} onMethods={onMethods} onOpenRun={next=>{selectRun(next);setOpened(n=>n+1)}}/>
 </ScreenerStep>
 <ScreenerStep n={2} {...stepOf(2)} title="股票範圍" note={scopeText+(d.capital_tiers?.length?` · 股本 ${d.capital_tiers.length} 級`:'')+(d.symbols?.length?` · 指定 ${d.symbols.length} 檔`:'')}>
   <div className="screener-scope-row"><span className="screener-row-label">市場</span><div className="condition-scope">{['twse','tpex','emerging'].map(m=><label key={m}><input type="checkbox" checked={d.markets.includes(m)} onChange={e=>setD({...d,markets:e.target.checked?[...d.markets,m]:d.markets.filter((x:string)=>x!==m)})}/>{labels[m]}</label>)}<label><input type="checkbox" checked={d.include_etf||false} onChange={e=>setD({...d,include_etf:e.target.checked})}/>包含 ETF</label></div></div>
   <div className="screener-scope-row"><span className="screener-row-label">自選股</span><div className="condition-scope"><label><input type="checkbox" checked={d.watch_only||false} onChange={e=>setD({...d,watch_only:e.target.checked,watch_group_ids:undefined})}/>僅自選股</label></div></div>
   {d.watch_only&&<div className="screener-watch-scope">
     <div className="condition-scope" role="radiogroup" aria-label="自選股範圍">
       <label><input type="radio" name="watch-scope" checked={!groupIds} onChange={()=>setD({...d,watch_group_ids:undefined})}/>全部自選股</label>
       <label><input type="radio" name="watch-scope" checked={!!groupIds} onChange={()=>setD({...d,watch_group_ids:[]})}/>指定群組</label>
     </div>
     {groupIds&&<>
       <GroupChoices items={groupItems} value={groupIds} legend="選擇群組（可複選，重複股票只計一次）" onChange={ids=>setD({...d,watch_group_ids:ids})}/>
       {groupError&&<p role="status" className="small-note">{groupError}</p>}
       {groups.error&&<button type="button" onClick={groups.reload}>重新載入群組</button>}
       {!!groups.data&&missingGroups.length>0&&<button type="button" onClick={()=>setD({...d,watch_group_ids:groupIds.filter(id=>!missingGroups.includes(id))})}>移除失效群組</button>}
     </>}
   </div>}
   <CapitalFilter value={d.capital_tiers||[]} onChange={capital_tiers=>setD({...d,capital_tiers})}/>
   <div className="strategy-fields screener-symbols"><label>指定代號（逗號或空格分隔）<input value={symbolText} placeholder="留白代表範圍內全部股票，例如 2330, 2317" onChange={e=>{setSymbolText(e.target.value);setD({...d,symbols:e.target.value.split(/[,，\s]+/).filter(Boolean)})}}/></label></div>
 </ScreenerStep>
 <ScreenerStep n={3} {...stepOf(3)} title="選股條件" note={conditionCount?`${conditionCount} 個條件`:'尚未設定條件'}>
   <div className="horn-shortcuts quick-apply-row">
     <button type="button" aria-haspopup="dialog" disabled={busy} onClick={e=>setQuickApply(e.currentTarget)}>快速套用</button>
     <span className="quick-apply-applied">{quickNames.length?`已套用：${quickNames.join('、')}`:'布林喇叭、外投本比前 15 名等常用條件，在這裡一次勾選'}</span>
     {hornFields.some(field=>currentFields.has(field))&&<label className="horn-lookback">P2 喇叭回看
       <select value={d.horn_lookback??60} disabled={busy} onChange={e=>setD({...d,horn_lookback:Number(e.target.value)})}>
         <option value={60}>60 根</option><option value={120}>120 根</option>
       </select>
     </label>}
   </div>
   <AdminOnly><details className="screener-field-notes"><summary>欄位單位說明</summary><p className="small-note">大戶比例輸入百分比，週增減輸入百分點；五期均量百分比 150% 代表當根量為含當根均5的 1.5 倍；成交量均5／均20以張輸入。原「前20根均量」條件不含當根。大戶週資料依統計日對齊，未驗證歷史發布時間，僅供研究選股；前 N 期及期間運算依日 K 根數。</p></details></AdminOnly>
   <ConditionEditor value={d.condition} onChange={condition=>setD({...d,_prefilled:false,condition})} fields={fields} scripts/>
   <p className="condition-summary">{describe(d.condition,fields as any)}</p>
 </ScreenerStep>
 <ScreenerStep n={4} {...stepOf(4)} title="結果排序" note={(d.sort_capital?'股本':operandText(d.sort||{},fields as any))+(d.descending?' · 由大到小':' · 由小到大')}>
   <div className="screener-sort-row">
     <label>排序依據<select aria-label="預設排序依據" value={d.sort_capital?"capital":"operand"} onChange={e=>setD({...d,sort_capital:e.target.value==="capital"})}><option value="operand">條件欄位</option><option value="capital">股本</option></select></label>
     {!d.sort_capital&&<div className="screener-sort-operand"><OperandEditor value={d.sort} onChange={sort=>setD({...d,sort})} fields={fields}/></div>}
     <label>排序方向<select aria-label="選股排序方向" value={String(d.descending)} onChange={e=>setD({...d,descending:e.target.value==='true'})}><option value="true">由大到小</option><option value="false">由小到大</option></select></label>
   </div>
 </ScreenerStep>
 <details className="screener-bridge"><summary>與策略研究互通</summary><div className="strategy-fields"><label>來源策略<select value={source} onChange={e=>{setSource(Number(e.target.value));setVersion(0)}}><option value="0">請選擇</option>{strategies.data?.items?.map((s:Row)=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label>內容版本<select value={version} onChange={e=>setVersion(Number(e.target.value))}><option value="0">目前草稿</option>{versions.data?.items?.map((v:Row)=><option key={v.id} value={v.id}>版本 {v.version}</option>)}</select></label></div><div className="screener-actions"><button disabled={!source||busy} onClick={()=>{const s=version?versions.data?.items?.find((v:Row)=>v.id===version)?.definition:strategies.data?.items?.find((s:Row)=>s.id===source)?.draft;if(!s)return;if(s.type==='intraday'){setMessage('分鐘策略不能直接套用日線選股，請選擇日線策略');return};load({horn_lookback:s.horn_lookback??60,markets:s.markets,symbols:s.symbols,include_etf:s.include_etf,condition:s.entry,sort:s.sort,descending:s.descending});setMessage('已載入策略入場條件；未修改來源策略')}}>載入入場條件</button><button disabled={busy||!!error} onClick={()=>act(async()=>{if(d.sort_capital||d.capital_tiers?.length)throw new Error('請先移除股本級距與股本排序，再轉為策略草稿');if([...currentFields].some(k=>fields.find(f=>f.id===k)?.screen_only)||fields.find(f=>f.id===d.sort?.field)?.screen_only)throw new Error('大戶週資料尚未驗證歷史發布時間，請移除這些條件後再轉為交易策略');if(d.markets.includes('emerging'))throw new Error('交易回測不支援興櫃，請先明確取消興櫃市場');let symbols=d.symbols||[];if(d.watch_only){const scope=await post('/screening-universe',screenRequest());symbols=scope.symbols;if(!symbols.length)throw new Error('目前選股範圍內沒有可複製的股票')}const definition={...catalog.data.defaults,...(hornFields.some(field=>currentFields.has(field))?{horn_lookback:d.horn_lookback??60}:{}),markets:d.markets,symbols,include_etf:d.include_etf,entry:clean(d.condition),sort:d.sort,descending:d.descending};const r=await post('/strategies',{name:name+'（選股轉策略）',definition});notify('已建立策略草稿；請檢查預設出場條件、資金與成本');onStrategy(r.id)})}>複製成策略草稿</button></div></details>
 {message&&<p role="status" className="strategy-status">{message}</p>}
 <div className="screener-runbar" role="group" aria-label="執行選股">
   <div className="screener-runbar-text"><b>{dateText}</b><span>{scopeText} · {conditionCount} 個條件</span>
     {runReason&&<p role="status" className="small-note">{runReason}</p>}</div>
   <button className="primary" disabled={busy||!!runReason} onClick={startRun}>{busy?'準備中…':'開始選股'}</button>
   {readyDialog}
 </div>
 </section></div>
 {run>0&&<section className="screening-result panel" ref={resultSection}><div className="panel-header"><h2>{progress.data?.parent_run_id?'二次篩選結果':'選股結果'} #{run}</h2>
   <span className={'screening-state'+(running?' running':state==='completed'?' done':'')}>{labels[state||'']||state||'讀取中'}{running&&` · ${fmt(progress.data?.done||0)}／${fmt(progress.data?.total||0)}`}</span></div><div className="panel-body">
 {foreign&&<p className="notice screening-owner" role="status"><span>這是 <b>{progress.data?.owner}</b> 的選股結果。系統管理員可以檢視與匯出，不能二次篩選或加入自選。</span></p>}
 {running&&<div className="screening-progress" role="progressbar" aria-label="選股進度" aria-valuemin={0} aria-valuemax={Number(progress.data?.total)||0} aria-valuenow={Number(progress.data?.done)||0}><i style={{width:`${progress.data?.total?Math.min(100,100*progress.data.done/progress.data.total):0}%`}}/></div>}
 {lineage.length>0&&<nav className="refine-lineage" aria-label="篩選歷程"><span>篩選歷程</span><ol>
   {lineage.map(({run:id,data:r})=><li key={id}><button className="link-button" disabled={busy||exporting} onClick={()=>selectRun(id,resultDate)}>
     #{id} {r.parent_run_id?'二次篩選':'選股'} · 符合 {(r.days||[]).find((x:Row)=>x.date===resultDate)?.matched??'—'} 檔</button></li>)}
   <li aria-current="page"><b>#{run} 二次篩選 · 符合 {matched} 檔</b></li>
 </ol></nav>}
 <div className="screening-cards">
   <div className="screening-card screening-card-date"><span>{rangeRun?'選股區間':'分析日期'}</span>
     <b>{rangeRun?`${progress.data.range_start} ～ ${progress.data.range_end}`:progress.data?.date||'—'}</b>
     <small>{rangeRun?`${days.length} 個交易日 · 正在看 ${resultDate}`:progress.data?.intraday?`盤中資料 ${progress.data.data_time?new Date(progress.data.data_time).toLocaleTimeString('zh-TW',{hour12:false,timeZone:'Asia/Taipei'}):'讀取中'}（即時報價）· 日資料取前一交易日`:progress.data?.requested_date&&progress.data.requested_date!==progress.data.date?`原指定 ${progress.data.requested_date}，採前一市場交易日`:'單日選股'}</small>
     {progress.data?.intraday&&!progress.data?.parent_run_id&&!running&&!foreign&&<button type="button" className="link-button" disabled={busy} onClick={()=>act(async()=>{const r=await post('/screening-runs',{intraday:true,definition:progress.data.definition,name:progress.data.name});selectRun(r.id);setOpened(n=>n+1);notify(`快速選股 #${r.id} 已排入工作 #${r.job_id}`)})}>用最新報價重新選股</button>}</div>
   {range&&<div className="screening-card"><span>整個區間</span><b>{range.symbols==null?'—':`${fmt(range.symbols)} 檔`}</b><small>每日符合合計 {fmt(range.matched)} 筆</small></div>}
   {statusCounts.map(([key,label])=><button key={key} type="button" className={'screening-card screening-count'+(status===key?' selected':'')+(key==='matched'?' is-matched':'')}
     aria-pressed={status===key} aria-label={`${label} · ${counts[key||'done']||0}`} onClick={()=>{setStatus(key);setPage(1)}}>
     <span>{rangeRun?`當日${label}`:label}</span><b>{fmt(counts[key||'done']||0)}</b><small>{key===''?'已判斷的股票':key==='unknown'?'資料不足無法判斷':key==='matched'?'點一下只看符合':'點一下查看'}</small></button>)}
 </div>
 {rangeRun&&<RangeDays days={days} value={resultDate} disabled={busy||exporting} onPick={changeResultDate}/>}
 {(()=>{
   const definition=progress.data?.definition
   if(!definition)return null
   const tail=resultLookback?` · P2 喇叭回看 ${resultLookback} 根`:''
   const split=splitRefinement(definition.condition,lineage.at(-1)?.data?.definition?.condition)
   return <ConditionText>{split?<div className="refine-summary">
     <p className="condition-summary"><span className="refine-tag">沿用 #{progress.data.parent_run_id}</span>{describe(split.inherited,fields as any)}</p>
     <p className="condition-summary"><span className="refine-tag added">本輪新增</span>{describe(split.added,fields as any)}{tail}</p>
   </div>:<p className="condition-summary">{describe(definition.condition,fields as any)}{tail}</p>}</ConditionText>
 })()}{progress.data?.data_updated&&<p className="notice">行情資料已有修訂。此清單保留原執行結果，再篩選時會用修訂後的資料判斷。</p>}{progress.data?.message&&<p className="small-note screening-message">{publicText(progress.data.message)}</p>}{canManage&&!['completed','completed_with_errors'].includes(progress.data?.state)&&<button onClick={()=>act(async()=>{await post(`/jobs/${progress.data.job_id}/control`,{action:progress.data.state==='running'||progress.data.state==='queued'?'pause':'resume'});progress.reload()})}>{['running','queued'].includes(progress.data?.state)?'暫停':'續跑／重試'}</button>}
 {!foreign&&<div className="screening-action-groups">
 <div className="screener-actions refine-actions" role="group" aria-label={rangeRun?`${resultDate} 這一天`:'這次選股'}>
   {rangeRun&&<b>{resultDate} · 符合 {fmt(matched)} 檔</b>}
   {progress.data?.parent_run_id&&!progress.data.parent_deleted&&!lineage.length&&<button disabled={busy||exporting} onClick={()=>selectRun(progress.data.parent_run_id,progress.data.date)}>返回上一輪 #{progress.data.parent_run_id}</button>}
   <button className="primary" disabled={busy||exporting||!!refineReason} onClick={e=>setRefineSource({run,date:resultDate,matched,definition:progress.data.definition,trigger:e.currentTarget,range:rangeReason?undefined:range})}>
     二次篩選：從符合的 {matched} 檔再加條件</button>
   <button disabled={busy||exporting||!watchReady} aria-haspopup="dialog" onClick={()=>setWatchSource({run,kind:watchKind,date:resultDate,count:matched,range})}>
     加入自選群組（{matched} 檔）</button>
   <span className="small-note">{refineReason||'會產生一份新的結果清單；這份清單保留在篩選歷程中，可隨時返回。'}</span>
 </div>
 {range&&<div className="screener-actions refine-actions range-actions" role="group" aria-label="整個區間一次處理">
   <b>整個區間 · {range.days} 個交易日{range.symbols==null?'':` · 共 ${range.symbols} 檔`}</b>
   <button disabled={busy||exporting||!!rangeReason} onClick={e=>setRefineSource({run,date:resultDate,matched,definition:progress.data.definition,trigger:e.currentTarget,range,scope:'range'})}>
     二次篩選整個區間</button>
   <button disabled={busy||exporting||!!rangeReason} aria-haspopup="dialog" onClick={()=>setWatchSource({run,kind:watchKind,date:resultDate,count:matched,range,scope:'range'})}>
     批次加入自選群組{range.symbols==null?'':`（${range.symbols} 檔）`}</button>
   <span className="small-note">{rangeReason||'每個交易日的結果一次處理；同一檔在多天符合，只加入自選一次。'}</span>
 </div>}
 </div>}
 <PhoneBehind title="排序與匯出"><div className="screening-toolbar">
   <div className="task-toolbar"><label>每頁<select value={size} onChange={e=>{setSize(Number(e.target.value));setPage(1)}}>{[25,50,100].map(n=><option key={n}>{n}</option>)}</select></label><label>結果排序<select aria-label="結果排序" value={sort} onChange={e=>{setSort(e.target.value);setPage(1)}}>{[['sort_value','範本預設'],['paid_capital','股本'],['symbol','股票代號'],['close','收盤價'],['change_rate','漲跌幅'],['volume_lots','成交張數'],['amount','成交金額']].map(([v,n])=><option key={v} value={v}>{n}</option>)}</select></label><label>排序方向<select aria-label="結果排序方向" value={direction} onChange={e=>{setDirection(e.target.value);setPage(1)}}><option value="">範本預設</option><option value="desc">由大到小</option><option value="asc">由小到大</option></select></label></div>
   {(dayComplete||rangeRun)&&<div className="screener-actions screening-export" aria-label="匯出選股結果" role="group">
     {rangeRun&&<label>匯出範圍<select disabled={exporting} value={exportScope} onChange={e=>{setExportScope(e.target.value as typeof exportScope);setExportError('')}}>
       <option value="day">匯出當天</option><option value="range">匯出整個區間</option></select></label>}
     <span>匯出{({matched:'符合',unmatched:'未符合',unknown:'未知','':'全部'} as Record<string,string>)[status]} · 共 {exportCount} 筆</span>
     <div className="screening-export-formats">{['xlsx','csv','json'].map(format=><button key={format} disabled={exporting||!(rangeExport?complete:dayComplete)} onClick={()=>download(format)}>{format==='xlsx'?'Excel':format.toUpperCase()}</button>)}</div>
     {!(rangeExport?complete:dayComplete)&&<span className="small-note">{rangeExport?'整個區間完成後可匯出':'當日完成後可匯出'}</span>}
     {exporting&&<span role="status">準備下載中…</span>}
   </div>}
 </div></PhoneBehind>
 {exportError&&<p className="notice error" role="alert">{exportError}</p>}
 {(progress.error||results.error)&&<p className="notice error">{progress.error||results.error}</p>}
 <div className="table-scroll"><table className="screening-table" role="table">
   <thead><tr><th scope="col">股票／市場</th><th scope="col">資料日</th><th scope="col">收盤／漲跌幅</th><th scope="col">成交張數</th><th scope="col">條件數值／完整性</th><th scope="col">明細</th></tr></thead>
   <tbody>{results.data?.items?.map((r:Row)=><tr key={r.symbol}>
     <td className="screening-stock"><button className="link-button" onClick={()=>openResultStock(r.symbol,r.date)}>{r.symbol} {r.name}</button>
       <small>{labels[r.market]||r.market}{r.kind==='etf'?' · ETF':''}</small><CapitalValue row={r}/></td>
     <td className="screening-date"><span className="screening-field-label" aria-hidden="true">資料日</span>{r.date}</td>
     <td className="screening-price"><span className="screening-field-label" aria-hidden="true">收盤／漲跌幅</span>{fmt(r.close,2)}
       <small className={r.change_rate>0?'up':'down'}>{pct(r.change_rate)}</small></td>
     <td className="screening-volume"><span className="screening-field-label" aria-hidden="true">成交張數</span>{fmt(r.volume_lots,3)}</td>
     <td className="screening-values"><span className="screening-field-label" aria-hidden="true">條件數值／完整性</span>
       {r.operands?r.operands.map((v:Row,i:number)=><div key={i}>{operandText(v.operand,fields as any)}：{display(v.value,v.unit)}
         {(v.info?.stat_date||v.info?.algorithm==='chart-volume-inclusive-v1'||v.info?.rounding==='daily_lots'||/^industry-flow-/.test(v.info?.algorithm??''))&&<small className="condition-evidence">{fieldEvidenceText(v.info,administrator)}</small>}
       </div>):[...used].map(k=><div key={k}>{fields.find(f=>f.id===k)?.name||k}：{display(r.values?.[k],fields.find(f=>f.id===k)?.unit)}</div>)}
       {r.texts?.map((t:Row)=><div key={t.script} className="screening-texts"><span>腳本「{t.name}」：</span>{t.status==='ok'?<ScriptLines value={t}/>:<span className="unavailable">沒有結果</span>}</div>)}
       {!!r.missing?.length&&<small className="unavailable">{publicText(r.missing.join('；'))}</small>}</td>
     <td className="screening-open"><button type="button" aria-haspopup="dialog"
       onClick={e=>setDetail({symbol:r.symbol,name:r.name,date:r.date,trigger:e.currentTarget})}>逐條判斷</button></td>
   </tr>)}</tbody>
 </table></div>
 {!results.data?.items?.length&&<div className="screening-empty"><b>目前此分類沒有標的{!dayComplete?'，仍在計算中':''}。</b>
   <span>{!dayComplete?'選股完成的交易日會先顯示，請稍候。':status==='matched'&&range&&rangeMatched>0?`這一天沒有符合的股票；整個區間共有 ${range.symbols??rangeMatched} 檔符合，可以在上方長條圖點其他交易日，或用「批次加入自選群組」一次加入。`:status==='matched'?'可以放寬條件後再選一次，或點「未知」查看資料不足的股票。':'可以切換上方的分類查看其他股票。'}</span></div>}
 <div className="pagination"><button disabled={page<=1} onClick={()=>setPage(page-1)}>上一頁</button>
   <span>{page}／{results.data?.total_pages||1} · 共 {results.data?.total||0} 檔</span>
   <button disabled={page>=(results.data?.total_pages||1)} onClick={()=>setPage(page+1)}>下一頁</button></div>
 </div></section>}
 <ScreeningHistory current={run} fields={fields} refresh={`${run}:${finishedRun}`} onOpen={next=>{selectRun(next);setOpened(n=>n+1)}}
   onDeleted={gone=>{if(gone.includes(run))selectRun(0)}}/>
 {detail&&<ScreeningDetailDialog run={run} selection={detail} condition={progress.data?.definition?.condition}
   fields={fields} onClose={()=>setDetail(null)} openStock={openResultStock}/>}
 {refineSource&&<ScreeningRefineDialog source={refineSource} fields={fields} onClose={()=>setRefineSource(null)}
   onStarted={(next,job)=>{selectRun(next,refineSource.date);setOpened(n=>n+1);notify(`二次篩選 #${next} 已排入工作 #${job}`)}}/>}
 {quickApply&&<QuickApplyDialog condition={d.condition} fields={fields} trigger={quickApply}
   lookback={{value:d.horn_lookback??60,editable:true}} onClose={()=>setQuickApply(null)} onApply={applyQuick}/>}
 {watchSource&&<ScreeningWatchDialog source={watchSource} onClose={()=>setWatchSource(null)} onDone={notify}/>}
 </>
}

/** One numbered part of the template editor, its current setting beside the title. */
function ScreenerStep({n,title,note,open,onToggle,children}:{n:number;title:string;note?:string;open?:boolean;onToggle?:()=>void;children:React.ReactNode}){
 // On a phone one of them is open at a time.
 if(onToggle)return <section className={'screener-step'+(open?' is-open':'')} aria-labelledby={`screener-step-${n}`}>
   <button type="button" className="screener-step-toggle" aria-expanded={open} aria-controls={`screener-step-${n}-body`} onClick={onToggle}><span className="screener-step-n" aria-hidden="true">{n}</span><span><b id={`screener-step-${n}`}>{title}</b>{note&&<small>{note}</small>}</span><i aria-hidden="true">›</i></button>
   <div className="screener-step-body" id={`screener-step-${n}-body`} hidden={!open}>{children}</div>
 </section>
 return <section className="screener-step" aria-labelledby={`screener-step-${n}`}>
   <header><span className="screener-step-n" aria-hidden="true">{n}</span><h3 id={`screener-step-${n}`}>{title}</h3>{note&&<span className="screener-step-note">{note}</span>}</header>
   <div className="screener-step-body">{children}</div>
 </section>
}

/** A run's conditions, two lines until opened whole. */
function ConditionText({children}:{children:React.ReactNode}){
 const [open,setOpen]=useState(false),[long,setLong]=useState(false),box=useRef<HTMLDivElement>(null)
 useEffect(()=>{const node=box.current;if(!node)return;const check=()=>setLong(node.scrollHeight>node.clientHeight+2||open);check();const observer=new ResizeObserver(check);observer.observe(node);return()=>observer.disconnect()},[children,open])
 return <div className={'screening-condition'+(open?' open':'')}>
   <div className="screening-condition-text" ref={box}>{children}</div>
   {(long||open)&&<button type="button" className="link-button" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'收合條件':'展開完整條件'}</button>}
 </div>
}

/** A date-range run's days: how many stocks matched each, a click to look at one. */
function RangeDays({days,value,disabled,onPick}:{days:Row[];value:string;disabled:boolean;onPick:(date:string)=>void}){
 const option=useMemo(()=>{
   const label=tone('#9db0ca'),grid=tone('#263548'),bar=tone('#5d6f88'),pick=tone('#d9bd80')
   return {animation:false,tooltip:{trigger:'axis',formatter:(p:any)=>{const x=days[p[0]?.dataIndex];return x?`${x.date}<br/>符合 ${x.matched} 檔${x.completed_at?'':'（未完成）'}`:''}},
     grid:{left:36,right:10,top:10,bottom:24},
     xAxis:{type:'category',data:days.map(x=>x.date.slice(5)),axisLabel:{color:label,fontSize:10},axisLine:{lineStyle:{color:grid}},axisTick:{show:false}},
     yAxis:{type:'value',minInterval:1,axisLabel:{color:label,fontSize:10},splitLine:{lineStyle:{color:grid}}},
     series:[{type:'bar',barMaxWidth:18,data:days.map(x=>({value:Number(x.matched||0),itemStyle:{color:x.date===value?pick:bar,opacity:x.completed_at?1:.45}}))}]}
 },[days,value])
 return <div className="screening-days">
   <div className="screening-days-head"><b>每天符合檔數</b><span className="small-note">點長條切換交易日；顏色較亮的是目前查看的那一天</span>
     <label>查看交易日<select value={value} disabled={disabled} onChange={e=>onPick(e.target.value)}>
       {days.map(item=><option key={item.date} value={item.date}>{item.date} · 符合 {item.matched} 檔{item.completed_at?'':'（未完成）'}</option>)}
     </select></label></div>
   <EChart height={150} label="每天符合檔數" option={option} events={{click:e=>{const x=days[e.dataIndex];if(x&&!disabled)onPick(x.date)}}}/>
 </div>
}
