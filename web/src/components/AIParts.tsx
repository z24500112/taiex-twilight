import {useEffect,useRef,useState,type ReactNode} from 'react'
import {scopes,type AIPlugin,type AIScope} from '../ai-connections'
import {wayRows,wayWords,type GuidePicture} from '../ai-guides'
import './AI.css'

const marks:Record<string,string>={claude:'Cl','claude-code':'>_',chatgpt:'GP',gemini:'Gm',antigravity:'Ag',grok:'Gk',muse:'Mu',local:'地',other:'AI'}
/** A plain mark of our own for each AI: the services' logos are theirs. */
export const AIMark=({software}:{software:string})=><span className="ai-mark" aria-hidden>{marks[software]??'AI'}</span>

/** What an AI may do; 查詢 is always part of it, 管理狀態 an administrator's alone. */
export function ScopeChoices({value,onChange,admin,disabled=false,legend='要讓它做什麼'}:{value:AIScope[];onChange:(v:AIScope[])=>void;admin:boolean;disabled?:boolean;legend?:string}) {
  return <fieldset className="ai-scopes" disabled={disabled}><legend>{legend}</legend>
    {scopes.filter(s=>s.id!=='admin'||admin).map(s=><label key={s.id} className="ai-scope">
      <input type="checkbox" checked={s.id==='read'||value.includes(s.id)} disabled={s.id==='read'} onChange={e=>onChange(e.target.checked?[...value,s.id]:value.filter(v=>v!==s.id))}/>
      <b>{s.name}{s.id==='read'&&'（必要）'}</b><small>{s.text}</small></label>)}
  </fieldset>
}

/** Text to paste somewhere else, with its button. */
export function CopyText({label,value,block=false,secret=false}:{label:string;value:string;block?:boolean;secret?:boolean}) {
  const [done,setDone]=useState(''),box=useRef<HTMLElement>(null)
  useEffect(()=>{if(!done)return;const t=setTimeout(()=>setDone(''),2500);return ()=>clearTimeout(t)},[done])
  async function copy() {
    try {await navigator.clipboard.writeText(value);setDone('已複製')}
    catch {
      // Without the clipboard (an address that is not https), the text is selected to be copied by hand.
      const range=document.createRange();range.selectNodeContents(box.current!);const s=getSelection();s?.removeAllRanges();s?.addRange(range);setDone('請按 Ctrl＋C')
    }
  }
  return <div className={'ai-copy'+(block?' is-block':'')}><span>{label}</span><div><code ref={box} data-secret={secret||undefined}>{value}</code>
    <button type="button" onClick={()=>void copy()} aria-label={'複製'+label}>{done||'複製'}</button></div></div>
}

export function Picture({title,rows}:GuidePicture) {
  return <figure className="ai-picture" aria-label={'示意圖：'+title}><figcaption>{title}</figcaption><div>{rows.map((r,i)=>
    <span key={i} className={'is-'+r.kind+(r.focus?' is-focus':'')}>{r.kind==='field'?<><small>{r.label}</small>{r.value}</>:r.label}</span>)}</div></figure>
}

/** 外掛程式 and MCP in plain words and side by side (user, 2026-12-29). */
export function WaysCompared({level=2}:{level?:2|3}) {
  const Title=level===2?'h2':'h3'
  return <div className="ai-ways"><Title>外掛程式和 MCP，差在哪裡？</Title>
    <p>{wayWords.mcp}</p><p>{wayWords.plugin}</p><p><b>{wayWords.choose}</b></p>
    <table><thead><tr><td/><th scope="col">外掛程式</th><th scope="col">MCP</th></tr></thead>
      <tbody>{wayRows.map(r=><tr key={r.name}><th scope="row">{r.name}</th><td data-way="外掛程式">{r.plugin}</td><td data-way="MCP">{r.mcp}</td></tr>)}</tbody></table></div>
}

/** What the plugin's manuals are for, each with something to say. */
export const Manuals=({plugin}:{plugin:AIPlugin})=><ul className="ai-manuals">{plugin.manuals.map(m=><li key={m.id}><b>{m.name}</b><span>{m.text}</span><small>可以說：「{m.try}」</small></li>)}</ul>

export const Problem=({title='沒有完成',children}:{title?:string;children:ReactNode})=><div className="save-problem" role="alert"><span aria-hidden>!</span><p><b>{title}</b>{children}</p></div>
