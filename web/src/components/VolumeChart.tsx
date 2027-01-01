import {tone,toneTheme} from '../theme-colors'
import type {KeyboardEvent, MouseEvent, PointerEvent} from 'react'
import {formatLots,formatPrice} from '../chart'
import {volumeColors,volumeRatioMax,type VolumePoint} from '../volume'
import {linePath} from './TechnicalPanels'
import {volumeBarLabels,type VolumeLabelValue} from '../volume-labels'

export function VolumeLabels({values,selectedKey,left,right,top,bottom,maximum}:{values:VolumeLabelValue[];selectedKey:string;left:number;right:number;top:number;bottom:number;maximum:number}) {
  // Light text on a dark halo in the dark theme; on the light page the halo
  // turns white, so the text turns dark (converting both would leave white on white).
  const label=toneTheme()==='light'?{fill:'#1c2430',halo:'#ffffff'}:{fill:'#fff',halo:'#10202b'}
  return <g data-testid="volume-percent-labels" pointerEvents="none" aria-label="五期均量百分比整數標示">{volumeBarLabels(values,selectedKey,{left,right,top,bottom},maximum).map(p=><text key={p.key} data-date={p.key} data-selected={p.key===selectedKey?'true':'false'} x={p.x} y={p.y} textAnchor="middle" dominantBaseline="central" fill={label.fill} stroke={label.halo} strokeWidth="2" paintOrder="stroke" fontSize="11" fontFamily="sans-serif">{p.text}</text>)}</g>
}

export function volumeTooltip(point?:VolumePoint){
  if(!point)return '成交量、均量及百分比 — · 此區間資料缺漏'
  return `成交量 ${formatLots(point.volume)} 張\n均5 ${formatLots(point.volumeMean)} 張${point.volumeMean==null?' · '+point.volumeReason:''}\n均20 ${formatLots(point.volumeMean20)} 張${point.volumeMean20==null?' · '+point.volumeMean20Reason:''}\n五期均量百分比 ${formatPrice(point.volumeRatio)}${point.volumeRatio==null?' · '+point.volumeReason:'%'}\n${point.volumeComparisonReason||({up:'量增',down:'量減',flat:'量平'}[point.volumeTone])}${point.volumeEstimated?' · 含估算':''}${point.forming?' · 未完成':''}`
}
export function VolumeReadout({point}:{point?:VolumePoint}){
  return <div className="volume-statistics">
    <span style={{color:volumeColors[point?.volumeTone||'flat']}}>成交量 <b>{formatLots(point?.volume)}</b> 張</span>
    <span style={{color:volumeColors.mean5}}>均5 <b>{formatLots(point?.volumeMean)}</b> 張</span>
    <span style={{color:volumeColors.mean20}}>均20 <b>{formatLots(point?.volumeMean20)}</b> 張</span>
    <span style={{color:volumeColors.ratio}}>五期均量百分比 <b>{formatPrice(point?.volumeRatio)}{point?.volumeRatio!=null?'%':''}</b></span>
    <small className="volume-status">{[point?.volumeRatio==null?point?.volumeReason:'',point?.volumeMean20==null?point?.volumeMean20Reason:'',point?.volumeComparisonReason,point?.volumeEstimated?'含估算':'',point?.forming?'未完成':'',!point?'此區間資料缺漏':''].filter(Boolean).join(' · ')||'量柱與前一根成交量比較'}</small>
  </div>
}
export function VolumeRatioOverlay({values,x,plot}:{values:(number|null)[];x:(i:number)=>number;plot:{width:number;height:number;left:number;right:number;top:number;bottom:number}}){
  const max=volumeRatioMax(values),y=(v:number)=>plot.top+(1-v/max)*(plot.height-plot.top-plot.bottom)
  return <g data-testid="volume-ratio-overlay" pointerEvents="none" aria-label="五期均量百分比，左側刻度">
    {[...new Set([0,100,max])].map(v=><text key={v} x={plot.left<20?plot.left+2:plot.left-7} y={plot.left<20?y(v)-3:y(v)+4} textAnchor={plot.left<20?'start':'end'} fill={volumeColors.ratio} fontSize="10">{v}%</text>)}
    <line x1={plot.left} x2={plot.width-plot.right} y1={y(100)} y2={y(100)} stroke={volumeColors.ratio} strokeOpacity=".4" strokeDasharray="5 5"/>
    <path d={linePath(values,x,y)} fill="none" stroke={volumeColors.ratio} strokeWidth="1.5"/>
  </g>
}
/** compact: the phone's, whose numbers are in the line above it. */
export function VolumePlot({compact=false,keys,points,selectedKey,width,height,left,right,inspecting,onHover,onLeave,onPin,onKeyboard}:{compact?:boolean;keys:string[];points:Map<string,VolumePoint>;selectedKey:string;width:number;height:number;left:number;right:number;inspecting:boolean;onHover:(e:PointerEvent<SVGSVGElement>)=>void;onLeave:()=>void;onPin:(e:MouseEvent<SVGSVGElement>)=>void;onKeyboard:(e:KeyboardEvent<SVGSVGElement>)=>void}){
  const list=keys.map(key=>points.get(key)),max=Math.max(1,...list.flatMap(p=>[p?.volume??0,p?.volumeMean??0,p?.volumeMean20??0]))*1.12
  const top=compact?4:12,bottom=compact?3:20,step=(width-left-right)/keys.length,x=(i:number)=>left+(i+.5)*step,y=(v:number)=>top+(1-v/max)*(height-top-bottom),selected=keys.indexOf(selectedKey)
  return <svg viewBox={`0 0 ${width} ${height}`} className="combined-volume-plot" data-testid="volume-plot" role="img" tabIndex={0} aria-label="成交量（張），均5與均20；與K線同步，左右鍵選取" onPointerMove={onHover} onPointerLeave={onLeave} onClick={onPin} onKeyDown={onKeyboard}>
    {(compact?[1]:[0,.5,1]).map(f=><g key={f}><line x1={left} x2={width-right} y1={y(max*f)} y2={y(max*f)} stroke={tone('#243248')}/><text x={width-right+7} y={y(max*f)+(compact?6:4)} fill={tone('#8da1bb')} fontSize="10">{(max*f/1000).toLocaleString('zh-TW',{maximumFractionDigits:1,notation:'compact'})}</text></g>)}
    {list.map((p,i)=>p?.volume!=null?<rect key={keys[i]} data-date={keys[i]} data-tone={p.volumeTone} x={x(i)-step*.35} y={y(p.volume)} width={Math.max(.35,step*.7)} height={Math.max(.5,y(0)-y(p.volume))} fill={volumeColors[p.volumeTone]} opacity=".75"/>:null)}
    {(['volumeMean','volumeMean20'] as const).map((key,i)=><path key={key} data-testid={i?'volume-ma20':'volume-ma5'} d={linePath(list.map(p=>p?.[key]??null),x,y)} fill="none" stroke={i?volumeColors.mean20:volumeColors.mean5} strokeWidth="1.5" pointerEvents="none"/>)}
    {!compact&&<VolumeLabels values={keys.map((key,i)=>({key,volume:list[i]?.volume,ratio:list[i]?.volumeRatio}))} selectedKey={selectedKey} left={left} right={width-right} top={top} bottom={height-bottom} maximum={max}/>}
    {inspecting&&selected>=0&&<line x1={x(selected)} x2={x(selected)} y1={top} y2={height-bottom} stroke={tone('#9aabc5')} strokeDasharray="3 4" pointerEvents="none"/>}
  </svg>
}
