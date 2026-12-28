import {useEffect,useRef,useState,type ReactNode} from 'react'
import {scopes,type AIPlugin,type AIScope} from '../ai-connections'
import {wayRows,wayWords,type GuidePicture} from '../ai-guides'
import {exampleGroups,needText,type AIExample} from '../ai-examples'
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

/** Copies a text; without the clipboard (an address that is not https) it is selected to be
 *  copied by hand. What the button says then. */
async function copyText(value:string,shown:HTMLElement|null) {
  try {await navigator.clipboard.writeText(value);return '已複製'}
  catch {
    if (shown) {const range=document.createRange();range.selectNodeContents(shown);const s=getSelection();s?.removeAllRanges();s?.addRange(range)}
    return '請按 Ctrl＋C'
  }
}

/** Text to paste somewhere else, with its button. */
export function CopyText({label,value,block=false,secret=false}:{label:string;value:string;block?:boolean;secret?:boolean}) {
  const [done,setDone]=useState(''),box=useRef<HTMLElement>(null)
  useEffect(()=>{if(!done)return;const t=setTimeout(()=>setDone(''),2500);return ()=>clearTimeout(t)},[done])
  return <div className={'ai-copy'+(block?' is-block':'')}><span>{label}</span><div><code ref={box} data-secret={secret||undefined}>{value}</code>
    <button type="button" onClick={()=>void copyText(value,box.current).then(setDone)} aria-label={'複製'+label}>{done||'複製'}</button></div></div>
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

/** Something to say to an AI, with its button to copy it. */
function Example({x}:{x:AIExample}) {
  const [done,setDone]=useState(''),box=useRef<HTMLQuoteElement>(null)
  useEffect(()=>{if(!done)return;const t=setTimeout(()=>setDone(''),2500);return ()=>clearTimeout(t)},[done])
  return <li className="ai-example"><h4>{x.name}</h4><blockquote ref={box}>{x.say}</blockquote><p>你會拿到：{x.get}</p>
    <div><small>{needText[x.needs]}</small><button type="button" aria-label={'複製：'+x.name} onClick={()=>void copyText(x.say,box.current).then(setDone)}>{done||'複製'}</button></div></li>
}

/** 可以請 AI 做什麼 (user, 2026-12-29): `only`, a few to begin with. */
export function Examples({only}:{only?:AIExample[]}) {
  if (only) return <ul className="ai-examples">{only.map(x=><Example key={x.name} x={x}/>)}</ul>
  return <section className="panel ai-example-panel" aria-label="可以請 AI 做什麼"><h2>接上之後，可以請 AI 做什麼？</h2>
    <p className="small-note">按「複製」貼到你的 AI，股票代號和條件換成你自己的就可以。不知道怎麼開口時，也可以直接問它：「暮盤可以幫我做什麼？」</p>
    {exampleGroups.map(g=><div key={g.id} className="ai-example-group" data-examples={g.id}><h3>{g.name}<small>{g.note}</small></h3><ul className="ai-examples">{g.items.map(x=><Example key={x.name} x={x}/>)}</ul></div>)}
    <p className="small-note">選股和回測都是用公開資料計算的研究結果。回測報酬率變高，不代表以後也會賺這麼多，所以範例會請 AI 留一段時間來驗證。這些都不是投資建議。</p></section>
}

/** What the plugin's manuals are for, each with something to say. */
export const Manuals=({plugin}:{plugin:AIPlugin})=><ul className="ai-manuals">{plugin.manuals.map(m=><li key={m.id}><b>{m.name}</b><span>{m.text}</span><small>可以說：「{m.try}」</small></li>)}</ul>

export const Problem=({title='沒有完成',children}:{title?:string;children:ReactNode})=><div className="save-problem" role="alert"><span aria-hidden>!</span><p><b>{title}</b>{children}</p></div>
