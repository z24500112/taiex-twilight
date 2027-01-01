import {useLayoutEffect,useMemo,useRef,useState,type RefObject} from 'react'
import {heatColor} from '../intraday'
import {flowBlocks,flowColor,flowMeasures,flowNumber,frameLabel,measured,mixRect,pointsAt,ranked,rowScales,type FlowMeasure,type FlowPoint,type FlowScale,type PlayFrame} from '../industry-flow'
import type {Rect} from '../heatmap'
import {usePhone} from '../phone'

// 資金流向's pictures. Each draws the place of the play head by itself, sixty
// times a second while it plays, on nodes React made once.

/** Draws a place of the play head, between frames as well; `snap` for one it
 *  was put at, not played to. */
export type Paint = (at:number,snap:boolean) => void
type Stage = RefObject<Set<Paint>>
export type Drawn = {stage:Stage;at:RefObject<number>;frames:PlayFrame[];names:string[];measure:FlowMeasure;scale:FlowScale;picked:number;onPick:(i:number)=>void}

function usePaint(stage:Stage,at:RefObject<number>,paint:Paint,again:unknown[]) {
  const latest=useRef(paint)
  latest.current=paint
  useLayoutEffect(()=>{
    const run:Paint=(place,snap)=>latest.current(place,snap), list=stage.current
    list.add(run)
    return ()=>{list.delete(run)}
  },[stage])
  useLayoutEffect(()=>latest.current(at.current,true),again) // eslint-disable-line react-hooks/exhaustive-deps
}
function useWidth<T extends HTMLElement>():[RefObject<T|null>,number] {
  const node=useRef<T>(null),[width,setWidth]=useState(0)
  useLayoutEffect(()=>{
    if (!node.current) return
    const measure=()=>setWidth(Math.round(node.current?.clientWidth??0))
    measure()
    const watcher=new ResizeObserver(measure);watcher.observe(node.current)
    return ()=>watcher.disconnect()
  },[])
  return [node,width]
}

const moveColor = (v:number|null|undefined) => (v??0)>0.05?'#dc262f':(v??0)<-0.05?'#1a824e':'#4b5668'
export const direction = (v:number|null|undefined) => (v??0)>0?'up':(v??0)<0?'down':''
export const digits = (m:FlowMeasure) => m==='share'?2:1

