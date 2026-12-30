import {useEffect,useRef,useState} from 'react'
import {api,post,dateText} from '../api'
import {isLive,type AIConnection,type AIConnections,type AIScope} from '../ai-connections'
import {firstExamples} from '../ai-examples'
import {guides,troubles,type Guide,type Way} from '../ai-guides'
import {AIMark,CopyText,Examples,Manuals,Picture,Problem,ScopeChoices,WaysCompared} from './AIParts'

type Made = {id:number;key:string;expires_at:string}
const names=['選 AI','選接法','照著做','確認接上']

/** 安裝導覽 (user, 2026-12-28): which AI, what it may do, the steps in that AI
 *  one by one, and then the page itself sees it come in. */
export function AIGuide({data,admin,onChange,onClose}:{data:AIConnections;admin:boolean;onChange:()=>Promise<void>;onClose?:()=>void}) {
  const [step,setStep]=useState(0),[guide,setGuide]=useState<Guide|null>(null)
  const [made,setMade]=useState<Made|null>(null),[near,setNear]=useState(false),[way,setWay]=useState<Way>('mcp')
  const top=useRef<HTMLElement>(null)
  // What was connected before the guide began: one more is the one just made.
  const before=useRef(new Set(data.items.map(c=>c.id)))
  const go=(n:number)=>{setStep(n);top.current?.scrollIntoView({block:'nearest'})}
  const pick=(g:Guide)=>{setGuide(g);setMade(null);before.current=new Set(data.items.map(c=>c.id));setWay('mcp');go(g.by==='key'||g.plugin?1:2)}
  const url=near?data.here:data.url,plugin=way==='plugin'?guide?.plugin:undefined,does=plugin??guide
  const there=data.items.filter(c=>isLive(c)&&c.kind==='login'&&c.software===guide?.id)
  return <section ref={top} className="panel ai-guide" aria-label="安裝導覽">
    <div className="ai-guide-head"><h2>{guide?`接上 ${guide.name}`:'接上新的 AI'}</h2>{onClose&&<button onClick={onClose}>關閉導覽</button>}</div>
    <ol className="ai-steps-bar" aria-label="進度">{names.map((name,i)=><li key={name} className={i<step?'done':''} aria-current={i===step?'step':undefined}>{i+1}．{i===1&&guide?.by==='key'?'產生金鑰':name}</li>)}</ol>
    {step===0&&<Choose onPick={pick}/>}
    {step===1&&guide?.plugin&&<ChooseWay guide={guide} data={data} onBack={()=>go(0)} onPick={w=>{setWay(w);go(2)}}/>}
    {step===1&&guide?.by==='key'&&<Prepare guide={guide} admin={admin} data={data} near={near} onNear={setNear} made={made} onMade={async m=>{setMade(m);await onChange()}} onBack={()=>go(0)} onNext={()=>go(2)}/>}
    {step===2&&guide&&does&&<>
      {guide.plugin&&<p className="ai-way-now">接法：<b>{plugin?'外掛程式':'MCP'}</b><button type="button" className="link" onClick={()=>setWay(plugin?'mcp':'plugin')}>改用{plugin?' MCP':'外掛程式'}</button></p>}
      {plugin&&!!there.length&&<div className="notice"><p><b>你之前已經接上 {guide.name}。</b>{plugin.twice}</p></div>}
      <ol className="ai-do">{does.steps.map((s,i)=>{
        const c={url,key:made?.key??'',plugin:data.plugin}
        return <li key={i}><span className="ai-number" aria-hidden>{i+1}</span><div className="ai-step-body"><p>{s.text}</p>
          {s.detail&&<p className="small-note">{s.detail}</p>}
          {s.link&&<a href={s.link.url} target="_blank" rel="noreferrer">{s.link.label} ↗</a>}
          {s.download&&<a className="button-link primary" href={data.plugin.files[s.download]} download>下載外掛程式（{data.plugin.version} 版）</a>}
          {s.copy?.map(x=><CopyText key={x.label} label={x.label} value={x.value(c)} block={x.block}/>)}
          {s.picture&&<Picture {...s.picture(c)}/>}</div></li>})}</ol>
      {does.notes?.map(n=><p key={n} className="small-note">{n}</p>)}
      {plugin&&<div className="ai-renew"><p className="small-note">{plugin.renew}</p>{plugin.renewCopy?.map((line,i)=><CopyText key={line} label={'更新指令第 '+(i+1)+' 行'} value={line} block/>)}</div>}
      <p className="small-note">示意圖只標出要按的地方；畫面可能和你看到的略有不同。</p>
      <div className="ai-foot"><button onClick={()=>go(guide.by==='key'||guide.plugin?1:0)}>上一步</button><button className="primary" onClick={()=>go(3)}>做完了，確認有沒有接上</button></div></>}
    {step===3&&guide&&<Wait guide={guide} way={way} data={data} before={before.current} keyID={made?.id} onChange={onChange} onBack={()=>go(2)} onDone={()=>{setGuide(null);setMade(null);go(0);onClose?.()}}/>}
  </section>
}

