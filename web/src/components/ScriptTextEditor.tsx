import {useEffect,useState} from 'react'
import {post,dateText} from '../api'
import {textMatches,type TextRule} from '../conditions'
import type {NotifyAnalysis,SeenPhrase} from '../pine-notify'
import {useResource} from './DataHooks'
import {PhrasePicker} from './PhrasePicker'
import {PineScriptPick} from './PineScriptPick'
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
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  // A script that is still being read is asked for again.
  const [settled,setSettled]=useState('')
  const kept=useResource<Kept>(value.script?'/screening-scripts/'+value.script:null,settled===value.script?0:2500)
  const script=kept.data?.script===value.script?kept.data:undefined
  useEffect(()=>{if(script&&script.analysis_state!=='pending')setSettled(script.script)},[script])
  // One pasted without a name takes the script's own title once that is read.
  const title=script?.analysis?.title
  useEffect(()=>{if(title&&value.name===unnamed)onChange({...value,name:title})},[title,value,onChange])

  const use=async (body:{script_id:number}|{source:string},title:string)=>{
    setBusy(true);setError('')
    try {
      const found=await post('/screening-scripts',body) as Kept
      setSettled('')
      // The phrases of another script are not this one's.
      onChange({...value,script:found.script,name:title.trim()||found.analysis?.title||unnamed,phrases:found.script===value.script?value.phrases:[]})
      return true
    } catch (e) {setError((e as Error).message);return false}
    finally {setBusy(false)}
  }

  return <div className="script-text">
    <PineScriptPick name={value.script?value.name||unnamed:undefined} busy={busy} onLibrary={(id,name)=>use({script_id:id},name)} onPaste={(source,name)=>use({source},name)}/>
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