/** The bubbles: bought or sold across, risen or fallen up and down. */
export function FlowMap({stage,at,frames,names,measure,scale,picked,onPick}:Drawn) {
  const [box,width]=useWidth<HTMLDivElement>(), narrow=width<560, height=narrow?400:520, pad={left:44,right:12,top:14,bottom:30}
  const inner={width:Math.max(10,width-pad.left-pad.right),height:height-pad.top-pad.bottom}, cut=(v:number)=>Math.max(-1,Math.min(1,v))
  const x=(v:number)=>pad.left+inner.width*(cut(v/scale.x)+1)/2, y=(v:number)=>pad.top+inner.height*(1-cut(v/scale.y))/2
  const r=(v:number)=>(narrow?3:4)+(narrow?24:38)*Math.sqrt(Math.min(1.15,v/scale.amount))
  const dots=useRef<(SVGCircleElement|null)[]>([]), trails=useRef<(SVGPolylineElement|null)[]>([]), labels=useRef<(SVGTextElement|null)[]>([]), date=useRef<SVGTextElement>(null)
  usePaint(stage,at,head=>{
    // A shorter range is drawn once before the play head is moved into it.
    const place=Math.max(0,Math.min(frames.length-1,head)), k=Math.round(place), points=pointsAt(frames,place), value=(p:FlowPoint|null|undefined)=>measured(p,measure)
    if (date.current) date.current.textContent=frames[k]?.date.replaceAll('-','/')??''
    const weight=points.map((p,i):[number,number]=>[i,p&&value(p)!==null?Math.abs(value(p)!)/scale.x+Math.abs(p.move??0)/scale.y*.6+Math.sqrt(p.amount/scale.amount):-1]).filter(v=>v[1]>=0).sort((a,b)=>b[1]-a[1])
    const named=new Set(weight.slice(0,narrow?8:14).map(v=>v[0])), old=frames[Math.max(0,k-3)]?.points??[]
    // A trail for the ones that moved the most, or for the picked one alone.
    const lively=new Set(picked>=0?[picked]:[...named].map((i):[number,number]=>{
      const a=old[i], b=points[i]
      return [i,a&&b?Math.hypot(((value(b)??0)-(value(a)??0))/scale.x,((b.move??0)-(a.move??0))/scale.y):0]
    }).sort((a,b)=>b[1]-a[1]).slice(0,narrow?3:5).map(v=>v[0]))
    if (picked>=0) named.add(picked)
    points.forEach((p,i)=>{
      const dot=dots.current[i], trail=trails.current[i], label=labels.current[i], v=value(p)
      if (!dot||!trail||!label) return
      const hide=!p||v===null
      dot.style.display=trail.style.display=hide?'none':''
      if (hide) {label.style.display='none';return}
      const cx=x(v), cy=y(p.move??0)
      dot.setAttribute('cx',cx.toFixed(1));dot.setAttribute('cy',cy.toFixed(1));dot.setAttribute('r',r(p.amount).toFixed(1));dot.setAttribute('fill',moveColor(p.move))
      dot.setAttribute('fill-opacity',picked>=0?i===picked?'1':'.35':named.has(i)?'.9':'.5')
      if (!lively.has(i)) {trail.style.display='none';return}
      const path:string[]=[]
      for (let n=Math.max(0,Math.ceil(place)-(i===picked?8:3));n<place;n++) {
        const q=frames[n].points[i], w=value(q)
        if (q&&w!==null) path.push(x(w).toFixed(1)+','+y(q.move??0).toFixed(1))
      }
      path.push(cx.toFixed(1)+','+cy.toFixed(1))
      trail.setAttribute('points',path.join(' '));trail.setAttribute('stroke',moveColor(p.move))
    })
    // Names, the weightiest first; one that would lie over another is left out.
    const taken:[number,number,number][]=[]
    for (const i of new Set([...(picked>=0?[picked]:[]),...weight.map(v=>v[0])])) {
      const label=labels.current[i], p=points[i], v=value(p)
      if (!label||!p||v===null) continue
      const radius=r(p.amount), wide=names[i].length*12.5+4, cy=y(p.move??0), ly=Math.max(12,radius>24?cy+4:cy-radius-5), lx=Math.max(pad.left+wide/2,Math.min(width-wide/2,x(v)))
      const show=named.has(i)&&!taken.some(t=>Math.abs(t[0]-lx)<(t[2]+wide)/2&&Math.abs(t[1]-ly)<15)
      label.style.display=show?'':'none'
      if (show) {taken.push([lx,ly,wide]);label.setAttribute('x',lx.toFixed(1));label.setAttribute('y',ly.toFixed(1))}
    }
  },[frames,measure,scale,width,picked,names])
  const corners=[['流出・上漲',pad.left+8,pad.top+18,'start'],['流入・上漲',width-pad.right-8,pad.top+18,'end'],['流出・下跌',pad.left+8,height-pad.bottom-9,'start'],['流入・下跌',width-pad.right-8,height-pad.bottom-9,'end']] as const
  return <div ref={box} className="flow-map">{width>0&&<svg width={width} height={height} role="group" aria-label="各產業的資金變化與漲跌">
    <rect className="flow-in" x={x(0)} y={pad.top} width={inner.width/2} height={inner.height}/><rect className="flow-out" x={pad.left} y={pad.top} width={inner.width/2} height={inner.height}/>
    {[-.8,-.4,0,.4,.8].map(f=><g key={f} className={f?'flow-line':'flow-line zero'}>
      <line x1={x(f*scale.x)} x2={x(f*scale.x)} y1={pad.top} y2={height-pad.bottom}/><line x1={pad.left} x2={width-pad.right} y1={y(f*scale.y)} y2={y(f*scale.y)}/>
      <text x={x(f*scale.x)} y={height-pad.bottom+17} textAnchor="middle">{flowNumber(f*scale.x,1)}</text><text x={pad.left-6} y={y(f*scale.y)+4} textAnchor="end">{flowNumber(f*scale.y,1)}%</text></g>)}
    <text ref={date} className="flow-date" x={x(0)} y={y(0)+(narrow?12:20)} textAnchor="middle" fontSize={narrow?32:54}/>
    {corners.map(([text,a,b,anchor])=><text key={text} className="flow-corner" x={a} y={b} textAnchor={anchor}>{text}</text>)}
    {names.map((n,i)=><polyline key={n} ref={e=>{trails.current[i]=e}} className="flow-trail"/>)}
    {names.map((n,i)=><circle key={n} ref={e=>{dots.current[i]=e}} className={'flow-dot'+(i===picked?' picked':'')} data-industry={n} onClick={()=>onPick(i)}><title>{n}</title></circle>)}
    {names.map((n,i)=><text key={n} ref={e=>{labels.current[i]=e}} className="flow-name" textAnchor="middle">{n}</text>)}
  </svg>}</div>
}

