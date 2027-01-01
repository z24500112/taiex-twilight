import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { useIsAdministrator } from './AuthContext'
import { fieldAvailabilityText } from '../conditions'
import type { Row } from '../api'
import { Term } from './Glossary'
import { FieldPicker, constantChoice } from './FieldPicker'
import { intradayTimes,comparison,groups,fresh,freshText,scriptTextOp,keyed,changeGroup,describe,conditionError,conditionAt,dropProblem,moveCondition,neighbourPlace,type Operand,type Condition,type ConditionPath,type ConditionPlace } from '../conditions'
// A condition on a Pine script's texts, with the script's own parts: loaded where one is.
const ScriptTextEditor=lazy(()=>import('./ScriptTextEditor'))
// A 盤中價 field's time: 最新, a fixed time or any minute 09:01–13:30.
function IntradayTime({value,onChange}:{value:Operand;onChange:(v:Operand)=>void}){
 const fixed=value.at==='latest'||intradayTimes.includes(value.at||''),[custom,setCustom]=useState(!fixed)
 const own=custom||!fixed
 return <div className="operand-time"><label>時間點<select aria-label="時間點" value={own?'custom':value.at||'latest'} onChange={e=>{const at=e.target.value;if(at==='custom'){setCustom(true);if(value.at==='latest')onChange({...value,at:'10:00'})}else{setCustom(false);onChange({...value,at})}}}><option value="latest">最新</option>{intradayTimes.map(t=><option key={t} value={t}>{t}</option>)}<option value="custom">自訂時間</option></select></label>{own&&<label>自訂時間<input aria-label="自訂時間" type="time" min="09:01" max="13:30" step="60" value={value.at==='latest'?'':value.at||''} onChange={e=>{if(e.target.value)onChange({...value,at:e.target.value})}}/></label>}<small>到該時間為止；其他日資料取前一交易日</small></div>
}
export function OperandEditor({value,onChange,fields,unit}:{value:Operand;onChange:(v:Operand)=>void;fields:Row[];unit?:string}){
 const administrator=useIsAdministrator(),constant=!value.field,field=fields.find(f=>f.id===value.field),percent=constant&&unit==='小數比例'
 return <div className="operand-card"><label>欄位或固定值<FieldPicker value={value.field||constantChoice} fields={fields} onChange={id=>onChange(id===constantChoice?{value:0}:fields.find(f=>f.id===id)?.intraday?{field:id,at:'latest'}:{field:id})}/></label>
 {constant?<div className="operand-constant"><label>型別<select aria-label="常數型別" value={typeof value.value} onChange={e=>onChange({value:e.target.value==='boolean'?true:e.target.value==='string'?'':0})}><option value="number">數值</option><option value="boolean">是／否</option><option value="string">文字</option></select></label><label>比較值{percent?'（%）':unit?`（${unit}）`:''}{typeof value.value==='boolean'?<select aria-label="布林值" value={String(value.value)} onChange={e=>onChange({value:e.target.value==='true'})}><option value="true">是</option><option value="false">否</option></select>:<input aria-label="比較值" type={typeof value.value==='string'?'text':'number'} step="any" value={value.value===undefined?'':typeof value.value==='number'&&percent?Number((value.value*100).toPrecision(12)):String(value.value)} onChange={e=>onChange({value:e.target.value===''?undefined:typeof value.value==='string'?e.target.value:Number(e.target.value)/(percent?100:1)})}/>}</label></div>:<><small className="operand-unit">{field?.unit==='小數比例'?'百分比 %':field?.unit}{field?.group==='籌碼整張累計'?' · 整張累計':field?.name?.endsWith(' · 精算')?' · 精算':''} <Term term={field?.name||value.field||''} description={fieldAvailabilityText(field,administrator)}>資料說明</Term></small>{field?.intraday?<IntradayTime value={value} onChange={onChange}/>:<details className="operand-advanced"><summary>進階：{value.period?`${value.period} 期 · `:''}前 {value.lag||0} 期{value.aggregate?` · ${value.window} 根${value.aggregate}`:''}</summary><div className="operand-options">{['sma','ema','bias','rsi','atr','volume_ratio_pct'].includes(value.field||'')&&<label>計算期數<input type="number" min="1" max="500" value={value.period||(['rsi','atr'].includes(value.field||'')?14:20)} onChange={e=>onChange({...value,period:Number(e.target.value)})}/></label>}<label>前 N 期<input aria-label="落後期數" type="number" min="0" max="1250" value={value.lag||0} onChange={e=>onChange({...value,lag:Number(e.target.value)})}/></label><label>期間運算<select aria-label="期間運算" value={value.aggregate||''} onChange={e=>onChange({...value,aggregate:e.target.value,window:value.window||5})}><option value="">原值</option><option value="sum">加總</option><option value="mean">平均</option><option value="min">最低</option><option value="max">最高</option></select></label>{value.aggregate&&<label>運算根數<input aria-label="運算根數" type="number" min="1" max="1250" value={value.window||5} onChange={e=>onChange({...value,window:Number(e.target.value)})}/></label>}</div></details>}</>}
 </div>
}
// Moving a block: the editor's root follows the pointer from a block's handle
// or title bar, shows where the block would land, and moves it on release.
// The handle's arrow keys walk the block through the same places.
type Drag={from:ConditionPath;x:number;y:number;place:ConditionPlace|null;label:string}
type DragControl={
 drag:Drag|null
 /** The block to focus once it is drawn at its new place. */
 focus:string|null
 begin:(path:ConditionPath,event:React.PointerEvent,label:string)=>void
 step:(path:ConditionPath,direction:-1|1)=>void
 focused:()=>void
}
const DragContext=createContext<DragControl|null>(null)
// Whether this editor's conditions may read a Pine script (快速選股).
const ScriptContext=createContext(false)
const samePath=(a:ConditionPath,b:ConditionPath)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const isList=(c?:Condition)=>c?.op==='and'||c?.op==='or'

