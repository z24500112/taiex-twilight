// 個股提醒 (策略優化模組): what a reminder watches for and how it says it.
import {describe, type Condition} from './conditions.ts'

export type ReminderRule = {days?:number;op?:'and'|'or';condition?:Condition}
export type PositionDay = {date:string;days:number;close:number;return:number;drawdown:number;condition?:boolean;evidence?:any;problem?:string}
export type Reminder = {id:number;symbol:string;name:string|null;entry_date:string;entry_price:number;run_id:number|null;run_name:string|null;from_backtest:boolean;as_of:string|null
  note:string;rule:ReminderRule;enabled:boolean;last:PositionDay|null;checked_through:string|null;hit:{id:number;date:string;day:PositionDay;seen_at:string|null}|null}
export type ReminderHit = {id:number;reminder_id:number;symbol:string;name:string|null;date:string;rule:ReminderRule;day:PositionDay;note:string;run_id:number|null;entry_date:string;seen_at:string|null}
export type ReminderList = {items:Reminder[];hits:ReminderHit[];unseen:number;limit:number}

/** The rule in words. */
export function ruleWords(r:ReminderRule,fields:any[]):string {
  const parts=[r.days?`進場後第 ${r.days} 個交易日`:'',r.condition?describe(r.condition,fields):''].filter(Boolean)
  return parts.join(r.op==='and'?' 且 ':' 或 ')
}
/** Which parts of the rule held on the day it was told about. */
export function heldParts(r:ReminderRule,day:PositionDay,fields:any[]):string {
  return [r.days&&day.days>=r.days?`已到第 ${r.days} 天`:'',r.condition&&day.condition?`條件成立：${describe(r.condition,fields)}`:''].filter(Boolean).join('；')
}
/** Where a reminder stands: told, waiting, or why it cannot be judged. */
export function reminderState(r:Reminder,on:boolean):{text:string;tone:'done'|'wait'|'off'|'warn'} {
  if(r.hit)return {text:`${r.hit.date.slice(5).replace('-','/')} 已提醒`,tone:'done'}
  if(!r.enabled||!on)return {text:'已暫停',tone:'off'}
  if(r.last?.problem)return {text:r.last.problem,tone:'warn'}
  if(r.rule.days&&!r.rule.condition&&r.last)return {text:`還有 ${Math.max(1,r.rule.days-r.last.days)} 個交易日`,tone:'wait'}
  return {text:'等待條件成立',tone:'wait'}
}
/** The rule as saved: nothing of the part that is off. */
export function wireRule(mode:'days'|'condition'|'both',days:number,op:'and'|'or',condition:Condition|undefined):ReminderRule {
  if(mode==='days')return {days}
  if(mode==='condition')return {condition}
  return {days,op,condition}
}
