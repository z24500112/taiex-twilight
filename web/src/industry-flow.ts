import {treemap,type Rect} from './heatmap.ts'

// 資金流向's figures, apart from its markup (user, 2026-12-24: the money
// between industries, played by day or by month like an animation).

/** Million NT dollars traded, the move in percent, the net buying of the
 *  foreign investors, the trusts, the dealers and the top fifteen brokers
 *  (million), and the stocks up, down and traded: internal/industryflow. */
export type FlowValues = (number|null)[]
export type FlowFrame = {date:string;days?:number;values:(FlowValues|null)[]}
export type Flow = {unit:'day'|'month';industries:string[];frames:FlowFrame[]}
export type FlowToday = {date:string;live:boolean;time:string|null;values:Record<string,FlowValues>}

/** 'week' moves a day at a time and shows the five days up to it together. */
export type FlowUnit = 'week'|'day'|'month'
export type FlowMeasure = 'share'|'inst'|'foreign'|'trust'|'broker'
export const flowMeasures:Record<FlowMeasure,{name:string;short:string;unit:string}> = {
  share:{name:'成交占比變化',short:'占比變化',unit:'個百分點'},
  inst:{name:'法人買賣超',short:'法人',unit:'億'},
  foreign:{name:'外資買賣超',short:'外資',unit:'億'},
  trust:{name:'投信買賣超',short:'投信',unit:'億'},
  broker:{name:'主力買賣超',short:'主力',unit:'億'},
}

/** One industry in a frame. Money in 億; `amount` a day's average. */
export type FlowPoint = {amount:number;share:number;delta:number|null;move:number|null;foreign:number|null;trust:number|null;inst:number|null;broker:number|null;up:number;down:number;stocks:number}
/** `from`..`to` are the days it covers. `partial`: the institutions or the
 *  brokers of its last day are not in yet. */
export type PlayFrame = {date:string;from:string;to:string;live:boolean;partial:boolean;points:(FlowPoint|null)[]}

/** The frames with today's in its place: live figures give way to the day's own. */
export function withToday(flow:Flow,today:FlowToday|null|undefined):Flow {
  if (!today||flow.unit!=='day') return flow
  const last=flow.frames.at(-1)
  if (last&&last.date>today.date||last?.date===today.date&&today.live) return flow
  const extra=Object.keys(today.values).filter(name=>!flow.industries.includes(name)), industries=[...flow.industries,...extra]
  const frames=(last?.date===today.date?flow.frames.slice(0,-1):flow.frames).map(f=>extra.length?{...f,values:[...f.values,...extra.map(()=>null)]}:f)
  return {...flow,industries,frames:[...frames,{date:today.date,values:industries.map(name=>today.values[name]??null)}]}
}

const total = (f:FlowFrame) => f.values.reduce((sum,v)=>sum+(v?.[0]??0),0)
const sum = (list:(number|null|undefined)[]):number|null => {const known=list.filter((v):v is number=>v!=null);return known.length?known.reduce((a,b)=>a+b,0):null}

/** What each frame of the last `range` shows: an industry's part of what the
 *  market traded beside its part over the twenty days (three months) before. */
export function playFrames(flow:Flow,unit:FlowUnit,range:number,live=''):PlayFrame[] {
  const span=unit==='week'?5:1, before=unit==='month'?3:20, totals=flow.frames.map(total), out:PlayFrame[]=[]
  // At least half of the days to compare with, as at the very beginning.
  for (let n=Math.max(span-1+Math.ceil(before/2),flow.frames.length-range);n<flow.frames.length;n++) {
    const window=flow.frames.slice(n-span+1,n+1), all=totals.slice(n-span+1,n+1).reduce((a,b)=>a+b,0), first=n-span+1
    const base=flow.frames.slice(Math.max(0,first-before),first), baseTotals=totals.slice(Math.max(0,first-before),first)
    const points=flow.industries.map((_,i):FlowPoint|null=>{
      const own=window.map(f=>f.values[i]), traded=sum(own.map(v=>v?.[0]))
      if (!traded||!all) return null
      const share=traded/all*100, past=base.map((f,k)=>baseTotals[k]?(f.values[i]?.[0]??0)/baseTotals[k]*100:0)
      const nets=[2,3,4,5].map(k=>{const v=sum(own.map(x=>x?.[k]));return v===null?null:v/100})
      const moves=own.map(v=>v?.[1]).filter((v):v is number=>v!=null), last=own.at(-1)
      return {amount:traded/100/(unit==='month'?window[0].days||1:own.filter(Boolean).length||1),share,delta:past.length?share-past.reduce((a,b)=>a+b,0)/past.length:null,
        move:moves.length?(moves.reduce((a,b)=>a*(1+b/100),1)-1)*100:null,foreign:nets[0],trust:nets[1],inst:sum(nets.slice(0,3)),broker:nets[3],up:last?.[6]??0,down:last?.[7]??0,stocks:last?.[8]??0}
    })
    const end=flow.frames[n], known=end.values.filter(Boolean)
    out.push({date:end.date,from:unit==='month'?end.date+'-01':window[0].date,to:unit==='month'?monthEnd(end.date):end.date,live:end.date===live,
      partial:known.length>0&&(known.every(v=>v![2]==null)||known.every(v=>v![5]==null)),points})
  }
  return out
}

