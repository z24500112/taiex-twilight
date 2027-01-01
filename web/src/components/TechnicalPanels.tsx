import {tone} from '../theme-colors'
import { SubchartTooltip, subchartPoint, type TooltipPoint } from './SubchartTooltip'
import { AdminOnly } from './AdminOnly'
import {holderCoverage,weeklyStepPath,holderChangeSegments,layoutHolderChangeLabels,holderChangeTooltip,formatHolderChange,holderSeriesNames} from "../holder-chart"
import { usePanelLayout } from './WorkbenchTools'
import { phonePanels, type PhonePanel } from '../phone'
import { Term, GlossaryText } from './Glossary'
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { formatPrice } from '../chart'
import { hornNames, hornReadout, type TechnicalPoint, type TechnicalSettings } from '../technical'
import { marginLevelNames, type MarginChartLevels } from '../margin-ratio'

export function linePath(values:(number|null)[],x:(i:number)=>number,y:(v:number)=>number){return values.map((v,i)=>v==null?'':`${i===0||values[i-1]==null?'M':'L'}${x(i)},${y(v)}`).join(' ')}
export function BollingerLines({keys,points,x,y}:{keys:string[];points:Map<string,TechnicalPoint>;x:(i:number)=>number;y:(v:number)=>number}){
 const bands=keys.map(key=>points.get(key));const regions:string[]=[];let segment:number[]=[]
 function finish(){if(segment.length){regions.push(segment.map((i,j)=>`${j?'L':'M'}${x(i)},${y(bands[i]!.upper!)}`).join(' ')+[...segment].reverse().map(i=>`L${x(i)},${y(bands[i]!.lower!)}`).join(' ')+'Z');segment=[]}}
 bands.forEach((p,i)=>{if(p?.upper!=null&&p.lower!=null)segment.push(i);else finish()});finish()
 return <g aria-label="布林軌道" pointerEvents="none">{regions.map((d,i)=><path key={i} d={d} fill={tone('#81a9dc')} opacity=".07"/>)}{(['upper','middle','lower'] as const).map(k=><path key={k} d={linePath(bands.map(p=>p?.[k]??null),x,y)} fill="none" stroke={k==='middle'?tone('#acbbd6'):tone('#7b9dcc')} strokeDasharray={k==='middle'?'4 3':undefined} strokeWidth="1.2"/>)}</g>
}
/** Which of the member's switches a panel is under. */
const switches:Partial<Record<PhonePanel,keyof TechnicalSettings>>={holders:'showHolders',retail:'showRetail',margin_ratio:'showMarginRatio',bandwidth:'showBandwidth',kd:'showKD',macd:'showMACD'}
/** compact: on a phone, `height` high, with what there is to explain below it;
 *  `only`: the one the member looks at, switched on or not. */
