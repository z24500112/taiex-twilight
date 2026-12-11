import type {TechnicalPoint} from './technical'
export type HolderWeek={date:string;ratio400:number|null;ratio1000:number|null;people400?:number|null;people1000?:number|null;change400?:number|null;change1000?:number|null;
 // 散戶：持股 100、200、400 張以下合計占總股數、戶數與週增減（百分點）。
 retail_ratio?:number|null;retail_people?:number|null;retail_change?:number|null;
 retail200_ratio?:number|null;retail200_people?:number|null;retail200_change?:number|null;
 retail400_ratio?:number|null;retail400_people?:number|null;retail400_change?:number|null;missing?:string[]}
// Align complete weekly history once, before slicing the visible daily window.
// Sorting protects against different response order; missing weeks stay missing.
export function attachHolderHistory(points:Map<string,TechnicalPoint>,dates:string[],history:HolderWeek[]) {
 const weeks=[...history].sort((a,b)=>a.date.localeCompare(b.date));let i=-1
 for(const date of [...dates].sort()){
  while(i+1<weeks.length&&weeks[i+1].date<=date)i++
  const point=points.get(date),week=weeks[i];if(!point||!week)continue
  const stale=(Date.parse(date)-Date.parse(week.date))/86400000>14
  Object.assign(point,{holder400:stale||week.ratio400==null?null:week.ratio400*100,holder1000:stale||week.ratio1000==null?null:week.ratio1000*100,holderDate:week.date,holderPreviousDate:weeks[i-1]?.date,holderReason:stale?'統計資料超過14天，等待新週資料':week.missing?.join('、'),holder400People:week.people400,holder1000People:week.people1000,holder400Change:stale?null:week.change400,holder1000Change:stale?null:week.change1000,
   retail100:stale||week.retail_ratio==null?null:week.retail_ratio*100,retail100People:week.retail_people,retail100Change:stale?null:week.retail_change,
   retail200:stale||week.retail200_ratio==null?null:week.retail200_ratio*100,retail200People:week.retail200_people,retail200Change:stale?null:week.retail200_change,
   retail400:stale||week.retail400_ratio==null?null:week.retail400_ratio*100,retail400People:week.retail400_people,retail400Change:stale?null:week.retail400_change})
 }
 return points
}
export function holderCoverage(points:(TechnicalPoint|undefined)[]){
 const dates=[...new Set(points.filter(p=>p?.holder400!=null||p?.holder1000!=null).map(p=>p!.holderDate!))].sort()
 return {count:dates.length,from:dates[0],to:dates.at(-1)}
}
export function weeklyStepPath(values:(number|null)[],x:(i:number)=>number,y:(v:number)=>number){
 return values.map((v,i)=>v==null?'':i===0||values[i-1]==null?`M${x(i)},${y(v)}`:`H${x(i)}V${y(v)}`).join(' ')
}

export type HolderSeries='holder400'|'holder1000'|'retail100'|'retail200'|'retail400'
type HolderPoint=Pick<TechnicalPoint,'holderDate'|'holderPreviousDate'|HolderSeries|`${HolderSeries}Change`>
export const holderSeriesNames:Record<HolderSeries,string>={holder400:'400張以上',holder1000:'1,000張以上',retail100:'100張以下',retail200:'200張以下',retail400:'400張以下'}
// 標籤放在線的上方（負數）或下方（正數）：上面那條線的標籤放線上方，其餘放線下方，
// 讓同一週的幾個標籤盡量分開。
const labelOffset:Record<HolderSeries,number>={holder400:-10,holder1000:19,retail400:-10,retail200:19,retail100:19}
export interface HolderChangeSegment {
 series:HolderSeries;fromDate:string;toDate:string;fromIndex:number;toIndex:number
 fromValue:number;toValue:number;change:number
}
const valid=(n:number|null|undefined):n is number=>n!=null&&Number.isFinite(n)
const roundedChange=(n:number)=>Math.round((Math.abs(n)+Number.EPSILON)*100)/100
export function formatHolderChange(value:number|null|undefined):string {
 if(!valid(value))return '—'
 const magnitude=roundedChange(value)
 return `${magnitude===0?'':value>0?'+':'−'}${magnitude.toFixed(2)}%`
}
export function holderChangeTone(value:number):'up'|'down'|'flat' {
 return roundedChange(value)===0?'flat':value>0?'up':'down'
}

