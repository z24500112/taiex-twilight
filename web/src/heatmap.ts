// 熱力圖's figures, apart from its markup: the market by industry, each an
// area of what traded (or of market value) with its own change.

export type HeatRow = {symbol:string;name:string;kind:string;market:string;industry:string;value:number;close:number|null;change:number|null;change_rate:number|null
  total_volume:number|null;total_amount:number|null;market_value:number|null;market_value_date?:string|null;watched?:boolean;source_time?:string;trading_date?:string}
export type HeatGroup = {name:string;value:number;change:number|null;up:number;down:number;count:number;shown:HeatRow[]
  /** The stocks too small to draw, as one tile, so that the industry keeps its area. */
  rest:{count:number;value:number;change:number|null}|null}
export type HeatSummary = {up:number;flat:number;down:number;limitUp:number;limitDown:number;amount:number;at:string}

const finite = (v:unknown):number|null => v==null||v===''||!Number.isFinite(Number(v))?null:Number(v)

/** The change of an area: its stocks' changes by their size in it. */
export function areaChange(rows:HeatRow[]):number|null {
  let sum=0,weight=0
  for (const r of rows) {const change=finite(r.change_rate);if(change!==null){sum+=change*r.value;weight+=r.value}}
  return weight>0?sum/weight:null
}

/** The industries by size. The `limit` biggest stocks of the market are drawn
 *  on their own, and any that `keep` asks for (a search); an industry's
 *  others share a tile. */
export function heatGroups(rows:HeatRow[],limit=Infinity,keep:(r:HeatRow)=>boolean=()=>false):HeatGroup[] {
  const sorted=[...rows].sort((a,b)=>b.value-a.value), own=new Set(sorted.filter((r,i)=>i<limit||keep(r)))
  const groups=new Map<string,HeatRow[]>()
  for (const r of sorted) {const list=groups.get(r.industry);if(list)list.push(r);else groups.set(r.industry,[r])}
  return [...groups].map(([name,list])=>{
    const small=list.filter(r=>!own.has(r)), alone=small.length===1
    return {name,value:list.reduce((sum,r)=>sum+r.value,0),change:areaChange(list),count:list.length,
      up:list.filter(r=>(finite(r.change_rate)??0)>0).length,down:list.filter(r=>(finite(r.change_rate)??0)<0).length,
      shown:alone?list:list.filter(r=>own.has(r)),
      rest:small.length&&!alone?{count:small.length,value:small.reduce((sum,r)=>sum+r.value,0),change:areaChange(small)}:null}
  }).sort((a,b)=>b.value-a.value)
}

const tick = (price:number) => price<10?0.01:price<50?0.05:price<100?0.1:price<500?0.5:price<1000?1:5
/** A listed stock's daily limit from the close before: ten percent, to the tick. */
export function limitPrice(previous:number,up:boolean):number {
  const raw=previous*(up?1.1:0.9), step=tick(raw), n=raw/step
  return Number(((up?Math.floor(n+1e-6):Math.ceil(n-1e-6))*step).toFixed(2))
}
function atLimit(r:HeatRow):number {
  const close=finite(r.close),change=finite(r.change)
  if (close===null||change===null||!change||r.kind!=='stock'||r.market!=='twse'&&r.market!=='tpex') return 0
  return Math.abs(close-limitPrice(close-change,change>0))<1e-6?Math.sign(change):0
}

export function heatSummary(rows:HeatRow[]):HeatSummary {
  const out={up:0,flat:0,down:0,limitUp:0,limitDown:0,amount:0,at:''}
  for (const r of rows) {
    const change=finite(r.change_rate),limit=atLimit(r)
    if (change!==null) out[change>0?'up':change<0?'down':'flat']++
    if (limit>0) out.limitUp++
    if (limit<0) out.limitDown++
    out.amount+=finite(r.total_amount)??0
    if (r.source_time&&(!out.at||Date.parse(r.source_time)>Date.parse(out.at))) out.at=r.source_time
  }
  return out
}

