// 回放測試's data and rules, apart from its markup: a notification rule on
// one stock's past days, judged by the server as the day's scans were
// (internal/research/live_replay.go).
import {describe,formatConditionValue,operandText,type Condition,type Operand} from './conditions.ts'

export type Judged = {op:string;result:boolean|null;left?:unknown;right?:unknown;reason?:string;children?:Judged[]}
export type ReplayScan = {time:string;open:number|null;high:number|null;low:number|null;close:number|null;volume:number|null;change_rate:number|null
  status:'matched'|'unmatched'|'unknown';conditions:Judged}
export type ReplayDay = {date:string;source:'official'|'sampled'|'none';scans:number;matched:number;fired:ReplayScan|null;error?:string}
export type ReplayBar = {date:string;open:number;high:number;low:number;close:number;change:number|null;volume:number}
export type ReplayResult = {symbol:string;name:string;market:string;in_scope:boolean;days:ReplayDay[];daily:ReplayBar[];scans_a_day:number}
export type ReplayMinute = {time:string;open:number;high:number;low:number;close:number;volume:number}
export type ReplayDetail = {symbol:string;name:string;date:string;source:ReplayDay['source'];scans:ReplayScan[];minutes:ReplayMinute[];reference:number}
type Field = {id:string;name:string;unit:string}

/** One condition of a rule at a scan: what it asks, what it found. */
export type Check = {text:string;result:boolean|null;found:string;depth:number;group?:string}

/** A rule's conditions, one a line, with how each stood at a scan. A group of
 *  its own says how its conditions count (任一符合…); the outermost 全部符合
 *  goes without saying. */
export function checks(condition:Condition,judged:Judged|undefined,fields:Field[],depth=0):Check[] {
  if (condition.op==='and'||condition.op==='or'||condition.op==='not') {
    const list=(condition.children??[]).flatMap((c,i)=>checks(c,judged?.children?.[i],fields,depth+(depth||condition.op!=='and'?1:0)))
    if (depth===0&&condition.op==='and') return list
    return [{text:condition.op==='or'?'任一項成立即可':condition.op==='not'?'以下不成立':'以下全部成立',result:judged?.result??null,found:'',depth,group:condition.op},...list]
  }
  if (condition.op==='count'||condition.op==='consecutive') {
    const inner=(condition.children??[]).map(c=>describe(c,fields)).join('、')
    return [{text:condition.op==='count'?`近 ${condition.window} 天至少 ${condition.count} 天：${inner}`:`連續 ${condition.window} 天：${inner}`,result:judged?.result??null,
      found:judged?.reason?reason(judged.reason):judged?.left!=null?`目前 ${judged.left} 天`:'',depth}]
  }
  const unit=fields.find(f=>f.id===condition.left?.field)?.unit, side=(o:Operand|undefined,v:unknown)=>o?.field?`${operandText(o,fields)} ${formatConditionValue(v,fields.find(f=>f.id===o.field)?.unit??unit)}`:''
  return [{text:describe(condition,fields),result:judged?.result??null,
    found:judged?.reason?reason(judged.reason):[side(condition.left,judged?.left),side(condition.right,judged?.right)].filter(Boolean).join('，'),depth}]
}
const reason = (text:string) => text.split('；')[0]

/** Where the rule tells, on a day: the first scan it matches; a stock is told about once a day. */
export const firedAt = (scans:ReplayScan[]) => scans.findIndex(s=>s.status==='matched')

/** What the tested days say in a sentence. */
export function replaySummary(r:Pick<ReplayResult,'days'>):string {
  const read=r.days.filter(d=>d.source!=='none'&&!d.error), fired=read.filter(d=>d.fired).length
  if (!read.length) return '這段期間沒有分鐘資料，無法回放。'
  return fired?`最近 ${read.length} 個交易日，有 ${fired} 天會發通知。`:`最近 ${read.length} 個交易日，一次都不會發通知。`
}
export const crossing = (c:Condition):boolean => c.op==='cross_up'||c.op==='cross_down'||(c.children??[]).some(crossing)