/** The market as blocks, each industry's by what it traded: 熱力圖 by
 *  industry, in time. */
export function FlowTiles({stage,at,frames,names,measure,scale,picked,onPick}:Drawn) {
  const [box,width]=useWidth<HTMLDivElement>(), height=width<560?420:520, tiles=useRef<(HTMLButtonElement|null)[]>([])
  const places=useMemo(()=>new Map<number,(Rect|null)[]>(),[frames,width,height]) // eslint-disable-line react-hooks/exhaustive-deps
  const rects=(k:number)=>{
    let v=places.get(k)
    if (!v&&frames[k]) {v=flowBlocks(frames[k].points,width,height);places.set(k,v)}
    return v
  }
  usePaint(stage,at,place=>{
    if (!width) return
    const k=Math.max(0,Math.min(frames.length-1,Math.floor(place))), t=place-k, a=rects(k), b=t>0?rects(k+1):undefined
    pointsAt(frames,place).forEach((p,i)=>{
      const tile=tiles.current[i], r=a?mixRect(a[i],(b??a)[i],b?t:0):null
      if (!tile) return
      tile.style.display=r&&p?'':'none'
      if (!r||!p) return
      // The change is 3.6 letters of the name wide, the measure 5.9.
      const size=Math.max(0,Math.min((r.width-8)/Math.max(names[i].length+.4,3.6),r.height/3.4,24)), small=size<10, tall=r.height>=size*2.6
      Object.assign(tile.style,{transform:`translate(${r.x.toFixed(1)}px,${r.y.toFixed(1)}px)`,width:Math.max(0,r.width-1).toFixed(1)+'px',height:Math.max(0,r.height-1).toFixed(1)+'px',background:heatColor(p.move,Math.max(1,scale.y)),fontSize:size.toFixed(1)+'px'})
      const [name,move,value]=Array.from(tile.children) as HTMLElement[]
      name.style.display=small?'none':'';move.style.display=small||!tall?'none':'';value.style.display=small||r.height<size*3.8||r.width<size*5.9+8?'none':''
      move.textContent=flowNumber(p.move)+'%';value.textContent=flowMeasures[measure].short+' '+flowNumber(measured(p,measure),digits(measure))
    })
  },[frames,measure,scale,width,names])
  return <div ref={box} className="flow-tiles" role="group" aria-label="各產業的成交金額與漲跌" style={{height}}>
    {names.map((n,i)=><button key={n} type="button" tabIndex={-1} data-industry={n} title={n} ref={e=>{tiles.current[i]=e}} className={i===picked?'picked':''} onClick={()=>onPick(i)}><b>{n}</b><span/><small/></button>)}</div>
}

/** Who took the most and who lost the most, changing places as it plays. */
export function FlowRank({stage,at,frames,names,measure,scale,picked,onPick}:Drawn) {
  const phone=usePhone()
  const [all,setAll]=useState(false), rows=useRef<(HTMLLIElement|null)[]>([]), spots=useRef(new Map<number,number>()), list=useRef<HTMLOListElement>(null)
  const step=phone?44:31, ends=8, space=22
  usePaint(stage,at,(place,snap)=>{
    const points=pointsAt(frames,place), order=ranked(points,measure), goal=new Map<number,number>(), split=!all&&order.length>ends*2
    order.forEach(([i],n)=>{
      if (!split||n<ends) goal.set(i,n*step)
      else if (n>=order.length-ends) goal.set(i,(n-order.length+ends*2)*step+space)
    })
    const most=Math.max(scale.x*.25,...order.map(v=>Math.abs(v[1])))
    if (list.current) list.current.style.height=(split?ends*2*step+space:order.length*step)+'px'
    points.forEach((p,i)=>{
      const row=rows.current[i], to=goal.get(i), v=measured(p,measure)
      if (!row) return
      row.style.display=to===undefined||v===null?'none':''
      if (to===undefined||v===null) {spots.current.delete(i);return}
      const was=spots.current.get(i), now=was===undefined||snap?to:was+(to-was)*.18
      spots.current.set(i,now)
      row.style.transform=`translateY(${now.toFixed(1)}px)`
      const bar=row.querySelector<HTMLElement>('i')!, value=row.querySelector<HTMLElement>('b')!, half=Math.abs(v)/most*50
      Object.assign(bar.style,{left:(v>=0?50:50-half)+'%',width:half+'%',background:moveColor(p!.move)})
      value.textContent=flowNumber(v,digits(measure));value.className=direction(v)
    })
  },[frames,measure,scale,names,all,step])
  return <aside className="flow-rank" aria-label="流入流出排行"><div className="flow-rank-head"><h3>流入／流出排行</h3><button type="button" aria-pressed={all} onClick={()=>setAll(!all)}>{all?'只看前後 8 名':'全部產業'}</button></div>
    <p>{flowMeasures[measure].name}（{flowMeasures[measure].unit}），長條的顏色是漲跌</p>
    <ol ref={list}>{names.map((n,i)=><li key={n} ref={e=>{rows.current[i]=e}}><button type="button" className={i===picked?'picked':''} data-industry={n} onClick={()=>onPick(i)}><span>{n}</span><em aria-hidden><i/></em><b/></button></li>)}</ol></aside>
}