export const monthEnd = (month:string) => new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10)
export const measured = (p:FlowPoint|null|undefined,m:FlowMeasure):number|null => p?p[m==='share'?'delta':m]:null

/** The scales of a range: wide enough for nearly all of it, so that one wild
 *  day does not squeeze the rest; what is beyond stays at the edge. */
export type FlowScale = {x:number;y:number;amount:number}
export function flowScale(frames:PlayFrame[],m:FlowMeasure):FlowScale {
  const points=frames.flatMap(f=>f.points).filter((p):p is FlowPoint=>!!p)
  const most=(list:(number|null)[],part:number)=>{const s=list.filter((v):v is number=>v!==null).map(Math.abs).sort((a,b)=>a-b);return s.length?s[Math.min(s.length-1,Math.floor(s.length*part))]:0}
  return {x:most(points.map(p=>measured(p,m)),.985)*1.15||1,y:most(points.map(p=>p.move),.985)*1.15||1,amount:most(points.map(p=>p.amount),.998)||1}
}

const mix = (a:number|null,b:number|null,t:number) => a===null?b:b===null?a:a+(b-a)*t
/** An industry between two frames, for the drawing alone. */
export function between(a:FlowPoint|null,b:FlowPoint|null,t:number):FlowPoint|null {
  if (!a||!b) return t<.5?a:b
  const out={...a} as Record<string,number|null>
  for (const k of Object.keys(a) as (keyof FlowPoint)[]) out[k]=mix(a[k],b[k],t)
  return out as FlowPoint
}
export function pointsAt(frames:PlayFrame[],at:number):(FlowPoint|null)[] {
  const k=Math.max(0,Math.min(frames.length-1,Math.floor(at))), t=at-k, next=frames[k+1]
  return t>0&&next?frames[k].points.map((p,i)=>between(p,next.points[i],t)):frames[k]?.points??[]
}

/** The industries by a measure, the most bought first; unknown ones left out. */
export const ranked = (points:(FlowPoint|null)[],m:FlowMeasure):[number,number][] =>
  points.map((p,i):[number,number|null]=>[i,measured(p,m)]).filter((x):x is [number,number]=>x[1]!==null).sort((a,b)=>b[1]-a[1]||a[0]-b[0])

/** What is a lot for each industry: nine in ten of its frames are under it.
 *  The grid colours a row by its own, or only the biggest would show. */
export function rowScales(frames:PlayFrame[],m:FlowMeasure):number[] {
  return (frames[0]?.points??[]).map((_,i)=>{
    const s=frames.map(f=>measured(f.points[i],m)).filter((v):v is number=>v!==null).map(Math.abs).sort((a,b)=>a-b)
    return s.length?s[Math.min(s.length-1,Math.floor(s.length*.9))]||1:1
  })
}
/** From grey at nothing to full red for bought, green for sold. */
export function flowColor(v:number,most:number):string {
  const t=Math.sqrt(Math.min(1,Math.abs(v)/most)), to=v>0?[220,38,47]:[26,140,82], from=[62,73,90]
  return `rgb(${from.map((c,i)=>Math.round(c+(to[i]-c)*t*t)).join()})`
}

/** How many frames in a row, up to `k`, an industry went the way it goes now. */
export function streak(frames:PlayFrame[],k:number,i:number,m:FlowMeasure):number {
  const way=Math.sign(measured(frames[k]?.points[i],m)??0)
  if (!way) return 0
  let n=0
  while (k-n>=0&&Math.sign(measured(frames[k-n].points[i],m)??0)===way) n++
  return n
}

/** Each industry's block in a frame, by what it traded. */
export function flowBlocks(points:(FlowPoint|null)[],width:number,height:number):(Rect|null)[] {
  const order=points.map((p,i)=>({i,v:p?.amount??0})).filter(x=>x.v>0).sort((a,b)=>b.v-a.v), out:(Rect|null)[]=points.map(()=>null)
  treemap(order.map(x=>x.v),{x:0,y:0,width,height}).forEach((r,n)=>{out[order[n].i]=r})
  return out
}
export const mixRect = (a:Rect|null,b:Rect|null,t:number):Rect|null => !a||!b?(t<.5?a:b):
  {x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,width:a.width+(b.width-a.width)*t,height:a.height+(b.height-a.height)*t}

/** +12.3, −4: a sign for either way, fewer decimals the bigger it is. */
export function flowNumber(v:number|null|undefined,digits=2):string {
  if (v==null||!Number.isFinite(v)) return '—'
  const size=Math.abs(v), text=size.toLocaleString('en-US',{minimumFractionDigits:0,maximumFractionDigits:size>=100?0:size>=10?Math.min(1,digits):digits})
  return Number(text.replaceAll(',',''))===0?'0':(v>0?'+':'−')+text
}
export const frameLabel = (date:string) => date.length===7?date.replace('-','/'):`${date.replaceAll('-','/')}（週${'日一二三四五六'[new Date(date+'T00:00:00Z').getUTCDay()]}）`

/** The next place of the play head after `seconds`, and whether it goes on. */
export function advance(at:number,seconds:number,perSecond:number,frames:number,loop:boolean):{at:number;on:boolean} {
  const last=frames-1, next=at+Math.max(0,Math.min(.1,seconds))*perSecond
  if (last<=0) return {at:0,on:false}
  return next<last?{at:next,on:true}:loop?{at:0,on:true}:{at:last,on:false}
}
