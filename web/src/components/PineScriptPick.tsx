import {useEffect,useState} from 'react'
import {api,type Row} from '../api'
import PineCodeEditor from './PineCodeEditor'
// The Pine editor's styles live with the workspace that first used it.
import './PineWorkspace.css'
import './ScriptTextEditor.css'

/** Which Pine script a setting is about: one of the member's library, or one
 *  pasted. One part for a 快速選股's 腳本文字 and the stock page's K線標籤. */
export function PineScriptPick({name,busy,onLibrary,onPaste}:{
  /** The script chosen already, or undefined. */
  name?:string;busy:boolean
  /** Both say whether the script is used: the choice stays open until it is. */
  onLibrary:(id:number,name:string) => Promise<boolean>;onPaste:(source:string,name:string) => Promise<boolean>
}) {
  const [scripts,setScripts]=useState<Row[]|null>(null)
  const [changing,setChanging]=useState(false),[pasting,setPasting]=useState(false)
  const [source,setSource]=useState(''),[title,setTitle]=useState('')
  const picking=changing||name===undefined
  useEffect(()=>{if(!picking||scripts)return;api<{items:Row[]}>('/pine-scripts').then(found=>setScripts(found.items.filter(item=>!item.import_path))).catch(()=>setScripts([]))},[picking,scripts])
  const use=async(chosen:Promise<boolean>)=>{if(await chosen){setChanging(false);setPasting(false);setSource('');setTitle('')}}
  if(!picking)return <div className="script-text-chosen"><span>腳本</span><b>{name}</b>
    <button type="button" onClick={()=>setChanging(true)}>換一份腳本</button></div>
  return <>
    <div className="script-text-pick">
      <label>從我的腳本庫選擇<select value={0} disabled={busy} onChange={e=>{const item=scripts?.find(x=>x.id===Number(e.target.value));if(item)void use(onLibrary(item.id,item.name))}}>
        <option value={0}>{scripts===null?'載入腳本庫…':scripts.length?'請選擇腳本…':'腳本庫還沒有腳本，請改用貼上'}</option>
        {scripts?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <button type="button" aria-expanded={pasting} onClick={()=>setPasting(!pasting)}>貼上腳本原始碼</button>
      {name!==undefined&&<button type="button" onClick={()=>{setChanging(false);setPasting(false)}}>不換了</button>}
    </div>
    {pasting&&<div className="script-text-paste">
      <label>腳本名稱<input value={title} maxLength={100} placeholder="例如：暮盤" onChange={e=>setTitle(e.target.value)}/></label>
      <PineCodeEditor label="Pine Script 原始碼" value={source} placeholder="貼上 TradingView Pine Script v6 指標原始碼" onChange={setSource}/>
      <button type="button" className="primary" disabled={busy||!source.trim()} onClick={()=>void use(onPaste(source,title))}>{busy?'儲存中…':'使用這份腳本'}</button>
    </div>}
  </>
}
