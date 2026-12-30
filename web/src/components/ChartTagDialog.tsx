import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {api,post,type Row} from '../api'
import {freeColor,newTag,seenLines,tagColorNames,tagColors,tagProblem,tagTimeframes,type ChartTag,type TagColor,type TagDraft} from '../chart-tags'
import type {NotifyAnalysis} from '../pine-notify'
import {timeframeName,useTagSettings,type TagRun} from './ChartTags'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {PhrasePicker} from './PhrasePicker'
import {PineScriptPick} from './PineScriptPick'
import {SaveProblem} from './SaveProblem'

type Read = {script:string;analysis?:NotifyAnalysis|null;analysis_state:'pending'|'done'|'failed';service:{alive:boolean;engine:boolean}}
const maxPhrases = 200
const draftOf = ({name,script_id,source,match,phrases,color,timeframes,enabled}:ChartTag):TagDraft => ({name,script_id,source,match,phrases,color,timeframes,enabled})

/** The settings of the K線標籤: up to five, each a script and which of its texts to show. */
export default function ChartTagDialog({run,onClose}:{run:TagRun;onClose:()=>void}) {
  const {items:known,limit,reload,setTrial}=useTagSettings(),items=known??[]
  const ref=useRef<HTMLDialogElement>(null)
  // The tag on the right: its id, or 0 for a new one.
  const [id,setId]=useState(()=>(items.find(tag=>tag.timeframes.includes(run.timeframe))??items[0])?.id??0)
  const saved=items.find(tag=>tag.id===id)
  const fresh=()=>newTag(freeColor(items),run.timeframe)
  const [draft,setDraft]=useState<TagDraft>(()=>saved?draftOf(saved):fresh()),[began,setBegan]=useState(draft)
  const [scriptName,setScriptName]=useState('')
  const [read,setRead]=useState<{source:string;script:string}|null>(null),[reading,setReading]=useState('')
  const [busy,setBusy]=useState(false),[tried,setTried]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const [ask,confirmation]=useConfirm()
  const changed=JSON.stringify(draft)!==JSON.stringify(began),problem=tagProblem(draft)
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();return()=>dialog.close()},[])
  // The chart behind calculates the script on screen: what it writes on this stock is offered to pick from.
  useEffect(()=>{setTrial(draft.source);return()=>setTrial('')},[draft.source,setTrial])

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
      const body={...draft,source:draft.script_id!==null||saved&&saved.source===draft.source?'':draft.source}
      const result=await post(saved?'/chart-tags/'+saved.id:'/chart-tags',body,saved?'PUT':'POST') as ChartTag
      await reload()
      show(result);setNotice('已儲存，圖上會照新的設定顯示。')
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  async function remove(){
    if(!saved||!await ask({title:`刪除「${saved.name}」？`,message:'只刪除這組標籤的設定，不會刪除腳本庫裡的腳本。',confirm:'刪除',danger:true}))return
    setBusy(true);setError('')
    try{await api('/chart-tags/'+saved.id,{method:'DELETE'});await reload();show(items.find(tag=>tag.id!==saved.id))}
    catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }

  const texts=draft.source?run.texts(draft.source):undefined,failure=draft.source?run.errors.get(draft.source):undefined
  const seen=texts?seenLines(texts):[],waiting=!!draft.source&&run.busy(draft.source)&&!texts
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
        <section data-field="tag-script" className="script-text"><h3>腳本</h3>
          <PineScriptPick key={id} name={draft.source?scriptName||title||(draft.script_id!==null?'腳本庫的腳本':'貼上的腳本'):undefined} busy={busy}
            onLibrary={fromLibrary} onPaste={async(source,name)=>use(source,null,name.trim())}/>
          <p className="small-note">{draft.source?draft.script_id!==null?'這份腳本來自你的腳本庫，在腳本庫修改後，這裡會跟著更新。':'這份是貼上的腳本，之後要改內容請重新貼上。':'只接受第 6 版（//@version=6）的指標腳本。腳本在你的瀏覽器裡計算，不會改動任何設定。'}</p>
          {saved?.problem&&saved.source===draft.source&&<p className="notice error" role="alert">{saved.problem}，請換一份腳本。</p>}
          {reading&&<p className="notice error" role="alert">{reading}</p>}
          {analysis?.analysis_state==='failed'&&<p className="notice error" role="alert">這份腳本無法編譯：{analysis.analysis?.error||'原因不明'}。</p>}
        </section>
        <label data-field="tag-name">標籤名稱<input value={draft.name} maxLength={40} placeholder="例如：墓盤買點" onChange={e=>change({name:e.target.value})}/></label>
        <section data-field="tag-phrases" className="script-text"><h3>要顯示的標籤</h3>
          <div className="chart-tag-match" role="radiogroup" aria-label="要顯示哪些標籤">
            {([['any','只顯示含有勾選文字的那一行'],['drawn','全部標籤都顯示（每個標籤取第一行）']] as const).map(([value,text])=><label key={value} className="checkbox">
              <input type="radio" name="chart-tag-match" checked={draft.match===value} onChange={()=>change({match:value})}/>{text}</label>)}
          </div>
          {draft.source&&<p className={failure?'notice error':'small-note'} role="status">{failure?`在這檔股票的 ${frame} 執行時發生錯誤：${failure}`
            :waiting?<><span className="spinner"/> 正在用這檔股票的 {frame} 計算，大型腳本要十幾秒…</>
            :texts?`這檔股票的 ${frame} 上共有 ${texts.length} 個標籤${texts.length?'':'；可以換一檔股票看看，或直接用自訂關鍵字'}。`:''}</p>}
          {draft.match==='any'&&draft.source&&<PhrasePicker analysis={analysis?.analysis} seen={seen} seenLabel="這檔股票" unit="根" value={draft.phrases}
            onChange={phrases=>change({phrases})} max={maxPhrases} label="要找的標籤文字" verb="要找的文字"/>}
        </section>
        <fieldset className="chart-tag-colors"><legend>顏色</legend>{(Object.entries(tagColorNames) as [TagColor,string][]).map(([value,name])=><label key={value} title={name+'色'}>
          <input type="radio" name="chart-tag-color" checked={draft.color===value} onChange={()=>change({color:value})}/><i style={{backgroundColor:tagColors[value]}}/><span>{name}</span></label>)}</fieldset>
        <fieldset data-field="tag-timeframes" className="chart-tag-frames"><legend>用在哪些 K 線</legend>{tagTimeframes.map(([value,name])=><label key={value} className="checkbox">
          <input type="checkbox" checked={draft.timeframes.includes(value)} onChange={e=>change({timeframes:tagTimeframes.map(([v])=>v).filter(v=>v===value?e.target.checked:draft.timeframes.includes(v))})}/>{name}</label>)}</fieldset>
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