export function ConditionEditor({value,onChange,fields,scripts=false}:{value:Condition;onChange:(c:Condition)=>void;fields:Row[];scripts?:boolean}){
 const root=useRef<HTMLDivElement>(null),latest=useRef({value,onChange})
 latest.current={value,onChange}
 const [drag,setDrag]=useState<Drag|null>(null),[focus,setFocus]=useState<string|null>(null),[moved,setMoved]=useState('')
 const session=useRef<{stop:()=>void}|null>(null)
 useEffect(()=>()=>session.current?.stop(),[])
 // The place under the pointer: inside an open AND / OR group among its
 // conditions, or before / after the block pointed at in the group around it.
 const placeAt=(x:number,y:number,from:ConditionPath):ConditionPlace|null=>{
  const block=(document.elementFromPoint(x,y) as HTMLElement|null)?.closest<HTMLElement>('[data-condition-path]')
  if(!block||!root.current?.contains(block))return null
  const tree=latest.current.value,path=block.dataset.conditionPath?block.dataset.conditionPath.split('.').map(Number):[]
  const rect=block.getBoundingClientRect()
  let place:ConditionPlace|null=null
  if(isList(conditionAt(tree,path))&&block.dataset.conditionOpen==='true'&&(!path.length||(y>rect.top+18&&y<rect.bottom-18))){
   let index=0
   for(const child of block.querySelectorAll<HTMLElement>(':scope > .condition-children > .condition-child')){
    const r=child.getBoundingClientRect()
    if(y>r.top+r.height/2)index++
   }
   place={parent:path,index}
  }else for(let child=path;child.length;child=child.slice(0,-1)){
   const parent=child.slice(0,-1)
   if(!isList(conditionAt(tree,parent)))continue
   const own=child===path?rect:root.current.querySelector<HTMLElement>(`[data-condition-path="${child.join('.')}"]`)!.getBoundingClientRect()
   place={parent,index:child.at(-1)!+(y>own.top+own.height/2?1:0)}
   break
  }
  return place&&!dropProblem(tree,from,place)?place:null
 }
 const move=(from:ConditionPath,place:ConditionPlace,label:string)=>{
  const result=moveCondition(latest.current.value,from,place)
  if(result.root===latest.current.value)return
  latest.current.onChange(result.root)
  setFocus(result.path.join('.'))
  setMoved(`已移動：${label}`)
 }
 const begin=(from:ConditionPath,event:React.PointerEvent,label:string)=>{
  if(event.pointerType==='mouse'&&event.button!==0)return
  session.current?.stop()
  const start={x:event.clientX,y:event.clientY}
  let active=false,place:ConditionPlace|null=null,point=start,frame=0
  // Near the top or bottom of the scrolling area the view follows the block.
  const scroller=(()=>{for(let el=root.current?.parentElement;el;el=el.parentElement){const s=getComputedStyle(el);if(/auto|scroll/.test(s.overflowY)&&el.scrollHeight>el.clientHeight+4)return el}return null})()
  const follow=()=>{
   // On a phone what stays at the head and the foot of the page covers the edges.
   const held=(part:string)=>document.documentElement.dataset.phone?document.querySelector(part)?.getBoundingClientRect():undefined
   const top=scroller?scroller.getBoundingClientRect().top:held('.phone-bar')?.bottom??0,bottom=scroller?scroller.getBoundingClientRect().bottom:held('.screener-runbar,.strategy-bar')?.top??innerHeight
   const speed=point.y<top+56?-14:point.y>bottom-56?14:0
   if(speed){
    if(scroller)scroller.scrollTop+=speed;else scrollBy(0,speed)
    place=placeAt(point.x,point.y,from)
    setDrag({from,x:point.x,y:point.y,place,label})
   }
   frame=requestAnimationFrame(follow)
  }
  const onMove=(e:PointerEvent)=>{
   point={x:e.clientX,y:e.clientY}
   if(!active){
    if(Math.hypot(point.x-start.x,point.y-start.y)<5)return
    active=true
    document.body.classList.add('condition-dragging')
    frame=requestAnimationFrame(follow)
   }
   e.preventDefault()
   place=placeAt(point.x,point.y,from)
   setDrag({from,x:point.x,y:point.y,place,label})
  }
  const stop=()=>{
   removeEventListener('pointermove',onMove);removeEventListener('pointerup',onUp);removeEventListener('pointercancel',stop);removeEventListener('keydown',onKey,true)
   cancelAnimationFrame(frame)
   document.body.classList.remove('condition-dragging')
   session.current=null
   setDrag(null)
  }
  const onUp=()=>{const target=active?place:null;stop();if(target)move(from,target,label)}
  const onKey=(e:KeyboardEvent)=>{if(e.key==='Escape'&&active){e.preventDefault();e.stopPropagation();stop()}}
  addEventListener('pointermove',onMove,{passive:false});addEventListener('pointerup',onUp);addEventListener('pointercancel',stop);addEventListener('keydown',onKey,true)
  session.current={stop}
 }
 const control:DragControl={drag,focus,begin,focused:()=>setFocus(null),
  step:(path,direction)=>{
   const place=neighbourPlace(latest.current.value,path,direction),node=conditionAt(latest.current.value,path)
   if(place&&node)move(path,place,describe(node,fields as any))
  }}
 return <DragContext.Provider value={control}><ScriptContext.Provider value={scripts}><div ref={root} className="condition-editor">
  <ConditionNode value={value} onChange={onChange} fields={fields} depth={0} path={[]}/>
  {drag&&<div className={'condition-ghost'+(drag.place?'':' blocked')} style={{left:drag.x+14,top:drag.y+16}} aria-hidden="true">{drag.label}</div>}
  <span className="condition-moved" aria-live="polite">{moved}</span>
 </div></ScriptContext.Provider></DragContext.Provider>
}
function ConditionNode({value:stored,onChange,fields,depth,path}:{value:Condition;onChange:(c:Condition)=>void;fields:Row[];depth:number;path:ConditionPath}){
 // A manually edited shortcut becomes a regular condition; preserve sibling shortcuts.
 const {shortcut: _shortcut,...value}=stored
 const [collapsed,setCollapsed]=useState(false),group=!!groups[value.op],children=value.children||[],error=conditionError(value,fields as any,depth),unit=fields.find(f=>f.id===value.left?.field)?.unit
 const replace=(i:number,c:Condition)=>onChange({...value,children:children.map((x,j)=>i===j?c:x)})
 const scripts=useContext(ScriptContext),script=value.op===scriptTextOp
 const control=useContext(DragContext)!,handle=useRef<HTMLButtonElement>(null),id=path.join('.')
 const drag=control.drag,dragged=!!drag&&samePath(drag.from,path)
 // The line where the dragged block would land among this group's conditions.
 const landing=drag?.place&&samePath(drag.place.parent,path)?drag.place.index:-1
 const line=<div className="condition-drop-line" aria-hidden="true"/>
 useEffect(()=>{if(control.focus===id&&depth>0){handle.current?.focus();control.focused()}},[control.focus,id])
 const label=()=>describe(stored,fields as any)
 return <section className={'condition-group '+(group?'is-group':'is-leaf')+(dragged?' is-dragged':'')+(landing>=0?' is-landing':'')} data-condition-path={id} data-condition-open={String(group&&!collapsed)}>
 <div className={'condition-top'+(depth>0?' is-movable':'')} onPointerDown={e=>{
   // The title bar moves the block with the mouse; its controls keep their own clicks.
   if(depth>0&&e.pointerType==='mouse'&&!(e.target as HTMLElement).closest('button,select,input,label,a,summary')){e.preventDefault();control.begin(path,e,label())}
  }}>{depth>0&&<button type="button" ref={handle} className="condition-drag" aria-label="移動此條件：按住拖曳，或按上下鍵" title="按住拖曳到其他位置或群組；也可以按上下鍵移動"
   onPointerDown={e=>control.begin(path,e,label())}
   onKeyDown={e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();control.step(path,e.key==='ArrowUp'?-1:1)}}}><svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true"><g fill="currentColor"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></g></svg></button>}{group?<><button type="button" aria-expanded={!collapsed} onClick={()=>setCollapsed(!collapsed)}>{collapsed?'展開':'收合'}</button><select aria-label="群組關係" value={value.op} onChange={e=>onChange(changeGroup(value,e.target.value))}>{Object.entries(groups).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></>:<b>{script?'Pine 腳本文字':'比較條件'}</b>}<button type="button" className="condition-wrap" disabled={depth>=8} onClick={()=>onChange(changeGroup(value,group?'not':'and'))}>{group?'套用 NOT':'包成群組'}</button>{['consecutive','count'].includes(value.op)&&<><label>最近幾根<input type="number" min="1" max="1250" value={value.window||5} onChange={e=>onChange({...value,window:Number(e.target.value)})}/></label>{value.op==='count'&&<label>至少成立<input type="number" min="0" max={value.window||5} value={value.count??3} onChange={e=>onChange({...value,count:Number(e.target.value)})}/></label>}</>}</div>
 {collapsed?<p className="condition-summary">{describe(value,fields as any)}</p>:group?<div className="condition-children">{children.map((c,i)=><div key={c._key||i} className="condition-child">{landing===i&&line}<ConditionNode value={c} onChange={next=>replace(i,next)} fields={fields} depth={depth+1} path={[...path,i]}/><button className="condition-remove" onClick={()=>onChange({...value,children:children.filter((_,j)=>i!==j)})}>移除此條件</button></div>)}{landing===children.length&&line}{['and','or'].includes(value.op)&&<div className="condition-actions"><button disabled={depth>=8||children.length>=20} onClick={()=>onChange({...value,children:[...children,fresh()]})}>＋新增條件</button>{scripts&&<button disabled={depth>=8||children.length>=20} onClick={()=>onChange({...value,children:[...children,freshText()]})}>＋Pine 腳本文字</button>}<button disabled={depth>=7||children.length>=20} onClick={()=>onChange({...value,children:[...children,keyed({op:'and',children:[fresh()]})]})}>＋新增群組</button></div>}</div>:script?<Suspense fallback={<p className="loading-row" role="status">載入腳本文字條件…</p>}><ScriptTextEditor value={value.text} onChange={text=>onChange({...value,text})}/></Suspense>:<div className="condition-row"><OperandEditor value={value.left||{field:'close'}} onChange={left=>onChange({...value,left})} fields={fields}/><label className="condition-comparison">比較方式<select aria-label="比較方式" value={value.op} onChange={e=>onChange({...value,op:e.target.value})}>{Object.entries(comparison).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label><div><OperandEditor value={value.right||{value:0}} onChange={right=>onChange({...value,right})} fields={fields} unit={unit}/>{value.op==='between'&&<label>至（上限{unit==='小數比例'?' %':''}）<input type="number" step="any" value={value.upper==null?'':value.upper*(unit==='小數比例'?100:1)} onChange={e=>onChange({...value,upper:e.target.value===''?undefined:Number(e.target.value)/(unit==='小數比例'?100:1)})}/></label>}</div></div>}
 {error&&<p className="condition-error" role="status">{error}</p>}</section>
}
