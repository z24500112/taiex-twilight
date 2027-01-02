import {defaultToolbar} from '@luxalgo/vela'
import type {Vela} from '@luxalgo/vela'
import {useEffect,useMemo,useState} from 'react'
import {PhoneChoices,PhoneSheet} from './PhoneChart'

// 進階分析's drawing tools on a phone (user, 2027-01-02: 「左邊那排按鈕」): the
// chart's own column of small icons takes a tenth of a phone's width and says
// nothing of what they are. Here they are by name, behind one button.

type Tool=Parameters<Vela['drawings']['setTool']>[0]
/** What is drawn most, before all there is. */
const often=['trendline','hline','vline','ray','parallelchannel','fibretracement','box','arrow','freehand','text','position','datepricerange']
const snaps=[['off','關閉'],['weak','靠近才吸'],['strong','一律吸附']] as const

/** The tool that is held, as the chart has it. */
export function useDrawing(chart:Vela|null) {
  const [held,setHeld]=useState<{tool:Tool;mode:'measure'|'eraser'|null}>({tool:null,mode:null})
  useEffect(()=>{
    if (!chart) return
    const look=()=>setHeld({tool:chart.drawings.getTool(),mode:chart.drawings.getMode()})
    look()
    const off=[chart.on('drawing:tool',look),chart.on('drawing:mode',look)]
    return ()=>{for(const stop of off)if(typeof stop==='function')stop()}
  },[chart])
  return held
}
const toolbarOf=(chart:Vela)=>defaultToolbar(chart.i18n).groups

/** Over the chart while a tool is held: which one, and how to let it go. */
export function DrawingHeld({chart}:{chart:Vela|null}) {
  const {tool,mode}=useDrawing(chart)
  if (!chart||!tool&&!mode) return null
  const name=mode==='measure'?'量測':mode==='eraser'?'橡皮擦':toolbarOf(chart).flatMap(g=>g.tools).find(t=>t.type===tool)?.label??'畫圖'
  return <div className="pine-phone-held" role="status"><span>{mode==='eraser'?'點一下圖形就擦掉':mode==='measure'?'在圖上拖曳量距離':<><b>{name}</b>：點圖表開始畫</>}</span>
    <button type="button" onClick={()=>{chart.drawings.setMode(null);chart.drawings.setTool(null)}}>{mode?'結束':'取消'}</button></div>
}

export function DrawingSheet({chart,onClose}:{chart:Vela;onClose:()=>void}) {
  const groups=useMemo(()=>toolbarOf(chart),[chart]),{tool,mode}=useDrawing(chart),draw=chart.drawings
  const [snap,setSnap]=useState(draw.getSnapMode()),[stay,setStay]=useState(draw.getStayMode()),[,turn]=useState(0)
  const all=groups.flatMap(g=>g.tools),count=draw.all().length
  const button=(t:(typeof all)[number])=><button key={t.type} type="button" aria-pressed={tool===t.type} onClick={()=>{draw.setTool(t.type);onClose()}}><i aria-hidden="true" dangerouslySetInnerHTML={{__html:t.icon??''}}/>{t.label}</button>
  const again=(act:()=>unknown)=>()=>{act();turn(n=>n+1)}
  return <PhoneSheet title="畫圖" onClose={onClose}><div className="pine-phone-draw">
    <div className="pine-phone-draw-acts">
      <button type="button" aria-pressed={mode==='measure'} onClick={()=>{draw.setMode('measure');onClose()}}>量測</button>
      <button type="button" aria-pressed={mode==='eraser'} disabled={!count} onClick={()=>{draw.setMode('eraser');onClose()}}>橡皮擦</button>
      <button type="button" disabled={!draw.canUndo()} onClick={again(()=>draw.undo())}>復原</button>
      <button type="button" disabled={!draw.canRedo()} onClick={again(()=>draw.redo())}>重做</button></div>
    <section aria-label="常用"><h3>常用</h3><div className="pine-phone-draw-tools">{often.map(type=>all.find(t=>t.type===type)).filter(t=>!!t).map(button)}</div></section>
    {groups.map(g=><details key={g.id}><summary>{g.label}<small>{g.tools.length}</small></summary><div className="pine-phone-draw-tools">{g.tools.map(button)}</div></details>)}
    <section aria-label="畫圖設定"><h3>吸附到 K 棒的高低點</h3><PhoneChoices label="吸附" items={snaps} value={snap} onPick={v=>{draw.setSnapMode(v);setSnap(v)}}/>
      <label className="checkbox"><input type="checkbox" checked={stay} onChange={e=>{draw.setStayMode(e.target.checked);setStay(e.target.checked)}}/>畫完一個接著畫下一個</label></section>
    <button type="button" className="phone-wide" disabled={!count} onClick={again(()=>draw.clear())}>清除全部圖形{count>0&&`（${count}）`}</button>
    {count>0&&<p className="small-note">清錯了可以按「復原」。點圖上的圖形可以改顏色、移動或刪除。</p>}
  </div></PhoneSheet>
}
