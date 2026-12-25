// 條件分析: a backtest's entries counted by the conditions they met. The
// server says how each entry stood to each condition; the figures are made
// here, so the target, the thresholds and a member's own rows change at once.
import type {Condition, Operand} from './conditions.ts'

/** How an entry stood to a condition: held, did not, data missing, not judged. */
export type Judged = '1'|'0'|'?'|'-'
export type AnalysisEntry = {symbol:string;entry:string;set:number;trip:number;open:number;terms:string;groups:string;values:(number|null)[]}
export type ConditionData = {
  terms:{condition:Condition;sets:number[]}[]
  groups:{condition:Condition;set:number;name?:string;root?:boolean;parent:number}[]
  operands:{operand:Operand}[]
  entries:AnalysisEntry[]
}
export type Trip = {profit:number;return:number;held_days:number}
/** A row of either board: a condition, and how entry i stood to it. */
export type AnalysisRow = {key:string;condition:Condition;name?:string;own?:boolean;judge:(e:AnalysisEntry)=>Judged;alone?:(e:AnalysisEntry)=>boolean}

export type AnalysisSettings = {target:number;low:number;high:number}
export const defaultSettings:AnalysisSettings = {target:.87,low:-.1,high:.2}
/** Why settings cannot be used; '' when they can. */
export function settingsError(s:AnalysisSettings):string{
  if(!(s.target>0&&s.target<=1))return '勝率目標需大於 0%，最多 100%'
  if(!(s.low<0&&s.low>=-1))return '大幅虧損門檻需為負數，最低 -100%'
  if(!(s.high>0&&Number.isFinite(s.high)))return '高報酬門檻需大於 0%'
  return ''
}

/** The five parts of a row's distribution, from the worst to the best. */
export const bandNames = ['大幅虧損','一般虧損','損益兩平','一般獲利','高報酬'] as const
export function band(t:Trip,s:AnalysisSettings):number{
  if(t.profit===0)return 2
  if(t.profit<0)return t.return<=s.low?0:1
  return t.return>=s.high?4:3
}

const known = (n:unknown):n is number => typeof n==='number'&&Number.isFinite(n)
export type RowStats = {
  entries:number;closed:number;open:number;missing:number;notJudged:number;alone:number
  wins:number;flats:number;winRate:number|null;average:number|null;median:number|null;sum:number|null
  days:number;perDay:number|null;averageDays:number|null;excluded:number;bands:number[];trips:number[];opens:number[]
  /** Every entry met it, so it tells nothing apart. */
  always:boolean
}
/** A row's figures over the entries that met it. An entry counts once. */
export function rowStats(row:Pick<AnalysisRow,'judge'|'alone'>,entries:AnalysisEntry[],trips:Trip[],s:AnalysisSettings):RowStats{
  const out:RowStats = {entries:0,closed:0,open:0,missing:0,notJudged:0,alone:0,wins:0,flats:0,winRate:null,average:null,median:null,sum:null,
    days:0,perDay:null,averageDays:null,excluded:0,bands:[0,0,0,0,0],trips:[],opens:[],always:false}
  const returns:number[]=[]
  let dayReturns=0,daySum=0,dayCount=0
  for(const e of entries){
    const judged=row.judge(e)
    if(judged==='?')out.missing++
    if(judged==='-')out.notJudged++
    if(judged!=='1')continue
    out.entries++
    if(row.alone?.(e))out.alone++
    if(e.trip<0){out.open++;if(e.open>=0)out.opens.push(e.open);continue}
    const t=trips[e.trip]
    // A result without its profit is short of data: it is no loss and no win.
    if(!t||!known(t.profit)||!known(t.return)){out.excluded++;continue}
    out.closed++;out.trips.push(e.trip)
    if(t.profit>0)out.wins++
    if(t.profit===0)out.flats++
    out.bands[band(t,s)]++
    returns.push(t.return)
    if(known(t.held_days)&&t.held_days>=0){dayReturns+=t.return;daySum+=t.held_days;dayCount++}else out.excluded++
  }
  if(out.closed){
    const sorted=[...returns].sort((a,b)=>a-b),mid=sorted.length>>1
    out.winRate=out.wins/out.closed
    out.sum=returns.reduce((a,b)=>a+b,0)
    out.average=out.sum/out.closed
    out.median=sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2
  }
  out.days=daySum
  // 算法 A: the trips' returns added up over their days added up.
  if(daySum>0)out.perDay=dayReturns/daySum
  if(dayCount)out.averageDays=daySum/dayCount
  out.always=entries.length>0&&out.entries===entries.length
  return out
}

/** 達標, 本榜最高 or nothing for each row of a board. Rates are compared as
 * they are, never as they are shown; rows without a result take no part. */
export function targetMarks(stats:Pick<RowStats,'winRate'>[],target:number):('reached'|'best'|'')[]{
  const rates=stats.map(x=>x.winRate),reached=rates.map(r=>r!=null&&r>=target)
  if(reached.some(Boolean))return reached.map(r=>r?'reached':'')
  const best=Math.max(...rates.map(r=>r??-1))
  return rates.map(r=>r!=null&&r===best?'best':'')
}
/** A percentage that never rounds up to the target it missed: 86.96% is
 * shown with the decimals that keep it under 87%. */
export function rateText(rate:number|null,target:number):string{
  if(rate==null)return '—'
  for(const digits of [2,3,4,6]){
    const text=(rate*100).toFixed(digits)
    if(rate>=target||Number(text)<target*100-1e-9)return text+'%'
  }
  return (rate*100).toFixed(8)+'%'
}