export type Rect = {x:number;y:number;width:number;height:number}

/** Areas in proportion to `values` (biggest first) that fill `box`, each as
 *  near a square as the squarified treemap makes them (Bruls et al., 2000). */
export function treemap(values:number[],box:Rect):Rect[] {
  const total=values.reduce((sum,v)=>sum+v,0), out:Rect[]=[]
  if (!(total>0)||box.width<=0||box.height<=0) return values.map(()=>({x:box.x,y:box.y,width:0,height:0}))
  const areas=values.map(v=>v/total*box.width*box.height)
  let {x,y,width,height}=box, at=0
  while (at<areas.length) {
    // One row along the shorter side: as long as its worst tile gets no longer.
    const side=Math.min(width,height)
    let sum=0,end=at,worst=Infinity
    while (end<areas.length) {
      const next=sum+areas[end], ratio=Math.max(side*side*areas[at]/(next*next),next*next/(side*side*Math.max(areas[end],1e-9)))
      if (ratio>worst) break
      worst=ratio;sum=next;end++
    }
    const depth=side>0?sum/side:0
    let along=0
    for (;at<end;at++) {
      const length=depth>0?areas[at]/depth:0
      out.push(width>=height?{x,y:y+along,width:depth,height:length}:{x:x+along,y,width:length,height:depth})
      along+=length
    }
    if (width>=height) {x+=depth;width=Math.max(0,width-depth)} else {y+=depth;height=Math.max(0,height-depth)}
  }
  return out
}

export type Tile = Rect & {row?:HeatRow;rest?:NonNullable<HeatGroup['rest']>;group:string;font:number;change:boolean}
export type Block = Rect & {group:HeatGroup;header:number;tiles:Tile[]}
const header = 22

/** Where everything goes: a block for each industry with its name on top, or
 *  one industry's stocks over the whole map. */
export function heatLayout(groups:HeatGroup[],width:number,height:number,open=''):Block[] {
  const list=open?groups.filter(g=>g.name===open):groups, gap=open?0:2
  return treemap(list.map(g=>g.value),{x:0,y:0,width,height}).map((r,i)=>{
    const group=list[i], box={x:r.x+gap/2,y:r.y+gap/2,width:Math.max(0,r.width-gap),height:Math.max(0,r.height-gap)}
    const top=!open&&box.height>=header*2&&box.width>=44?header:0
    // Biggest first, the others' tile among them by its size: the tiles stay near squares.
    const parts=[...group.shown.map(row=>({row,value:row.value})),...(group.rest?[{rest:group.rest,value:group.rest.value}]:[])].sort((a,b)=>b.value-a.value)
    return {...box,group,header:top,tiles:treemap(parts.map(p=>p.value),{x:0,y:top,width:box.width,height:box.height-top}).map((t,k)=>{
      const part=parts[k]
      return {...t,...('row' in part?{row:part.row}:{rest:part.rest}),group:group.name,...tileText('row' in part?part.row.name:`其他 ${part.rest!.count} 檔`,t.width,t.height)}})}
  })
}

/** The size of a tile's name, 0 where it would not be read, and whether its
 *  change fits under it. */
export function tileText(name:string,width:number,height:number):{font:number;change:boolean} {
  const letters=[...name].reduce((n,c)=>n+(/[\u0000-\u00ff]/.test(c)?0.6:1),0), across=(width-6)/letters
  // The change, −10.00% at the widest, is 0.82 as big: 3.4 letters of the name.
  const both=Math.min(across,(width-6)/3.4,(height-4)/2.35,28)
  if (both>=10) return {font:Math.floor(both),change:true}
  const alone=Math.min(across,(height-2)/1.2,13)
  return {font:alone>=9?Math.floor(alone):0,change:false}
}

/** 12,345,678,900 → 123.5 億. */
export const inYi = (amount:number) => (amount/1e8).toLocaleString('zh-TW',{maximumFractionDigits:amount<1e10?1:0})+' 億'
