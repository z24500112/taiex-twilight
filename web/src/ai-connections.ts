// AI 連線 (user, 2026-12-28): the words of the member's page, the page of the
// agreement and 「AI 管理」.

export type AIScope = 'read'|'run'|'manage'|'admin'
export type AIState = 'ok'|'waiting'|'idle'|'expiring'|'expired'|'changed'|'closed'|'revoked'
export type AIConnection = {id:number;kind:'login'|'key';software:string;name:string;scopes:AIScope[];compact:boolean;created_at:string;last_used_at:string|null
  expires_at:string|null;revoked_at:string|null;revoke_reason:string;state:AIState;calls:number;failed:number;last_error:string}
/** The plugin for the AIs that take one: the connection with manuals (internal/aiplugin). */
export type AIPluginKind = 'claude'|'chatgpt'|'antigravity'
export type AIPlugin = {name:string;version:string;updated:string;marketplace:string;files:Record<AIPluginKind,string>;manuals:{id:string;name:string;text:string;try:string}[]}
export type AIConnections = {items:AIConnection[];url:string;here:string;names:Record<string,string>;plugin:AIPlugin}
export type AICall = {id:number;at:string;tool:string;scope:AIScope;detail:string;ok:boolean;error:string;took_ms:number;connection_id:number;name:string;software:string;member?:string;username?:string;user_id?:number}
export type AICalls = {items:AICall[];total:number;page:number;total_pages:number;days:number}
export type AIMember = {id:number;username:string;display_name:string;role:string;status:string;connections:AIConnection[]}
export type AIMembers = {totals:{members:number;connections:number;broken:number;software:Record<string,number>};items:AIMember[];total:number;page:number;total_pages:number
  names:Record<string,string>;members:{id:number;display_name:string;username:string}[]}
export type AISite = {host:string;state:'pending'|'allowed'|'blocked';name:string;attempts:number;first_at:string;last_at:string;decided_by:string|null;decided_at:string|null}
export type AISettings = {open:boolean;updated_at:string|null;sites:AISite[];built_in:{host:string;name:string}[]}

/** The permissions, as the member ticks them. 查詢 is part of every connection. */
export const scopes:{id:AIScope;name:string;text:string}[]=[
  {id:'read',name:'查詢',text:'行情、籌碼、公司、選股與回測結果、自選股、通知紀錄'},
  {id:'run',name:'建立、修改與執行',text:'選股範本、策略、腳本、自選股、通知規則；執行選股與回測'},
  {id:'manage',name:'刪除與分享',text:'刪除自己的東西、分享給全部會員、用你的名字留言'},
  {id:'admin',name:'查看管理狀態',text:'全站任務進度、資料到齊與缺漏；只能看，不能改'},
]
export const scopeName=(id:string)=>scopes.find(s=>s.id===id)?.name??id
/** 「建立、修改與執行」 has a comma of its own. */
export const scopeNames=(ids:string[],compact=false)=>ids.map(scopeName).join('／')+(compact?'（精簡模式）':'')

const live:AIState[]=['ok','waiting','idle','expiring']
export const isLive=(c:Pick<AIConnection,'state'>)=>live.includes(c.state)

/** A connection's state in words, with its badge. */
export function stateText(c:Pick<AIConnection,'state'|'expires_at'>,now=Date.now()):[string,string] {
  switch (c.state) {
    case 'ok':return ['使用中','completed']
    case 'waiting':return ['已接上，還沒用過','']
    case 'idle':return ['超過 30 天沒用','waiting']
    case 'expiring':return [`${Math.max(1,Math.ceil((Date.parse(c.expires_at||'')-now)/864e5))} 天後到期`,'waiting']
    case 'expired':return ['已過期','failed']
    case 'changed':return ['需要重新接上','failed']
    case 'closed':return ['目前沒有開放','failed']
    default:return ['已中斷','failed']
  }
}

/** Why one no longer works, and what to do. */
export function stateReason(c:Pick<AIConnection,'state'|'kind'|'revoke_reason'>):string {
  switch (c.state) {
    case 'expired':return c.kind==='key'?'金鑰已到期，請重新產生一組。':'太久沒有使用，請在 AI 軟體裡重新登入。'
    case 'changed':return '帳號的密碼、角色或兩步驟驗證有變更。為了安全，請重新接上。'
    case 'closed':return 'AI 連線目前沒有開放給這個帳號。重新開放後會自動恢復。'
    case 'revoked':return c.revoke_reason
    default:return ''
  }
}

/** The line at the top: how many AI are in. */
export const countText=(n:number)=>n?`目前有 ${n} 個 AI 接進暮盤`:'還沒有 AI 接進暮盤'

export type CallFilter = {connection:string;user:string;scope:string;result:string;software:string;from:string;to:string;q:string}
export const noCalls:CallFilter={connection:'',user:'',scope:'',result:'',software:'',from:'',to:'',q:''}
export function callsPath(base:string,f:CallFilter,page:number):string {
  const q=new URLSearchParams({page:String(page)})
  for (const [k,v] of Object.entries(f)) if (v.trim()) q.set(k,v.trim())
  return base+'?'+q
}
