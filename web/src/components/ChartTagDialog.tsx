import {useEffect,useMemo,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {api,post,dateText,type Row} from '../api'
import {freeColor,newTag,scriptOrigin,screenOrigin,seenLines,selectedWord,tagColorNames,tagColors,tagProblem,tagTimeframes,unusableScreen,type ChartTag,type TagColor,type TagDraft,type TagKind} from '../chart-tags'
import type {NotifyAnalysis} from '../pine-notify'
import {timeframeName,useTagSettings,type TagRun} from './ChartTags'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {PhrasePicker} from './PhrasePicker'
import {PineScriptPick} from './PineScriptPick'
import {SaveProblem} from './SaveProblem'

type Read = {script:string;analysis?:NotifyAnalysis|null;analysis_state:'pending'|'done'|'failed';service:{alive:boolean;engine:boolean}}
const maxPhrases = 200
const draftOf = ({kind,name,screener_id,script_id,source,match,phrases,color,timeframes,enabled}:ChartTag):TagDraft => ({kind,name,screener_id,script_id,source,match,phrases,color,timeframes,enabled})
const kinds:[TagKind,string,string][] = [['script','Pine 腳本','標出腳本寫在 K 線上的特定文字'],['screener','快速選股',`被選中的日子標「${selectedWord}」`]]

/** The settings of the K線標籤: up to five, each a script and which of its texts to show,
 *  or a 快速選股 template whose days are shown. */
export default function ChartTagDialog({run,onClose}:{run:TagRun;onClose:()=>void}) {
  const {items:known,limit,reload,setTrial}=useTagSettings(),items=known??[]
  const ref=useRef<HTMLDialogElement>(null)
  // The tag on the right: its id, or 0 for a new one.
  const [id,setId]=useState(()=>(items.find(tag=>tag.timeframes.includes(run.timeframe))??items[0])?.id??0)
  const saved=items.find(tag=>tag.id===id)
  const fresh=(kind:TagKind='script')=>newTag(freeColor(items),run.timeframe,kind)
  const [draft,setDraft]=useState<TagDraft>(()=>saved?draftOf(saved):fresh()),[began,setBegan]=useState(draft)
  const [scriptName,setScriptName]=useState('')
  const [read,setRead]=useState<{source:string;script:string}|null>(null),[reading,setReading]=useState('')
  const [busy,setBusy]=useState(false),[tried,setTried]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const [ask,confirmation]=useConfirm()
  const changed=JSON.stringify(draft)!==JSON.stringify(began),problem=tagProblem(draft)
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();return()=>dialog.close()},[])
  // The templates, once one is to be picked.
  const templates=useResource<{items:Row[]}>(draft.kind==='screener'?'/screeners':null)
  const template=templates.data?.items.find(item=>item.id===draft.screener_id)
  const screen=useMemo(()=>template&&!unusableScreen(template.definition)?screenOrigin({id:template.id,version:template.updated_at,name:template.name}):undefined,[template?.id,template?.updated_at])
  // The chart behind works out what is on screen: what it says of this stock is offered to pick from.
  useEffect(()=>{setTrial(draft.kind==='screener'?screen??null:draft.source?scriptOrigin(draft.source):null);return()=>setTrial(null)},[draft.kind,draft.source,screen,setTrial])

  // The texts the script can write, read from its source by the server.
  useEffect(()=>{
    const source=draft.source
    if(!source){setReading('');return}
    let over=false
    setReading('')
    post('/screening-scripts',{source}).then(found=>{if(!over)setRead({source,script:(found as Read).script})},e=>{if(!over)setReading((e as Error).message)})
    return()=>{over=true}
  },[draft.source])
  const script=read?.source===draft.source?read.script:''
  const [settled,setSettled]=useState('')
  const kept=useResource<Read>(script?'/screening-scripts/'+script:null,settled===script?0:2500)
  const analysis=kept.data?.script===script?kept.data:undefined
  useEffect(()=>{if(analysis&&analysis.analysis_state!=='pending')setSettled(analysis.script)},[analysis])
  const title=analysis?.analysis?.title
  useEffect(()=>{if(title&&draft.source&&!draft.name)setDraft(old=>old.name?old:{...old,name:title.slice(0,40)})},[title,draft.source,draft.name])

  const change=(next:Partial<TagDraft>)=>{setDraft(old=>({...old,...next}));setNotice('');setError('')}
  const leave=async()=>!changed||await ask({title:'放棄還沒儲存的修改？',message:'這組標籤的修改還沒有儲存。',confirm:'放棄修改',danger:true})
  const show=(tag:ChartTag|undefined)=>{const next=tag?draftOf(tag):fresh();setId(tag?.id??0);setDraft(next);setBegan(next);setScriptName('');setTried(false);setError('');setNotice('')}
  const pick=async(tag:ChartTag|undefined)=>{if((tag?.id??0)!==id||!tag&&changed){if(await leave())show(tag)}}
  // Of a new one; what was filled in of the other kind says nothing here.
  const turnTo=(kind:TagKind)=>{if(kind===draft.kind)return;const next={...fresh(kind),color:draft.color};setDraft(next);setBegan(next);setScriptName('');setTried(false);setError('');setNotice('')}
  const close=async()=>{if(!busy&&await leave())onClose()}
  // The phrases of another script are not this one's.
  const use=(source:string,script_id:number|null,name:string)=>{
    setScriptName(name)
    change({source,script_id,phrases:source===draft.source?draft.phrases:[],name:draft.name||name.slice(0,40)})
    return true
  }
  const fromLibrary=async(script_id:number,name:string)=>{
    try{return use((await api<{source:string}>('/pine-scripts/'+script_id)).source,script_id,name)}
    catch(e){setError((e as Error).message);return false}
  }
  async function save(){
    setTried(true);setError('');setNotice('')
    if(problem)return
    setBusy(true)
    try{
      // A script of the library, or the one it has, is the server's to read.
      const body={...draft,source:draft.kind==='screener'||draft.script_id!==null||saved&&saved.source===draft.source?'':draft.source}
      const result=await post(saved?'/chart-tags/'+saved.id:'/chart-tags',body,saved?'PUT':'POST') as ChartTag
      await reload()
      show(result);setNotice('已儲存，圖上會照新的設定顯示。')
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  async function remove(){
    if(!saved||!await ask({title:`刪除「${saved.name}」？`,message:saved.kind==='screener'?'只刪除這組標籤的設定，不會刪除選股範本。':'只刪除這組標籤的設定，不會刪除腳本庫裡的腳本。',confirm:'刪除',danger:true}))return
    setBusy(true);setError('')
    try{await api('/chart-tags/'+saved.id,{method:'DELETE'});await reload();show(items.find(tag=>tag.id!==saved.id))}
    catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }

  const origin=draft.kind==='screener'?screen?.key:draft.source||undefined
  const texts=origin?run.texts(origin):undefined,failure=origin?run.errors.get(origin):undefined
  const seen=draft.kind==='script'&&texts?seenLines(texts):[],waiting=!!origin&&run.busy(origin)&&!texts
  const frame=timeframeName(run.timeframe)
  return createPortal(<dialog ref={ref} className="chart-tag-dialog" aria-labelledby="chart-tag-title"
    // The stock page behind closes on Esc too: it is this dialog's here.
    onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();if(!e.nativeEvent.isComposing)void close()}}}
    onCancel={e=>{e.preventDefault();void close()}} onClick={e=>e.stopPropagation()}>
    <header><h2 id="chart-tag-title">K線標籤</h2><button type="button" disabled={busy} onClick={()=>void close()}>關閉</button></header>
    <div className="chart-tag-body">
      <nav aria-label="標籤清單">
        {items.map(tag=><button key={tag.id} type="button" aria-current={tag.id===id||undefined} className={tag.id===id?'selected':''} onClick={()=>void pick(tag)}>
          <i style={{backgroundColor:tagColors[tag.color]}}/><span>{tag.name}</span>{!tag.enabled&&<small>已關閉</small>}{tag.problem&&<small className="down-soft">要換腳本</small>}</button>)}
        {items.length<limit?<button type="button" aria-current={id===0||undefined} className={id===0?'selected':''} onClick={()=>void pick(undefined)}>＋ 新增一組</button>
          :<p className="small-note">最多 {limit} 組</p>}
      </nav>
      <div className="chart-tag-form">
        {!saved&&<div className="chart-tag-kinds" role="radiogroup" aria-label="標籤來源">{kinds.map(([kind,name,note])=><label key={kind} className={draft.kind===kind?'selected':''}>
          <input type="radio" name="chart-tag-kind" checked={draft.kind===kind} onChange={()=>turnTo(kind)}/><b>{name}</b><small>{note}</small></label>)}</div>}
        {draft.kind==='screener'&&<section data-field="tag-screener"><h3>選股範本</h3>
          <label>從我的快速選股範本選擇<select value={draft.screener_id??0} disabled={busy||!templates.data} onChange={e=>{const item=templates.data?.items.find(x=>x.id===Number(e.target.value));if(item)change({screener_id:item.id,name:draft.name&&draft.name!==template?.name.slice(0,40)?draft.name:item.name.slice(0,40)})}}>
            <option value={0} disabled>{!templates.data?'載入選股範本…':templates.data.items.length?'請選擇範本…':'還沒有選股範本，請先到「快速選股」新增'}</option>
            {templates.data?.items.map(item=>{const reason=unusableScreen(item.definition);return <option key={item.id} value={item.id} disabled={!!reason}>{item.name}{reason?`（${reason}）`:''}</option>})}
          </select></label>
          {templates.error&&<p className="notice error" role="alert">選股範本讀取失敗：{templates.error}</p>}
          {saved?.problem&&saved.screener_id===draft.screener_id&&<p className="notice error" role="alert">{saved.problem}。</p>}
          {origin&&<p className={failure?'notice error':'small-note'} role="status">{failure?`這檔股票算不出選中的日子：${failure}`
            :run.timeframe!=='1D'?'選中的日子只標在日 K 上，切到日 K 就看得到。'
            :waiting?<><span className="spinner"/> 正在算這檔股票被選中的日子…</>
            :texts?`這檔股票共有 ${texts.length} 天被選中${texts.length?`，最近一次是 ${dateText(new Date(texts[texts.length-1].time+8*3_600_000).toISOString().slice(0,10))}`:''}${run.busy(origin)?'，還在算更早的…':'。'}`:''}</p>}
          <p className="small-note">結果和「快速選股」頁相同：條件、市場、股本級距與自選股都算進去。今天要等收盤後的正式資料進來才會標。範本修改後，這裡會跟著更新。</p>
        </section>}
        {draft.kind==='script'&&<section data-field="tag-script" className="script-text"><h3>腳本</h3>
          <PineScriptPick key={id} name={draft.source?scriptName||title||(draft.script_id!==null?'腳本庫的腳本':'貼上的腳本'):undefined} busy={busy}
            onLibrary={fromLibrary} onPaste={async(source,name)=>use(source,null,name.trim())}/>
          <p className="small-note">{draft.source?draft.script_id!==null?'這份腳本來自你的腳本庫，在腳本庫修改後，這裡會跟著更新。':'這份是貼上的腳本，之後要改內容請重新貼上。':'只接受第 6 版（//@version=6）的指標腳本。腳本在你的瀏覽器裡計算，不會改動任何設定。'}</p>
          {saved?.problem&&saved.source===draft.source&&<p className="notice error" role="alert">{saved.problem}，請換一份腳本。</p>}
          {reading&&<p className="notice error" role="alert">{reading}</p>}
          {analysis?.analysis_state==='failed'&&<p className="notice error" role="alert">這份腳本無法編譯：{analysis.analysis?.error||'原因不明'}。</p>}
        </section>}
        <label data-field="tag-name">標籤名稱<input value={draft.name} maxLength={40} placeholder="例如：墓盤買點" onChange={e=>change({name:e.target.value})}/></label>
        {draft.kind==='script'&&<section data-field="tag-phrases" className="script-text"><h3>要顯示的標籤</h3>
          <div className="chart-tag-match" role="radiogroup" aria-label="要顯示哪些標籤">
            {([['any','只顯示含有勾選文字的那一行'],['drawn','全部標籤都顯示（每個標籤取第一行）']] as const).map(([value,text])=><label key={value} className="checkbox">
              <input type="radio" name="chart-tag-match" checked={draft.match===value} onChange={()=>change({match:value})}/>{text}</label>)}
          </div>
          {draft.source&&<p className={failure?'notice error':'small-note'} role="status">{failure?`在這檔股票的 ${frame} 執行時發生錯誤：${failure}`
            :waiting?<><span className="spinner"/> 正在用這檔股票的 {frame} 計算，大型腳本要十幾秒…</>
            :texts?`這檔股票的 ${frame} 上共有 ${texts.length} 個標籤${texts.length?'':'；可以換一檔股票看看，或直接用自訂關鍵字'}。`:''}</p>}
          {draft.match==='any'&&draft.source&&<PhrasePicker analysis={analysis?.analysis} seen={seen} seenLabel="這檔股票" unit="根" value={draft.phrases}
            onChange={phrases=>change({phrases})} max={maxPhrases} label="要找的標籤文字" verb="要找的文字"/>}
        </section>}
        <fieldset className="chart-tag-colors"><legend>顏色</legend>{(Object.entries(tagColorNames) as [TagColor,string][]).map(([value,name])=><label key={value} title={name+'色'}>
          <input type="radio" name="chart-tag-color" checked={draft.color===value} onChange={()=>change({color:value})}/><i style={{backgroundColor:tagColors[value]}}/><span>{name}</span></label>)}</fieldset>
        {draft.kind==='script'&&<fieldset data-field="tag-timeframes" className="chart-tag-frames"><legend>用在哪些 K 線</legend>{tagTimeframes.map(([value,name])=><label key={value} className="checkbox">
          <input type="checkbox" checked={draft.timeframes.includes(value)} onChange={e=>change({timeframes:tagTimeframes.map(([v])=>v).filter(v=>v===value?e.target.checked:draft.timeframes.includes(v))})}/>{name}</label>)}</fieldset>}
        <label className="checkbox"><input type="checkbox" checked={draft.enabled} onChange={e=>change({enabled:e.target.checked})}/>顯示這組標籤</label>
      </div>
    </div>
    <footer>
      {tried&&problem&&<SaveProblem {...problem}/>}
      {error&&<p className="notice error" role="alert">{error}</p>}
      {notice&&!changed&&<p className="chart-tag-saved" role="status">{notice}</p>}
      <div>{saved&&<button type="button" className="danger" disabled={busy} onClick={()=>void remove()}>刪除這組</button>}<span className="spacer"/>
        <button type="button" className="primary" disabled={busy||!changed&&!!saved} onClick={()=>void save()}>{busy?'處理中…':'儲存'}</button></div>
    </footer>
    {confirmation}
  </dialog>,document.body)
}