/** Every industry on every frame of the range: how long it kept going one way.
 *  The line is where the play head is. */
export function FlowGrid({stage,at,frames,names,measure,picked,onPick,onGo}:Drawn&{onGo:(frame:number,i:number)=>void}) {
  const [box,width]=useWidth<HTMLDivElement>(), canvas=useRef<HTMLCanvasElement>(null), line=useRef<HTMLDivElement>(null), row=17, cell=width/Math.max(1,frames.length)
  const [over,setOver]=useState<{n:number;i:number}|null>(null), most=useMemo(()=>rowScales(frames,measure),[frames,measure])
  useLayoutEffect(()=>{
    const node=canvas.current
    if (!node||!width) return
    const ratio=Math.min(2,window.devicePixelRatio||1), g=node.getContext('2d'), gap=cell>=5?1:0
    if (!g) return
    node.width=Math.round(width*ratio);node.height=Math.round(names.length*row*ratio);g.setTransform(ratio,0,0,ratio,0,0);g.clearRect(0,0,width,names.length*row)
    frames.forEach((f,n)=>f.points.forEach((p,i)=>{
      const v=measured(p,measure)
      if (v===null) return
      g.fillStyle=flowColor(v,most[i]??1);g.fillRect(n*cell,i*row,Math.max(.6,cell-gap),row-1)
    }))
  },[frames,names,measure,most,width,cell])
  usePaint(stage,at,place=>{if(line.current)line.current.style.transform=`translateX(${((place+.5)*cell).toFixed(1)}px)`},[frames,width,cell])
  const find=(e:{clientX:number;clientY:number})=>{
    const r=canvas.current!.getBoundingClientRect(), n=Math.floor((e.clientX-r.left)/cell), i=Math.floor((e.clientY-r.top)/row)
    return n>=0&&n<frames.length&&i>=0&&i<names.length?{n,i}:null
  }
  const point=over&&frames[over.n]?.points[over.i]
  return <div className="flow-grid"><h3>每一格的流入與流出</h3>
    <p>{over&&point?<><b>{names[over.i]}</b>　{frameLabel(frames[over.n].date)}　{flowMeasures[measure].name} <b className={direction(measured(point,measure))}>{flowNumber(measured(point,measure),digits(measure))}</b> {flowMeasures[measure].unit}　漲跌 <b className={direction(point.move)}>{flowNumber(point.move)}%</b></>
      :<>一列一個產業，由左到右是時間：紅色是流入，綠色是流出，灰色是差不多；深淺是和這個產業自己平常的幅度比。連成一片就是連續流入或流出，點一格就跳到那一天。</>}</p>
    <div className="flow-grid-body"><div className="flow-grid-names">{names.map((n,i)=><button key={n} type="button" className={i===picked?'picked':''} style={{height:row}} onClick={()=>onPick(i)}>{n}</button>)}</div>
      <div ref={box} className="flow-grid-cells" style={{height:names.length*row}}><canvas ref={canvas} role="img" aria-label="各產業在每一格的流入與流出" style={{width,height:names.length*row}}
        onMouseMove={e=>setOver(find(e))} onMouseLeave={()=>setOver(null)} onClick={e=>{const hit=find(e);if(hit)onGo(hit.n,hit.i)}}/>
        <div ref={line} className="flow-grid-now" aria-hidden/>{picked>=0&&<div className="flow-grid-row" aria-hidden style={{top:picked*row-1,height:row+1}}/>}</div></div></div>
}