export function TechnicalPanels({keys,points,settings:chosen,compact=false,only,height:given,onHornLookbackChange,selectedKey,plotLeft=12,plotRight=65,inspecting=true,onHover,onLeave,onPin,onKeyboard,marginLevels}:{compact?:boolean;only?:PhonePanel;height?:number;keys:string[];points:Map<string,TechnicalPoint>;settings:TechnicalSettings;marginLevels?:MarginChartLevels|null;onHornLookbackChange?:(value:TechnicalSettings['hornLookback'])=>void;selectedKey:string;plotLeft?:number;plotRight?:number;inspecting?:boolean;onHover:(key:string)=>void;onLeave:()=>void;onPin:(key:string)=>void;onKeyboard:(e:KeyboardEvent<SVGSVGElement>)=>void}){
 const layout=usePanelLayout()
 const settings=only&&switches[only]?{...chosen,[switches[only]!]:true}:chosen
 const [active,setActive]=useState<{panel:string;point:TooltipPoint}|null>(null)
 const ref=useRef<HTMLDivElement>(null),[width,setWidth]=useState(900)
 useEffect(()=>{if(!ref.current)return;const o=new ResizeObserver(e=>setWidth(Math.max(240,e[0].contentRect.width)));o.observe(ref.current);return()=>o.disconnect()},[keys.length>0])
 if(!keys.length)return null
 const list=keys.map(k=>points.get(k)),selected=points.get(selectedKey),index=keys.indexOf(selectedKey),height=given??layout.height,left=plotLeft,right=plotRight,top=compact?6:15,bottom=compact?14:24,step=(width-left-right)/keys.length
 const x=(i:number)=>left+(i+.5)*step
 const hornSize=Math.min(5,step*.44)
 const holderSegments=settings.showHolders?holderChangeSegments(list):[]
 const retailSegments=settings.showRetail?holderChangeSegments(list,['retail100','retail200','retail400']):[]
 // 散戶持股比例不在副圖順序設定裡，永遠緊接在大戶持股比例下方。
 const panelRank=(id:string)=>id==='retail'?layout.order.indexOf('holders')+.5:layout.order.indexOf(id)
 const panels=[...(settings.showHolders?[{id:'holders',name:'大戶持股比例（週）',lines:['holder400','holder1000'] as const,colors:[tone('#edbd77'),tone('#83bafa')]}]:[]),...(settings.showRetail?[{id:'retail',name:'散戶持股比例（週）',lines:['retail100','retail200','retail400'] as const,colors:[tone('#b99eeb'),tone('#7fd1d8'),tone('#e68bbf')]}]:[]),...(settings.showMarginRatio?[{id:'margin_ratio',name:'資券占股本比例',lines:['marginRatio','shortRatio','marginAverageHigh'] as const,colors:[tone('#ee7f87'),tone('#62c7aa'),tone('#edbd77')]}]:[]),...(settings.showBandwidth?[{id:'bandwidth',name:'布林帶寬（國際）／壓縮',lines:['bandwidth','threshold'] as const,colors:[tone('#b99eeb'),tone('#788aa2')]}]:[]),...(settings.showKD?[{id:'kd',name:'KD',lines:['k','d','rsv'] as const,colors:[tone('#edbd77'),tone('#83bafa'),tone('#b99eeb')]}]:[]),...(settings.showMACD?[{id:'macd',name:'MACD',lines:['dif','signal'] as const,colors:[tone('#edbd77'),tone('#83bafa')]}]:[])]
 function keyAt(event:React.PointerEvent<SVGSVGElement>|React.MouseEvent<SVGSVGElement>, plotOnly=false) {
   const rect=event.currentTarget.getBoundingClientRect()
   const px=(event.clientX-rect.left)/rect.width*width, py=(event.clientY-rect.top)/rect.height*height
   if(px<left || px>=width-right || (plotOnly && (py<top || py>=height-bottom))) return null
   return keys[Math.floor((px-left)/step)]
 }
 function move(event:React.PointerEvent<SVGSVGElement>, panel:string) {
   const key=keyAt(event,true)
   if(!key || event.pointerType==='touch'){
     setActive(null)
     onLeave()
     return
   }
   setActive({panel,point:subchartPoint(event)})
   onHover(key)
 }
 return <div ref={ref} className="technical-panels">{panels.filter(p=>!only||p.id===only).sort((a,b)=>panelRank(a.id)-panelRank(b.id)).map(panel=>{
   // 大戶與散戶持股比例的各條線都是占總股數的百分比，各自用可見區間的最小、最大值定刻度。
   const values=list.flatMap(p=>p?[...panel.lines.map(k=>p[k]),...(panel.id==='macd'?[p.osc]:[])]:[]).filter((v):v is number=>v!=null)
   let min=panel.id==='kd'?0:Math.min(0,...values),max=panel.id==='kd'?100:Math.max(0,...values);if(min===max){min-=1;max+=1};if(panel.id!=='kd'){const padding=(max-min)*.1;min-=padding;max+=padding}
   if((panel.id==='holders'||panel.id==='retail')&&values.length){min=Math.max(0,Math.min(...values)-1);max=Math.min(100,Math.max(...values)+1)}
   if(panel.id==='margin_ratio'){min=0;max=values.length?Math.max(...values)*1.15||1:1}
   const weekly=holderCoverage(list)
   const y=(v:number)=>top+(max-v)/(max-min)*(height-top-bottom)
   const changeSegments=panel.id==='holders'?holderSegments:panel.id==='retail'?retailSegments:[]
   const changeLabels=changeSegments.length?layoutHolderChangeLabels(changeSegments,x,y,{left,right:width-right,top:2,bottom:height-bottom},selected?.holderDate):[]
   const readings=<span>{panel.lines.map((k,i)=><small key={k} style={{color:panel.colors[i]}}><Term term={({volumeMean:'五期均量（張）',volumeRatio:'量比%',holder400:'400張以上%',holder1000:'1,000張以上%',marginRatio:'融資%',shortRatio:'融券%',marginAverageHigh:'平均高點%',retail100:'散戶100張以下%',retail200:'散戶200張以下%',retail400:'散戶400張以下%',bandwidth:'帶寬%',threshold:'壓縮門檻%',k:'K',d:'D',rsv:'RSV',dif:'DIF',signal:'訊號'} as Record<string,string>)[k]} description={k==='bandwidth'?'布林上下軌差距除以中線，顯示百分比':k==='threshold'?'最近有效帶寬的指定低分位數':k==='retail100'||k==='retail200'||k==='retail400'?`集保股權分散表中持股 ${k.slice(6)} 張以下的股東合計占總股數的比例，每週更新一次`+(k==='retail400'?'；與 400 張以上合計約為全部股數':''):undefined}/> {formatPrice(selected?.[k]==null?null:selected[k])}　</small>)}{panel.id==='macd'&&<small><Term term="OSC"/> {formatPrice(selected?.osc)}</small>}{panel.id==='bandwidth'&&<small>{selected?.squeeze==null?'壓縮判定資料不足':selected.squeeze?'壓縮':'未壓縮'}</small>}</span>
   const notes=<>
   {panel.id==='bandwidth'&&<div className="horn-legend">
     <span>布林 {settings.bollPeriod} 期／{settings.bollDeviation} 倍</span>
     <label className="horn-lookback" title="P2 使用 20 期、2 倍標準差。前一根帶寬排名在最低 20% 內，當根收盤觸及或越過同向外移的軌道即顯示標記。">P2 喇叭回看
       <select value={settings.hornLookback} disabled={!onHornLookbackChange} onChange={e=>onHornLookbackChange?.(e.target.value==='120'?120:60)}>
         <option value={60}>60 根</option><option value={120}>120 根</option>
       </select>
     </label>
     <span className="horn-bull">▲ {hornNames.bull}</span><span className="horn-bear">▼ {hornNames.bear}</span>
     <strong>{hornReadout(selected)}</strong>
   </div>}
   {panel.id==='margin_ratio'&&<small>{selected?.marginLevel&&marginLevelNames[selected.marginLevel]?<b className={'badge '+marginLevelNames[selected.marginLevel].badge}>{marginLevelNames[selected.marginLevel].label}</b>:null} 占股本＝餘額 ÷ 交易所發行股數{marginLevels?` · ${marginLevels.tierName||'未分級'}門檻：危險 ${marginLevels.danger}%、極度危險 ${marginLevels.extreme}% · 平均高點：左右各 5 根的確定高點中融資 ${marginLevels.floor}% 以上的最近 ${marginLevels.count} 次`:''}{selected&&selected.marginRatio==null?' · 這一天沒有融資資料':''}</small>}
   {panel.id==='holders'&&<small>可見區間 {weekly.count} 週{weekly.count>0?`（${weekly.from} — ${weekly.to}）`:''}{weekly.count===1?' · 此區間只有一週，請擴大 K 線範圍查看趨勢':''} · 統計日 {selected?.holderDate||'—'} · 400張 {selected?.holder400People??'—'}戶／週增減 {formatHolderChange(selected?.holder400Change)} · 1,000張 {selected?.holder1000People??'—'}戶／週增減 {formatHolderChange(selected?.holder1000Change)} · {selected?.holderReason||(!selected?.holderDate?'未取得週統計':'週資料')}<AdminOnly>，歷史發布時間未驗證</AdminOnly></small>}
   {panel.id==='retail'&&<small>集保持股 100、200、400 張以下的股東合計占總股數，每週更新；400 張以下與大戶的 400 張以上合計約為全部股數 · 統計日 {selected?.holderDate||'—'}{([100,200,400] as const).map(n=>` · ${n}張以下 ${selected?.[`retail${n}People`]?.toLocaleString('zh-TW')??'—'}戶／週增減 ${formatHolderChange(selected?.[`retail${n}Change`])}`).join('')}{selected?.holderDate&&selected.retail100==null&&selected.retail400==null?' · 這一週缺少小額持股級距':''}</small>}</>
   const plot=<svg viewBox={`0 0 ${width} ${height}`} role="img" tabIndex={0} aria-label={`${panel.name}，與K線同步；左右鍵選取`} onPointerMove={e=>move(e,panel.id)} onPointerLeave={()=>{setActive(null);onLeave()}} onClick={e=>{const key=keyAt(e);if(key)onPin(key)}} onKeyDown={onKeyboard}>
   {[0,.5,1].map(t=><g key={t}><line x1={left} x2={width-right} y1={y(min+(max-min)*t)} y2={y(min+(max-min)*t)} stroke={tone('#243248')}/><text x={width-right+7} y={y(min+(max-min)*t)+4} fill={tone('#8da1bb')} fontSize="10">{formatPrice(min+(max-min)*t)}</text></g>)}
   {panel.id==='margin_ratio'&&marginLevels&&([['危險',marginLevels.danger],['極度危險',marginLevels.extreme]] as const).filter(([,v])=>v<=max).map(([name,v])=><g key={name}><line x1={left} x2={width-right} y1={y(v)} y2={y(v)} stroke={tone(name==='危險'?'#c9a03c':'#db6778')} strokeDasharray="4 4"/><text x={left+4} y={y(v)-3} fill={tone(name==='危險'?'#c9a03c':'#db6778')} fontSize="10">{name} {v}%</text></g>)}
   {panel.id==='kd'&&[20,80].map(v=><line key={v} x1={left} x2={width-right} y1={y(v)} y2={y(v)} stroke={tone('#697c99')} strokeDasharray="4 4"/>)}
   {panel.id==='bandwidth'&&list.map((p,i)=>p?.squeeze?<rect key={keys[i]} x={x(i)-step/2} y={top} width={step} height={height-top-bottom} fill={tone('#a37ce1')} opacity=".15"/>:null)}
   {panel.id==='macd'&&list.map((p,i)=>p?.osc!=null?<rect key={keys[i]} x={x(i)-Math.min(step*.7,12)/2} y={Math.min(y(0),y(p.osc))} width={Math.min(step*.7,12)} height={Math.max(.6,Math.abs(y(p.osc)-y(0)))} fill={p.osc>=0?tone('#db6778'):tone('#4fb58b')}/>:null)}
   {panel.lines.map((key,i)=><path key={key} data-line={key} d={(panel.id==='holders'||panel.id==='retail'||key==='marginAverageHigh'?weeklyStepPath:linePath)(list.map(p=>p?.[key]??null),x,y)} fill="none" stroke={panel.colors[i]} strokeWidth="1.4" strokeDasharray={key==='marginAverageHigh'?'6 3':undefined}/>)}
   {panel.id==='bandwidth'&&list.map((p,i)=>{
     if(!p || (p.horn!=='bull' && p.horn!=='bear'))return null
     const direction=p.horn==='bull'?1:-1
     return <path key={keys[i]} data-horn={p.horn} data-key={keys[i]} aria-label={`${keys[i]} ${hornNames[p.horn]}`}
       className={`horn-${p.horn}`} fill="currentColor" pointerEvents="none" d="M0,-1 L1,1 L-1,1 Z"
       transform={`translate(${x(i)} ${y(p.bandwidth ?? 0)}) scale(${hornSize} ${direction*hornSize})`}/>
   })}
   {(panel.id==='holders'||panel.id==='retail')&&panel.lines.map((key,k)=>list.map((p,i)=>p?.[key]!=null&&(i===0||p.holderDate!==list[i-1]?.holderDate)?<circle key={`${key}-${i}`} cx={x(i)} cy={y(p[key]!)} r="2.5" fill={panel.colors[k]} pointerEvents="none"/>:null))}
   {changeLabels.map(label=><text key={`${label.series}-${label.toDate}`} className={`holder-change-label ${label.tone}`} x={label.x} y={label.y} textAnchor="middle" fontSize="11" pointerEvents="none" data-series={label.series} aria-label={`${holderSeriesNames[label.series]} ${label.fromDate} 至 ${label.toDate}，${label.text}`}><title>{`${label.fromDate} → ${label.toDate}`}</title>{label.text}</text>)}
   {inspecting&&index>=0&&<line x1={x(index)} x2={x(index)} y1={top} y2={height-bottom} stroke={tone('#9aabc5')} strokeDasharray="3 4"/>}
   <text x={left} y={height-5} fill={tone('#7f93ae')} fontSize="10">{keys[0].replace('T',' ').slice(0,16)}</text><text x={width-right} y={height-5} textAnchor="end" fill={tone('#7f93ae')} fontSize="10">{keys.at(-1)?.replace('T',' ').slice(0,16)}</text>
   </svg>
   if(compact)return <section data-panel={panel.id} key={panel.id} className="phone-panel" data-visible-from={keys[0]} data-visible-to={keys.at(-1)}>
    <p className="phone-panel-head"><b>{phonePanels.find(([id])=>id===panel.id)?.[1]}</b>{readings}</p>{plot}
    {['bandwidth','margin_ratio','holders','retail'].includes(panel.id)&&<details className="phone-panel-note"><summary>{panel.name}的說明</summary>{notes}</details>}</section>
   return <section data-panel={panel.id} key={panel.id} className="technical-subpanel" data-visible-from={keys[0]} data-visible-to={keys.at(-1)}><div className="technical-panel-title"><b><GlossaryText text={panel.name}/></b><time>{selectedKey.replace("T"," ").slice(0,16)}</time>{readings}
   {notes}</div>
   {plot}{active?.panel===panel.id&&<SubchartTooltip point={active.point}>{selectedKey.replace('T',' ').slice(0,16)} · {panel.name}{'\n'}{panel.lines.map(k=>`${({volumeMean:'五期均量（張）',volumeRatio:'量比%',holder400:'400張以上%',holder1000:'1,000張以上%',marginRatio:'融資%',shortRatio:'融券%',marginAverageHigh:'平均高點%',retail100:'散戶100張以下%',retail200:'散戶200張以下%',retail400:'散戶400張以下%',bandwidth:'帶寬%',threshold:'壓縮門檻%',k:'K',d:'D',rsv:'RSV',dif:'DIF',signal:'訊號線'} as Record<string,string>)[k]}: ${formatPrice(selected?.[k]==null?null:selected[k])}`).join(' · ')}{panel.id==='holders'?'\n'+holderChangeTooltip(selected):''}{panel.id==='retail'?'\n'+([100,200,400] as const).map(n=>`${n}張以下週增減：${formatHolderChange(selected?.[`retail${n}Change`])}`).join('\n'):''}{panel.id==='macd'?` · OSC: ${formatPrice(selected?.osc)}`:''}{panel.id==='bandwidth'?` · ${selected?.squeeze==null?'壓縮判定資料不足':selected.squeeze?'壓縮':'未壓縮'} · ${hornReadout(selected)}`:''}{!selected?' · 此區間資料缺漏':''}</SubchartTooltip>}</section>
 })}</div>
}
