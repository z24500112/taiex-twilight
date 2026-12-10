import {useEffect,useId,useRef,useState} from 'react'
import type {Row} from '../api'
import {appliedShortcuts,hornFields,quickShortcuts,type Condition} from '../conditions'

/** What the conditions hold of the ready-made items, by name, for the line beside the button. */
export function appliedShortcutNames(condition:Condition):string[]{
  const applied=appliedShortcuts(condition)
  return quickShortcuts.filter(item=>applied.includes(item.id)).map(item=>item.label)
}

/**
 * 快速套用：the ready-made conditions in one place. The member ticks what the
 * conditions should hold and applies; an item unticked is taken out again.
 * Items sharing a choice exclude each other. `lookback` is the horn items'
 * setting: chosen here and applied with the items where the screening owns
 * it, a fixed note in a refinement.
 */
export function QuickApplyDialog({condition,fields,trigger,lookback,onClose,onApply}:{
  condition:Condition;fields:Row[];trigger:HTMLElement
  lookback?:{value:number;editable:boolean;note?:string}
  onClose:()=>void;onApply:(wanted:string[],lookback:number)=>void
}){
  const dialog=useRef<HTMLDialogElement>(null),title=useId()
  const [wanted,setWanted]=useState<string[]>(()=>appliedShortcuts(condition)),[bars,setBars]=useState(lookback?.value??60)
  useEffect(()=>{
    const el=dialog.current!
    el.showModal()
    return()=>{el.close();if(trigger.isConnected)trigger.focus({preventScroll:true})}
  },[trigger])
  const available=(id:string)=>quickShortcuts.find(item=>item.id===id)!.fields.every(field=>fields.some(f=>f.id===field&&!f.disabled))
  const toggle=(id:string,on:boolean)=>{
    const choice=quickShortcuts.find(item=>item.id===id)!.choice
    const kept=wanted.filter(other=>other!==id&&(!on||!choice||quickShortcuts.find(item=>item.id===other)!.choice!==choice))
    setWanted(on?[...kept,id]:kept)
  }
  const groups=[...new Set(quickShortcuts.map(item=>item.group))]
  const horn=wanted.some(id=>(hornFields as readonly string[]).includes(id))
  return <dialog ref={dialog} className="watch-import watch-group-dialog quick-apply" aria-labelledby={title} onCancel={e=>{e.preventDefault();onClose()}}>
    <header><h2 id={title}>快速套用條件</h2><button type="button" onClick={onClose}>取消</button></header>
    <div className="watch-import-body">
      <p className="small-note">勾選要套用的條件，按「套用」後加入多條件選股（與其他條件同時符合）；取消勾選會把它移除。套用後仍可在條件裡調整數值。</p>
      {groups.map(group=><fieldset key={group} className="quick-apply-group">
        <legend>{group}</legend>
        {quickShortcuts.filter(item=>item.group===group).map(item=><label key={item.id} className="quick-apply-item">
          <input type="checkbox" checked={wanted.includes(item.id)} disabled={!available(item.id)} onChange={e=>toggle(item.id,e.target.checked)}/>
          <span><b>{item.label}</b><small>{item.description}{available(item.id)?'':'（目前的股票範圍不適用）'}</small></span>
        </label>)}
        {lookback&&quickShortcuts.some(item=>item.group===group&&item.choice==='boll_horn')&&(lookback.editable?
          <label className="horn-lookback">P2 喇叭回看
            <select value={bars} disabled={!horn} onChange={e=>setBars(e.target.value==='120'?120:60)}>
              <option value={60}>60 根</option><option value={120}>120 根</option>
            </select>
          </label>:lookback.note&&horn&&<small className="small-note">{lookback.note}</small>)}
      </fieldset>)}
    </div>
    <footer><span className="small-note">已勾選 {wanted.length} 項</span>
      <button type="button" className="primary" onClick={()=>onApply(wanted,bars)}>套用</button></footer>
  </dialog>
}
