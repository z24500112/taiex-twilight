import { useEffect, useRef, useState } from 'react'
import { labels, post } from '../api'
import './WatchlistImport.css'
import {useResource} from './DataHooks'
import {GroupChoices} from './WatchGroups'

type Candidate={symbol:string;name:string;market:string;kind:string;delisted:boolean;watched:boolean;trading_status:string}
const tradingNames:Record<string,string>={active:'交易中',suspended:'停止交易',terminated:'已終止交易',not_listed:'尚未掛牌'}
type PreviewRow={line:number;input:string;status:string;match?:Candidate;candidates:Candidate[]}
type Preview={selection_required:boolean;columns:number;sample?:string[][];code_column:number;name_column:number;items:PreviewRow[]}
const statusNames:Record<string,string>={matched:'可加入',existing:'已在目標群組',duplicate:'貼上內容重複',ambiguous:'名稱有多個候選',confirm:'請確認股票',not_found:'找不到股票'}
export function WatchlistImport({onClose,onImported}:{onClose:()=>void;onImported:()=>void}){
 const groups=useResource('/watchlist-groups'),[groupIDs,setGroupIDs]=useState<number[]>([])
 const dialog=useRef<HTMLDialogElement>(null)
 const [text,setText]=useState(''),[preview,setPreview]=useState<Preview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState('')
 const [columns,setColumns]=useState<{code:number;name:number;skip:boolean}|null>(null)
 const [choices,setChoices]=useState<Record<number,Candidate>>({}),[checked,setChecked]=useState<Record<number,boolean>>({})
 useEffect(()=>{const d=dialog.current!,trigger=document.activeElement as HTMLElement|null;d.showModal();return()=>{d.close();if(trigger?.isConnected)trigger.focus()}},[])
 async function check(){setBusy(true);setError('');setResult('');try{
  const data:Preview=await post('/watchlists/import/preview',{text,group_ids:groupIDs,...(columns?{code_column:columns.code,name_column:columns.name,skip_header:columns.skip}:{})})
  setPreview(data);const chosen:Record<number,Candidate>={},selected:Record<number,boolean>={}
  data.items.forEach(r=>{if(r.match)chosen[r.line]=r.match;selected[r.line]=r.status==='matched'&&r.match?.trading_status==='active'})
  setChoices(chosen);setChecked(selected)
  if(data.selection_required&&!columns)setColumns({code:data.code_column,name:data.name_column,skip:!!data.sample?.length&&data.code_column>=0})
 }catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 const selected=preview?.items.filter(r=>checked[r.line]&&choices[r.line]&&!choices[r.line].watched)||[]
 const unique=[...new Set(selected.map(r=>choices[r.line].symbol))]
 async function commit(){setBusy(true);setError('');try{
  const res=await post('/watchlists/import',{symbols:unique,group_ids:groupIDs})
  setResult(`新增 ${res.added} 檔，已存在 ${res.existing} 檔；未選取或重複的 ${Math.max(0,(preview?.items.length||0)-unique.length)} 列未加入。`)
  setChecked({});onImported()
 }catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 return <dialog ref={dialog} className="watch-import" aria-labelledby="watch-import-title" onCancel={e=>{e.preventDefault();if(!busy)onClose()}}>
  <header><div><h2 id="watch-import-title">批次加入自選股</h2><p>貼上 Excel 的股票代碼或名稱，確認預覽後再加入。</p></div><button aria-label="關閉批次加入" disabled={busy} onClick={onClose}>✕</button></header>
  <div className="watch-import-body"><GroupChoices items={groups.data?.items||[]} value={groupIDs} disabled={busy} onChange={ids=>{setGroupIDs(ids);setPreview(null);setResult('')}}/>
   <label htmlFor="watch-import-text">股票清單</label><textarea id="watch-import-text" value={text} disabled={busy} placeholder={'股票代碼\t股票名稱\n2330\t台積電\n0050\t元大台灣50'} onChange={e=>{setText(e.target.value);setPreview(null);setColumns(null);setResult('')}}/>
   <p className="muted">每次最多 1,000 列、100KB。代碼保留前導零；僅更新你的自選股。</p>
   {preview&&preview.columns>2&&<fieldset className="watch-import-columns"><legend>指定貼上內容的欄位</legend>{(['code','name'] as const).map(key=><label key={key}>{key==='code'?'股票代碼欄':'股票名稱欄'}<select aria-label={key==='code'?'股票代碼欄':'股票名稱欄'} disabled={busy} value={columns?.[key]??-1} onChange={e=>{setColumns(c=>({...c!,[key]:Number(e.target.value)}));setPreview(p=>p?{...p,selection_required:true}:p)}}><option value={-1}>不使用</option>{Array.from({length:preview.columns},(_,i)=><option value={i} key={i}>第 {i+1} 欄{preview.sample?.[0]?.[i]?`：${preview.sample[0][i]}`:''}</option>)}</select></label>)}<label className="watch-import-check"><input type="checkbox" checked={columns?.skip??false} disabled={busy} onChange={e=>{setColumns(c=>({...c!,skip:e.target.checked}));setPreview(p=>p?{...p,selection_required:true}:p)}}/>第一列是欄位標題</label></fieldset>}
   <div className="form-actions"><button disabled={busy||!text.trim()||!groupIDs.length} onClick={check}>{busy?'處理中…':'預覽比對結果'}</button></div>
   {error&&<p role="alert" className="notice error">{error}</p>}{result&&<p role="status" className="notice">{result}</p>}
   {preview&&!preview.selection_required&&<section aria-label="匯入預覽"><h3>預覽 {preview.items.length} 列 · 已選 {unique.length} 檔</h3><p className="muted">有多個候選或欄位衝突時，請手動選擇；未確認的項目可先略過。</p><div className="watch-import-rows">{preview.items.map(r=>{const c=choices[r.line];return <div className="watch-import-row" key={r.line}>
    <label className="watch-import-check"><input aria-label={`加入第${r.line}列`} type="checkbox" checked={checked[r.line]||false} disabled={busy||!c||c.watched} onChange={e=>setChecked(v=>({...v,[r.line]:e.target.checked}))}/><span>第 {r.line} 列</span></label>
    <div className="watch-import-input"><small>原始內容</small><span>{r.input}</span></div>
    <div>{r.candidates.length>0&&!r.match?<select aria-label={`第${r.line}列股票候選`} value={c?.symbol||''} disabled={busy} onChange={e=>{const candidate=r.candidates.find(x=>x.symbol===e.target.value);setChoices(v=>{const next={...v};if(candidate)next[r.line]=candidate;else delete next[r.line];return next});setChecked(v=>({...v,[r.line]:!!candidate&&!candidate.watched}))}}><option value="">請選擇正確股票</option>{r.candidates.map(x=><option key={x.symbol} value={x.symbol}>{x.symbol} {x.name} · {labels[x.market]||'市場待確認'}{x.trading_status!=='active'?' · '+(tradingNames[x.trading_status]||'交易狀態待確認'):''}</option>)}</select>:c?<strong>{c.symbol} {c.name}</strong>:<span className="muted">請修正原始內容後重新預覽</span>}
     {c&&<small className="watch-import-meta">{labels[c.market]||'市場待確認'} · {c.kind==='etf'?'ETF':'股票'} · {tradingNames[c.trading_status]||'交易狀態待確認'}{c.watched?' · 已在目標群組':''}</small>}</div>
    <span className="watch-import-status">{c&&!r.match?'已手動確認':statusNames[r.status]}</span>
   </div>})}</div></section>}
  </div><footer><span>確認後只加入已勾選的股票。</span><button disabled={busy} onClick={onClose}>關閉</button><button className="primary" disabled={busy||!groupIDs.length||!unique.length||preview?.selection_required} onClick={commit}>確認加入 {unique.length} 檔</button></footer>
 </dialog>
}