function Choose({onPick}:{onPick:(g:Guide)=>void}) {
  return <><p className="small-note">選你平常用的 AI。接上之後，直接用說的就能查股票、建選股、跑回測。</p>
    <div className="ai-choices">{guides.map(g=><button key={g.id} type="button" className="ai-choice" data-guide={g.id} onClick={()=>onPick(g)}>
      <AIMark software={g.id}/><span><b>{g.name}</b><small>{g.summary}</small></span>
      {!g.plugin&&<><small className="ai-choice-note">方案：{g.plan}</small><small className="ai-choice-note">手機：{g.phone}</small></>}<small className="ai-choice-note"><b>{g.plugin?.only?'MCP；桌面版也可以用外掛程式':g.plugin?'外掛程式、MCP 都可以':g.by==='key'?'用金鑰接 MCP':'只能用 MCP'}</b></small></button>)}</div>
    <WaysCompared level={3}/></>
}

/** 外掛程式 or MCP (user, 2026-12-29): the member's own choice, the one that
 *  works everywhere in that AI first. */
function ChooseWay({guide,data,onPick,onBack}:{guide:Guide;data:AIConnections;onPick:(w:Way)=>void;onBack:()=>void}) {
  const about=(x:{plan:string;phone:string})=><><small>方案：{x.plan}</small><small>手機：{x.phone}</small></>
  const only=guide.plugin!.only,best=<span className="badge completed">建議</span>
  const plugin=<section key="plugin" aria-label="外掛程式"><h3>外掛程式 {only?<span className="badge">只限桌面版</span>:best}</h3><p>{only??'連線以外，它還會自己翻暮盤的操作手冊，說一句話就知道整件事怎麼做。手冊會自動更新。'}</p>
      <Manuals plugin={data.plugin}/>{about(guide.plugin!)}<button type="button" className={only?undefined:'primary'} onClick={()=>onPick('plugin')}>用外掛程式</button></section>
  const mcp=<section key="mcp" aria-label="MCP"><h3>MCP {only&&best}</h3><p>{guide.about??'只有連線，最快接好。手冊也讀得到，但有時要提醒它「照暮盤的手冊做」。'}</p>
      {about(guide)}<button type="button" className={only?'primary':undefined} onClick={()=>onPick('mcp')}>用 MCP</button></section>
  return <><div className="ai-way-choices">{only?[mcp,plugin]:[plugin,mcp]}</div>
    <WaysCompared level={3}/>
    <div className="ai-foot"><button type="button" onClick={onBack}>上一步</button></div></>
}

const keptDays=[30,90,365]

