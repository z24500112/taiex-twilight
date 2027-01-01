import {deliverySource,kindLabels,kinds,type NotifyKind,type NotifyTask} from './notifications.ts'

// 通知管理 (user, 2026-12-26): what an administrator sees of every member's
// bindings and of what was sent to them.

export type BindingState = 'stopped'|'off'|'failing'|'ok'|'new'
export type Binding = {id:number;kind:NotifyKind;via:''|'site'|'own';label:string;hint:string;created_at:string;last_success_at:string|null
  failures:number;last_error:string;disabled_at:string|null;stopped_at:string|null;stopped_by:string|null;state:BindingState}
export type BoundMember = {id:number;username:string;display_name:string;status:string;bindings:Binding[]}
export type MethodCount = {kind:NotifyKind;members:number;total:number;ok:number;failing:number;off:number;stopped:number}
export type Bindings = {methods:MethodCount[];items:BoundMember[];total:number;page:number;total_pages:number
  site_bot:{available:boolean;username?:string;members:number};service:{alive:boolean}}

export type RecordWay = NotifyKind|'mail'
export type RecordOutcome = 'ok'|'partial'|'failed'|'none'|'pending'
export type NotifyRecord = {key:string;id:number;user_id:number;member:string;username:string;at:string;title:string;body:string;rule_name:string
  task:NotifyTask|null;source:string;ways:RecordWay[];outcome:RecordOutcome;sent:number;failed:number;count:number;error:string}
export type NotifyRecords = {items:NotifyRecord[];total:number;page:number;total_pages:number;days:number;members:{id:number;display_name:string;username:string}[]}

/** A state in words, with its badge. */
export function stateText(b:Pick<Binding,'state'|'failures'>):[string,string] {
  switch (b.state) {
    case 'stopped':return ['管理員已停用','failed']
    case 'off':return ['系統已停用','failed']
    case 'failing':return [`最近 ${b.failures} 次失敗`,'waiting']
    case 'ok':return ['正常','completed']
    default:return ['尚未送過','']
  }
}

/** A card's words: how many of a way work, and what is wrong with the others. */
export function methodText(m:MethodCount):[string,string] {
  if (!m.total) return ['沒有人綁定','']
  const wrong=[m.failing&&`${m.failing} 個最近失敗`,m.off&&`${m.off} 個系統停用`,m.stopped&&`${m.stopped} 個管理員停用`].filter(Boolean)
  return [[`${m.ok} 個可用`,...wrong].join('、'),!wrong.length?'completed':m.ok?'waiting':'failed']
}

/** A member's cell for one way: nothing, or each state with how many. */
export function cellBadges(member:BoundMember,kind:NotifyKind):{text:string;badge:string}[] {
  const order:BindingState[]=['ok','new','failing','off','stopped'],own=member.bindings.filter(b=>b.kind===kind)
  return order.flatMap(state=>{
    const some=own.filter(b=>b.state===state)
    if (!some.length) return []
    const [text,badge]=stateText(some[0])
    return [{text:some.length>1?`${state==='failing'?'最近失敗':text} ${some.length} 個`:text,badge}]
  })
}

export const wayLabels:Record<RecordWay,string>={...kindLabels,mail:'信件'}
export const ways:RecordWay[]=[...kinds,'mail']
export const sources:[string,string][]=[['rule','通知規則'],['screening','快速選股'],['backtest','策略回測'],['pine_notify','Pine 腳本通知'],
  ['disposition','處置股推論'],['reminder','個股提醒'],['closure','股市休市'],['industry_flow','產業連續流入'],['ai','AI 連線'],['passkey','通行密鑰'],['test','測試通知']]
export const outcomes:[RecordOutcome,string][]=[['ok','成功'],['partial','部分失敗'],['failed','失敗'],['pending','等待寄出'],['none','沒有可送的裝置']]

export function recordSource(r:NotifyRecord):string {
  if (r.ways.includes('mail')) return (sources.find(s=>s[0]===r.source)?.[1]??'通知')+'的信件'
  return deliverySource({rule_id:null,rule_name:r.rule_name,task:r.task})
}
export function outcomeText(r:Pick<NotifyRecord,'outcome'|'sent'|'failed'|'ways'>):[string,string] {
  const mail=r.ways.includes('mail')
  switch (r.outcome) {
    case 'ok':return [mail?'已寄出':`送達 ${r.sent}／${r.sent}`,'completed']
    case 'partial':return [`送達 ${r.sent}／${r.sent+r.failed}`,'waiting']
    case 'failed':return [mail?'寄信失敗':`送達 0／${r.failed}`,'failed']
    case 'pending':return ['等待寄出','waiting']
    default:return ['沒有可送的裝置','']
  }
}

export type RecordFilter = {user:string;source:string;way:string;outcome:string;from:string;to:string;q:string}
export const noFilter:RecordFilter={user:'',source:'',way:'',outcome:'',from:'',to:'',q:''}
/** The records' address, with what is asked for alone. */
export function recordsPath(f:RecordFilter,page:number):string {
  const q=new URLSearchParams(Object.entries({...f,q:f.q.trim()}).filter(([,v])=>v))
  q.set('page',String(page))
  return '/admin/notify/records?'+q
}