/** Daily carry-forward points are one weekly anchor. Never bridge missing data. */
export function holderChangeSegments(points:(HolderPoint|undefined)[],seriesList:readonly HolderSeries[]=['holder400','holder1000']):HolderChangeSegment[] {
 const result:HolderChangeSegment[]=[]
 for(const series of seriesList){
  let previous:{date:string;index:number;value:number}|undefined
  for(let i=0;i<points.length;i++){
   const p=points[i],value=p?.[series],date=p?.holderDate
   if(!date||!valid(value)){previous=undefined;continue}
   if(date===previous?.date)continue
   const change=p?.[`${series}Change` as const]
   if(previous){
    const days=(Date.parse(date)-Date.parse(previous.date))/86400000
    if(days>0&&days<=10&&valid(change)&&(!p?.holderPreviousDate||p.holderPreviousDate===previous.date)){
     result.push({series,fromDate:previous.date,toDate:date,fromIndex:previous.index,toIndex:i,fromValue:previous.value,toValue:value,change})
    }
   }
   previous={date,index:i,value}
  }
 }
 return result
}

export interface HolderChangeLabel extends HolderChangeSegment {
 x:number;y:number;text:string;tone:'up'|'down'|'flat';box:{left:number;right:number;top:number;bottom:number}
}
/** Keep the selected week first, then the newest. Bounds use the SVG's pixels. */
export function layoutHolderChangeLabels(segments:HolderChangeSegment[],x:(i:number)=>number,y:(v:number)=>number,bounds:{left:number;right:number;top:number;bottom:number},selectedDate?:string):HolderChangeLabel[]{
 const labels:HolderChangeLabel[]=[],fontSize=11
 const priority=[...segments].sort((a,b)=>Number(b.toDate===selectedDate)-Number(a.toDate===selectedDate)||b.toIndex-a.toIndex||a.series.localeCompare(b.series))
 for(const segment of priority){
  const text=formatHolderChange(segment.change)
  // Conservative glyph widths plus outline/gap padding, also used by collision checks.
  const halfWidth=([...text].reduce((n,c)=>n+(c===' '?0.4:c.charCodeAt(0)>255&&c!=='−'?1:0.7),0)*fontSize+8)/2
  if(bounds.right-bounds.left<halfWidth*2||bounds.bottom-bounds.top<fontSize+6)continue
  const cx=Math.max(bounds.left+halfWidth,Math.min(bounds.right-halfWidth,(x(segment.fromIndex)+x(segment.toIndex))/2))
  // 線的上方或下方放不下時（文字會被擠到圖框邊、壓在線上），改放到另一側。
  const lineY=y(segment.fromValue),preferred=labelOffset[segment.series]
  const places=[preferred,preferred<0?19:-10].map(offset=>{
   const cy=Math.max(bounds.top+fontSize+2,Math.min(bounds.bottom-4,lineY+offset))
   return {cy,box:{left:cx-halfWidth,right:cx+halfWidth,top:cy-fontSize-2,bottom:cy+4}}
  })
  // 只為了離開線才換邊；和其他週的文字重疊時照舊略過，不換邊塞更多文字。
  const onLine=(p:typeof places[number])=>lineY>=p.box.top&&lineY<=p.box.bottom
  const place=onLine(places[0])&&!onLine(places[1])?places[1]:places[0],box=place.box
  if(labels.some(p=>box.left<p.box.right&&box.right>p.box.left&&box.top<p.box.bottom&&box.bottom>p.box.top))continue
  labels.push({...segment,x:cx,y:place.cy,text,tone:holderChangeTone(segment.change),box:place.box})
 }
 return labels
}

export function holderChangeTooltip(point:HolderPoint|undefined):string {
 if(!point?.holderDate)return '週增減：資料不足'
 const from=point.holderPreviousDate||'前週日期未取得'
 return `統計週 ${from} → ${point.holderDate}\n400張以上週增減：${formatHolderChange(point.holder400Change)}\n1,000張以上週增減：${formatHolderChange(point.holder1000Change)}`
}