const id = (c:Condition) => JSON.stringify(c)
/** How a value stands to a comparison with a number typed in. */
export function compare(op:string,value:number,right:number,upper?:number):boolean|null{
  switch(op){
    case 'gt':return value>right
    case 'gte':return value>=right
    case 'lt':return value<right
    case 'lte':return value<=right
    case 'eq':return value===right
    case 'neq':return value!==right
    case 'between':return upper==null?null:value>=right&&value<=upper
    default:return null
  }
}
/** A member's own row: a threshold on a number the strategy read, or an AND
 * or OR of other rows. */
export type OwnRow = {kind:'threshold';operand:number;op:string;value:number;upper?:number}|{kind:'group';op:'and'|'or';members:string[]}

/** Three-valued AND and OR, as the engine judges them. */
export function combine(op:'and'|'or',judged:Judged[]):Judged{
  const decides:Judged=op==='and'?'0':'1'
  if(judged.includes(decides))return decides
  if(judged.includes('-'))return '-'
  if(judged.includes('?'))return '?'
  return op==='and'?'1':'0'
}

export function termRows(data:ConditionData):AnalysisRow[]{
  return data.terms.map((t,i)=>({key:'t'+i,condition:t.condition,judge:e=>(e.terms[i]||'-') as Judged}))
}
/** The groups, each with whether it alone let the entry in: the branch of an
 * OR that held while no other branch did. */
export function groupRows(data:ConditionData):AnalysisRow[]{
  const at=new Map<string,(e:AnalysisEntry)=>Judged>()
  data.terms.forEach((t,i)=>at.set(id(t.condition),e=>(e.terms[i]||'-') as Judged))
  data.groups.forEach((g,i)=>at.set(id(g.condition),e=>(e.groups[i]||'-') as Judged))
  return data.groups.map((g,i)=>{
    const parent=data.groups[g.parent]?.condition
    const others=parent?.op==='or'?(parent.children||[]).filter(c=>id(c)!==id(g.condition)).map(c=>at.get(id(c))):null
    return {key:'g'+i,condition:g.condition,name:g.root?g.name:undefined,judge:e=>(e.groups[i]||'-') as Judged,
      alone:others?.length?e=>others.every(judge=>judge?.(e)!=='1'):undefined}
  })
}
/** A member's rows; one whose parts are gone is left out. */
export function ownRows(data:ConditionData,own:OwnRow[],rows:AnalysisRow[]):(AnalysisRow&{index:number;kind:OwnRow['kind']})[]{
  const all=new Map(rows.map(r=>[r.key,r])),out:(AnalysisRow&{index:number;kind:OwnRow['kind']})[]=[]
  own.forEach((o,index)=>{
    if(o.kind!=='threshold')return
    const operand=data.operands[o.operand]?.operand
    if(!operand||!known(o.value))return
    const row={key:'o'+index,index,kind:o.kind,own:true,condition:{op:o.op,left:operand,right:{value:o.value},...(o.upper!=null?{upper:o.upper}:{})} as Condition,
      judge:(e:AnalysisEntry):Judged=>{const v=e.values[o.operand];if(!known(v))return '-';const r=compare(o.op,v,o.value,o.upper);return r==null?'-':r?'1':'0'}}
    all.set(row.key,row);out.push(row)
  })
  own.forEach((o,index)=>{
    if(o.kind!=='group')return
    const members=o.members.map(k=>all.get(k))
    if(members.length<2||members.some(m=>!m))return
    out.push({key:'o'+index,index,kind:o.kind,own:true,condition:{op:o.op,children:members.map(m=>m!.condition)},judge:e=>combine(o.op,members.map(m=>m!.judge(e)))})
  })
  return out
}

type Span = {from:number;to:number;openFrom:boolean;openTo:boolean}
function span(c:Condition):Span|null{
  const v=c.right?.value
  if(c.right?.field||!known(v))return null
  switch(c.op){
    case 'gt':return {from:v,to:Infinity,openFrom:true,openTo:false}
    case 'gte':return {from:v,to:Infinity,openFrom:false,openTo:false}
    case 'lt':return {from:-Infinity,to:v,openFrom:false,openTo:true}
    case 'lte':return {from:-Infinity,to:v,openFrom:false,openTo:false}
    case 'eq':return {from:v,to:v,openFrom:false,openTo:false}
    case 'between':return known(c.upper)?{from:v,to:c.upper,openFrom:false,openTo:false}:null
    default:return null
  }
}
/** Whether b always holds when a does, from the conditions alone: 投信 ≥ 2%
 * implies 投信 ≥ 1%. False when it cannot be told. */
export function implies(a:Condition,b:Condition):boolean{
  if(id(a)===id(b))return true
  if(a.op==='or')return !!a.children?.length&&a.children.every(c=>implies(c,b))
  if(b.op==='and')return !!b.children?.length&&b.children.every(c=>implies(a,c))
  if(a.op==='and'&&a.children?.some(c=>implies(c,b)))return true
  if(b.op==='or')return !!b.children?.some(c=>implies(a,c))
  if(JSON.stringify(a.left)!==JSON.stringify(b.left)||!a.left?.field)return false
  const x=span(a),y=span(b)
  if(!x||!y)return false
  return (x.from>y.from||x.from===y.from&&(x.openFrom||!y.openFrom))&&(x.to<y.to||x.to===y.to&&(x.openTo||!y.openTo))
}
/** For each row, the other rows that hold whenever it does. A group is not
 * listed under the groups it is made of, nor those it is a branch of. */
export function coveredBy(rows:AnalysisRow[]):number[][]{
  const inside=(c:Condition,part:Condition):boolean=>id(c)===id(part)||!!c.children?.some(x=>inside(x,part))
  return rows.map((a,i)=>rows.flatMap((b,j)=>i!==j&&!inside(a.condition,b.condition)&&!inside(b.condition,a.condition)&&implies(a.condition,b.condition)?[j]:[]))
}