function Prepare({guide,admin,data,near,onNear,made,onMade,onBack,onNext}:{guide:Guide;admin:boolean;data:AIConnections;near:boolean;onNear:(v:boolean)=>void;made:Made|null;onMade:(m:Made)=>Promise<void>;onBack:()=>void;onNext:()=>void}) {
  const [name,setName]=useState(guide.id==='local'?'我的地端 AI':'我的 AI'),[given,setGiven]=useState<AIScope[]>(['read','run'])
  const [days,setDays]=useState(90),[compact,setCompact]=useState(guide.id==='local'),[busy,setBusy]=useState(false),[error,setError]=useState('')
  async function make(e:React.FormEvent) {
    e.preventDefault();setBusy(true);setError('')
    try {await onMade(await post('/ai/keys',{name,software:guide.id,scopes:given,compact,days}))} catch(e) {setError((e as Error).message)}
    setBusy(false)
  }
  if (made) return <div className="ai-form">
    <div className="ai-key"><b>金鑰已產生，只會顯示這一次</b><p className="small-note">下一步的設定內容會自動填好這組金鑰。離開導覽後就看不到了，忘記時要重新產生一組。{dateText(made.expires_at)} 到期。</p>
      <CopyText label="連線金鑰" value={made.key} block secret/></div>
    {data.here!==data.url&&<label className="ai-check"><input type="checkbox" checked={near} onChange={e=>onNear(e.target.checked)}/><span>這套軟體和暮盤在同一台電腦：改用本機網址，資料不會離開這台電腦。</span></label>}
    <div className="ai-foot"><button onClick={onBack}>上一步</button><button className="primary" onClick={onNext}>下一步</button></div></div>
  return <form className="ai-form" onSubmit={make}>
    <p className="small-note">這種軟體不能跳到網站登入，要用一組金鑰代替。金鑰等於這條連線的通行證，不要貼給別人，也不要放在公開的地方。</p>
    <label className="ai-field">名稱<input type="text" value={name} maxLength={50} required onChange={e=>setName(e.target.value)}/></label>
    <ScopeChoices value={given} onChange={setGiven} admin={admin}/>
    <label className="ai-field">有效期限<select value={days} onChange={e=>setDays(Number(e.target.value))}>{keptDays.map(d=><option key={d} value={d}>{d} 天</option>)}</select></label>
    <label className="ai-check"><input type="checkbox" checked={compact} onChange={e=>setCompact(e.target.checked)}/><span><b>精簡模式</b>：只給常用的工具，每次回答也比較短。在自己電腦跑的小模型建議開啟。</span></label>
    {error&&<Problem title="還沒有產生金鑰">{error}</Problem>}
    <div className="ai-foot"><button type="button" onClick={onBack}>上一步</button><button className="primary" disabled={busy}>{busy?'產生中…':'產生金鑰'}</button></div></form>
}

/** The page asks every three seconds until the new one is there. */
function Wait({guide,way,data,before,keyID,onChange,onBack,onDone}:{guide:Guide;way:Way;data:AIConnections;before:Set<number>;keyID?:number;onChange:()=>Promise<void>;onBack:()=>void;onDone:()=>void}) {
  const [items,setItems]=useState<AIConnection[]>(data.items),[slow,setSlow]=useState(false)
  const found=items.find(c=>isLive(c)&&(keyID?c.id===keyID&&!!c.last_used_at:c.kind==='login'&&!before.has(c.id)))
  const done=!!found,changed=useRef(onChange);changed.current=onChange
  useEffect(()=>{
    if (done) {void changed.current();return}
    let over=false
    const ask=()=>api<AIConnections>('/ai/connections').then(d=>{if(!over)setItems(d.items)}).catch(()=>{})
    void ask()
    const timer=setInterval(ask,3000),late=setTimeout(()=>setSlow(true),120000)
    return ()=>{over=true;clearInterval(timer);clearTimeout(late)}
  },[done])
  if (found) return <div className="ai-wait" role="status"><p className="ai-state"><AIMark software={found.software}/>已接上「{found.name}」</p>
    <p>{(way==='plugin'?guide.plugin!:guide).after}接下來可以先試這幾句，按「複製」貼過去就好：</p><Examples only={firstExamples}/><p className="small-note">更多範例在「AI 連線」頁，按「完成」就看得到。</p>
    <button className="primary" onClick={onDone}>完成</button></div>
  return <div className="ai-wait"><p className="ai-state" role="status"><span className="spinner" aria-hidden/>等 {guide.name} 連進來…</p>
    <p className="small-note">{guide.by==='key'?'在軟體裡問一句，例如「幫我看台積電最近的法人買賣」，這裡就會自動顯示已接上。':'在 AI 軟體完成登入同意後，這裡會自動顯示已接上，不用重新整理。'}</p>
    {slow&&<div className="notice"><div><b>還沒有接上，可以檢查：</b><ul>{troubles[way==='plugin'?'plugin':guide.by].map(t=><li key={t}>{t}</li>)}</ul></div></div>}
    <div className="ai-foot"><button onClick={onBack}>回上一步看步驟</button></div></div>
}
