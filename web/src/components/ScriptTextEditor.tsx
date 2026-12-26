import {useEffect,useState} from 'react'
import {api,post,dateText,type Row} from '../api'
import {textMatches,type TextRule} from '../conditions'
import type {NotifyAnalysis,SeenPhrase} from '../pine-notify'
import {useResource} from './DataHooks'
import {PhrasePicker} from './PhrasePicker'
import PineCodeEditor from './PineCodeEditor'
// The Pine editor's styles live with the workspace that first used it.
import './PineWorkspace.css'
import './ScriptTextEditor.css'

type Kept = {script:string;analysis?:NotifyAnalysis|null;analysis_state:'pending'|'done'|'failed'
  seen:SeenPhrase[];seen_date:string;service:{alive:boolean;engine:boolean}}
const maxPhrases=200
const unnamed='未命名腳本'
const none:TextRule={script:'',name:'',match:'any',phrases:[]}

/** A 快速選股 condition on what a Pine script writes on the day's candle
 *  (user, 2026-12-26): which script, and which phrases are to be there. The
 *  server keeps the script and reads its phrases; the condition holds its hash. */
export default function ScriptTextEditor({value=none,onChange}:{value?:TextRule;onChange:(value:TextRule)=>void}) {
  const [scripts,setScripts]=useState<Row[]|null>(null)
  const [picking,setPicking]=useState(!value.script),[pasting,setPasting]=useState(false)
  const [source,setSource]=useState(''),[name,setName]=useState('')
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  // A script that is still being read is asked for again.
  const [settled,setSettled]=useState('')
  const kept=useResource<Kept>(value.script?'/screening-scripts/'+value.script:null,settled===value.script?0:2500)
  const script=kept.data?.script===value.script?kept.data:undefined
  useEffect(()=>{if(script&&script.analysis_state!=='pending')setSettled(script.script)},[script])
  // One pasted without a name takes the script's own title once that is read.
  const title=script?.analysis?.title
  useEffect(()=>{if(title&&value.name===unnamed)onChange({...value,name:title})},[title,value,onChange])
  useEffect(()=>{if(!picking||scripts)return;api<{items:Row[]}>('/pine-scripts').then(found=>setScripts(found.items.filter(item=>!item.import_path))).catch(()=>setScripts([]))},[picking,scripts])

  const use=async (body:{script_id:number}|{source:string},title:string)=>{
    setBusy(true);setError('')
    try {
      const found=await post('/screening-scripts',body) as Kept
      setSettled('')
      // The phrases of another script are not this one's.
      onChange({...value,script:found.script,name:title.trim()||found.analysis?.title||unnamed,phrases:found.script===value.script?value.phrases:[]})
      setPicking(false);setPasting(false);setSource('')
    } catch (e) {setError((e as Error).message)}
    finally {setBusy(false)}
  }

  return <div className="script-text">
    {!picking&&<div className="script-text-chosen"><span>腳本</span><b>{value.name||unnamed}</b>
      <button type="button" onClick={()=>setPicking(true)}>換一份腳本</button></div>}
    {picking&&<div className="script-text-pick">
      <label>從我的腳本庫選擇<select value={0} disabled={busy} onChange={e=>{const item=scripts?.find(x=>x.id===Number(e.target.value));if(item)void use({script_id:item.id},item.name)}}>
        <option value={0}>{scripts===null?'載入腳本庫…':scripts.length?'請選擇腳本…':'腳本庫還沒有腳本，請改用貼上'}</option>
        {scripts?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <button type="button" aria-expanded={pasting} onClick={()=>setPasting(!pasting)}>貼上腳本原始碼</button>
      {value.script&&<button type="button" onClick={()=>{setPicking(false);setPasting(false)}}>不換了</button>}
    </div>}
    {picking&&pasting&&<div className="script-text-paste">
      <label>腳本名稱<input value={name} maxLength={100} placeholder="例如：暮盤" onChange={e=>setName(e.target.value)}/></label>
      <PineCodeEditor label="Pine Script 原始碼" value={source} placeholder="貼上 TradingView Pine Script v6 指標原始碼" onChange={setSource}/>
      <button type="button" className="primary" disabled={busy||!source.trim()} onClick={()=>void use({source},name)}>{busy?'儲存中…':'使用這份腳本'}</button>
    </div>}
    {error&&<p className="notice error" role="alert">{error}</p>}
    {value.script&&kept.error&&<p className="notice error" role="alert">{kept.error}</p>}
    {script&&<>
      {script.analysis_state==='pending'&&<p className="loading-row" role="status"><span className="spinner"/>{script.service.engine?'正在讀取腳本會顯示的文字…':'腳本計算服務沒有回應，暫時讀不到腳本會顯示的文字；可以先用自訂關鍵字'}</p>}
      {script.analysis_state==='failed'&&<p className="notice error" role="alert">這份腳本無法編譯：{script.analysis?.error||'原因不明'}。請修正後按「換一份腳本」重新選擇。</p>}
      <label className="script-text-match">股票的 K 線上，這些文字要<select value={value.match} onChange={e=>onChange({...value,match:e.target.value as TextRule['match']})}>
        {Object.entries(textMatches).map(([id,text])=><option key={id} value={id}>{text}</option>)}</select></label>
      {value.match!=='drawn'&&<>
        <p className="small-note">文字有一行「包含」勾選的片語就算出現。已勾選 {value.phrases.length}／{maxPhrases} 個。
          {script.analysis?.dynamic&&'部分文字由數值組成，無法事先列出，可以用「自訂關鍵字」補上。'}</p>
        <PhrasePicker analysis={script.analysis} seen={script.seen} seenLabel={script.seen_date?`${dateText(script.seen_date)} `:''} value={value.phrases}
          onChange={phrases=>onChange({...value,phrases})} max={maxPhrases} label="要找的腳本文字" verb="要找的文字"/>
      </>}
    </>}
    <p className="small-note">看分析日那一根日 K 上的文字，每檔計算最近 500 根。會先判斷其他條件，只有還沒決定的股票才計算腳本；大型腳本跑全市場約 15～25 分鐘，先加上成交量等條件會快很多。</p>
  </div>
}
