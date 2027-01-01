// 通知設定's data and rules, apart from its markup. A rule is a 快速選股
// condition and scope judged during the session on today's provisional daily
// bar (the live price as today's close); the stocks that newly match are
// pushed to the member's browsers as one notification (internal/notify).
import type {Condition,Operand} from './conditions'
import type {NotifyUniverse} from './pine-notify'

export type NotifyDefinition = NotifyUniverse & {condition:Condition;sort:Operand;descending:boolean}
export type NotifyKind = 'browser'|'telegram'|'discord'
export type NotifyDraft = {name:string;enabled:boolean;definition:NotifyDefinition;interval_minutes:number
  start_time:string;end_time:string;title_template:string;body_template:string;channels:NotifyKind[]}
export type NotifyRule = NotifyDraft & {id:number;last_scan_at:string|null;last_data_at:string|null;last_scan_ms:number|null
  last_scan_total:number|null;last_scan_matched:number|null;last_scan_note:string;today_hits:number}
export type NotifyHit = {symbol:string;name:string;close?:number;change_rate?:number
  operands?:{operand:Operand;value:unknown;unit?:string}[]}
export type NotifyDelivery = {id:number;rule_id:number|null;rule_name:string;date:string;data_at:string|null;title:string;body:string
  count:number;sent:number;failed:number;created_at:string;read_at?:string|null;symbols?:NotifyHit[];task?:NotifyTask|null
  results?:{subscription?:number;channel?:number;kind?:NotifyKind;label:string;status?:number;ok:boolean;error?:string;file?:boolean;file_error?:string}[]}
export type NotifyDevice = {id:number;endpoint:string;label:string;created_at:string;updated_at:string;last_success_at:string|null
  failures:number;last_error:string;disabled_at:string|null;stopped?:boolean}
/** A Telegram chat (through the site's bot or the member's own) or a Discord webhook. */
export type NotifyChannel = {id:number;kind:'telegram'|'discord';via:''|'site'|'own';label:string;hint:string;created_at:string
  last_success_at:string|null;failures:number;last_error:string;disabled_at:string|null;stopped?:boolean}
export type ChannelList = {items:NotifyChannel[];limit:number;site_bot:{available:boolean;username?:string};link_minutes:number;list_max:number}

// 任務通知 (user, 2026-12-23): the member's own tasks, told about when they
// start and when they end, and each evening's 處置股推論.
export type TaskKind = 'screening'|'backtest'|'pine_notify'|'disposition'|'reminder'|'closure'|'industry_flow'
/** Where a task's result is: a run, a Pine 腳本通知's with its rule. `stage` is
 *  'started' for one that begins, and 'skipped' for a day a 選股範本 that runs
 *  by itself (`screener`) went without a run, when `run` is 0. A comparison of
 *  a strategy's 規則組合 is a 'backtest_batch', `run` its report and `rule` its strategy.
 *  An AI that was 'connected' to the account or 'removed' is an 'ai', and a
 *  通行密鑰 a 'passkey', both always told about. */
export type NotifyTask = {kind:TaskKind|'backtest_batch'|'ai'|'passkey';run:number;rule?:number;failed?:boolean;stage?:'started'|'skipped'|'connected'|'removed';screener?:number;date?:string}
export type TaskChoice = {start:boolean;end:boolean;channels:NotifyKind[];min_seconds:number;watch_only:boolean;flow_measure?:FlowNoticeMeasure;flow_days?:number}
// 產業連續流入 (user, 2027-01-01): what is looked at, and for how many days.
export type FlowNoticeMeasure = 'inst'|'broker'|'foreign'|'trust'|'share'
export const flowNoticeMeasures:[FlowNoticeMeasure,string][] = [['inst','法人買超'],['broker','主力買超'],['foreign','外資買超'],['trust','投信買超'],['share','成交占比增加']]
export const flowNoticeDays = [2,3,4,5,6,7,8,9,10,15,20]
export type TaskChoices = {tasks:Record<TaskKind,TaskChoice>}
export const taskKinds:{kind:TaskKind;label:string;hint:string}[] = [
  {kind:'screening',label:'快速選股',hint:'你自己按「開始選股」與二次篩選。完成時附上符合股票的 Excel（Telegram、Discord）'},
  {kind:'backtest',label:'策略回測',hint:'總報酬、勝率、最大回落與交易筆數；規則組合的一批回測全部完成時通知一次'},
  {kind:'pine_notify',label:'Pine 腳本通知',hint:'每天傍晚自動執行的，和你自己按執行或試算的，都包含在內。完成時附上 Excel（Telegram、Discord）'},
  {kind:'disposition',label:'處置股推論',hint:'每天晚上交易所名單公布、行情與籌碼到齊後，推播下一個交易日可能進入處置的股票；名單之後有變動會再通知'},
  {kind:'reminder',label:'個股提醒',hint:'你登記的股票，持有天數到了或提醒條件成立時通知；每個交易日盤後資料到齊時判斷一次'},
  {kind:'closure',label:'股市休市',hint:'證交所公告颱風休市時立刻通知；國定假日與春節前，最後一個交易日下午 2 點提醒一次'},
  {kind:'industry_flow',label:'產業連續流入',hint:'每天晚上資料到齊後，有產業剛達到你選的連續天數就通知，一天最多一則；數字和「資金流向」的「天（只看當天）」相同'},
]
export const taskLabel = (kind:NotifyTask['kind']) => kind==='backtest_batch'?'組合回測':taskKinds.find(t=>t.kind===kind)?.label??'任務'
export const taskWaits:[number,string][] = [[0,'每次都通知'],[30,'執行 30 秒以上'],[60,'執行 1 分鐘以上'],[300,'執行 5 分鐘以上']]
/** Whether a kind's choice tells the member anything. */
export const taskOn = (c:TaskChoice) => c.start||c.end
/** What a task's notification opens. */
export const taskAction = (t:NotifyTask) => t.kind==='ai'?'看連線':t.kind==='passkey'?'看通行密鑰':t.kind==='disposition'?'看名單':t.kind==='reminder'?'看提醒':t.kind==='closure'?'看行事曆':t.kind==='industry_flow'?'看資金流向':t.stage==='started'?'看進度':t.stage==='skipped'?'看範本':t.failed?'看原因':'看結果'
/** The Excel of a finished 快速選股's matched stocks or a 腳本通知's, or '' for any other task. */
export const taskExcel = (t:NotifyTask) => t.kind==='screening'&&t.run&&!t.failed&&!t.stage?`/api/v1/screening-runs/${t.run}/export?format=xlsx&status=matched&scope=range`
  :t.kind==='pine_notify'&&t.run&&!t.failed&&!t.stage?`/api/v1/pine-notify/runs/${t.run}/export`:''
/** What a delivery is about, for the lists: a rule, a finished task or a test. */
const testNames=['測試通知','管理員測試通知']
export function deliverySource(d:Pick<NotifyDelivery,'rule_id'|'rule_name'|'task'>):string {
  if (d.task?.kind==='ai') return d.task.stage==='removed'?'AI 中斷連線':'AI 接上'
  if (d.task?.kind==='passkey') return d.task.stage==='removed'?'移除通行密鑰':'新增通行密鑰'
  if (d.task?.kind==='disposition') return '處置股推論'
  if (d.task?.kind==='reminder') return '個股提醒'
  if (d.task?.kind==='closure') return '股市休市'
  if (d.task?.kind==='industry_flow') return '產業連續流入'
  if (d.task?.stage) return d.task.stage==='skipped'?'自動選股沒有執行':(d.task.screener?'自動選股':taskLabel(d.task.kind))+'開始'
  if (d.task) return `${taskLabel(d.task.kind)}${d.task.failed?'沒有完成':'完成'}`
  // A rule that was deleted leaves its name.
  return d.rule_id||d.rule_name&&!testNames.includes(d.rule_name)?`規則「${d.rule_name}」`:d.rule_name||testNames[0]
}

export const kinds:NotifyKind[] = ['browser','telegram','discord']
export const kindLabels:Record<NotifyKind,string> = {browser:'瀏覽器推播',telegram:'Telegram',discord:'Discord'}
/** Where a delivery went, in the history: a browser or a channel's own name. */
export function resultLabel(r:{kind?:NotifyKind;label:string}):string {
  return r.label||(r.kind?kindLabels[r.kind]:'裝置')
}
/** A pasted Discord webhook address, its shape checked before it is sent;
 *  the server takes Discord's own hosts only. */
export function webhookError(url:string):string {
  const text=url.trim()
  if (!text) return '請貼上 Webhook 網址'
  if (!/^https?:\/\/[^/?#@]+\/api(?:\/v\d+)?\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,120}(?:\?thread_id=\d{5,25})?$/.test(text))
    return 'Webhook 網址格式不對：在 Discord 頻道的「編輯頻道 › 整合 › Webhook」按「複製 Webhook 網址」後貼上'
  return ''
}
/** A pasted bot token, checked before it is sent. */
export function botTokenError(token:string):string {
  const text=token.trim()
  if (!text) return '請貼上機器人權杖'
  if (!/^\d{5,16}:[A-Za-z0-9_-]{30,64}$/.test(text)) return '機器人權杖格式不對：應像「123456789:AA…」，由 BotFather 建立機器人時提供'
  return ''
}
/** The kinds a rule sends to that the member has nowhere to send yet. */
export function missingKinds(chosen:NotifyKind[],devices:number,channels:NotifyChannel[]):NotifyKind[] {
  const has=(k:NotifyKind)=>k==='browser'?devices>0:channels.some(c=>c.kind===k&&!c.disabled_at)
  return chosen.filter(k=>!has(k))
}

export const intervals = [1,3,5,10,15]
export const placeholders = ['規則名稱','檔數','時間','名單','第一檔','第一檔價格','第一檔漲跌幅']
export const defaultTitle = '{規則名稱}'
export const defaultBody = '{時間} 新符合 {檔數} 檔：{名單}'
export const listSize = 5
export const sessionOpen = '09:00', sessionClose = '13:30'

/** The orders a rule may list its stocks in: the first five go in the message. */
export const sortChoices:{field:string;label:string}[] = [
  {field:'change_rate',label:'漲跌幅'},{field:'amount',label:'成交金額'},{field:'volume_lots',label:'成交張數'},{field:'volume_ratio',label:'成交量／前20根平均量'}]

/** Ready conditions a rule can start from. */
export const presets:{id:string;label:string;condition:Condition}[] = [
  {id:'boll_up',label:'收盤價向上穿越布林上軌',condition:{op:'cross_up',left:{field:'close'},right:{field:'boll_upper'}}},
  {id:'boll_down',label:'收盤價向下跌破布林下軌',condition:{op:'cross_down',left:{field:'close'},right:{field:'boll_lower'}}},
  {id:'jump',label:'漲幅超過 5%',condition:{op:'gt',left:{field:'change_rate'},right:{value:0.05}}},
  {id:'volume',label:'成交量超過前 20 根平均的 2 倍',condition:{op:'gt',left:{field:'volume_ratio'},right:{value:2}}},
]

export const newDraft = ():NotifyDraft => ({name:'新的通知規則',enabled:false,
  definition:{markets:['twse','tpex'],symbols:[],include_etf:false,watch_only:false,
    condition:{op:'and',children:[structuredClone(presets[0].condition)]},sort:{field:'change_rate'},descending:true},
  interval_minutes:5,start_time:sessionOpen,end_time:sessionClose,title_template:defaultTitle,body_template:defaultBody,channels:['browser']})

/** The scope part of a definition, for UniversePicker. */
export function universeOf(d:NotifyDefinition):NotifyUniverse {
  return {markets:d.markets,symbols:d.symbols??[],include_etf:!!d.include_etf,watch_only:!!d.watch_only,
    ...(d.watch_only&&d.watch_group_ids?{watch_group_ids:d.watch_group_ids}:{}),...(d.capital_tiers?.length?{capital_tiers:d.capital_tiers}:{})}
}
/** A definition with another scope, the condition and order kept. */
export function withUniverse(d:NotifyDefinition,u:NotifyUniverse):NotifyDefinition {
  const {watch_group_ids,capital_tiers,...rest}=d
  return {...rest,...u}
}
/** A rule's definition from a saved 快速選股 template: its condition, scope and order. */
export function fromTemplate(definition:Record<string,any>):NotifyDefinition {
  const scope={markets:definition.markets?.length?definition.markets:['twse','tpex'],symbols:definition.symbols??[],include_etf:!!definition.include_etf,
    watch_only:!!definition.watch_only,...(definition.watch_only&&definition.watch_group_ids?{watch_group_ids:definition.watch_group_ids}:{}),
    ...(definition.capital_tiers?.length?{capital_tiers:definition.capital_tiers}:{})}
  const sort=definition.sort_capital||!definition.sort?.field ? {field:'change_rate'} : definition.sort
  return {...scope,condition:definition.condition,sort,descending:definition.descending??true}
}

/** What the page edits of a rule, in the order it is sent. */
export const draftOf = (rule:NotifyDraft):NotifyDraft => ({name:rule.name,enabled:rule.enabled,
  definition:{...universeOf(rule.definition),condition:rule.definition.condition,sort:rule.definition.sort,descending:rule.definition.descending},
  interval_minutes:rule.interval_minutes,start_time:rule.start_time,end_time:rule.end_time,title_template:rule.title_template,body_template:rule.body_template,
  channels:kinds.filter(k=>(rule.channels??['browser']).includes(k))})
export const sameDraft = (a:NotifyDraft,b:NotifyDraft,clean:(c:Condition)=>Condition) =>
  JSON.stringify(wire(a,clean))===JSON.stringify(wire(b,clean))
/** The draft as the server takes it: the editor's keys stripped from the condition. */
export const wire = (d:NotifyDraft,clean:(c:Condition)=>Condition):NotifyDraft => {
  const out=draftOf(d)
  return {...out,definition:{...out.definition,condition:clean(out.definition.condition)}}
}

const minutes = (clock:string) => /^\d{2}:\d{2}$/.test(clock) ? Number(clock.slice(0,2))*60+Number(clock.slice(3)) : NaN

export function templateError(label:string,template:string,limit:number):string {
  const n=[...template.trim()].length
  if (!n) return `請填寫${label}`
  if (n>limit) return `${label}最多 ${limit} 個字`
  for (const m of template.matchAll(/\{([^{}]*)\}/g)) if (!placeholders.includes(m[1])) return `${label}的「{${m[1]}}」不是可用的代入欄位`
  return ''
}

/** Why a rule cannot be saved yet, in the member's words; the condition is
 *  checked by the condition editor's own rules beside this. */
export const draftError = (d:NotifyDraft):string => draftProblem(d)?.message??''
/** A part of the page a problem is about, for the page to mark and lead to. */
export type DraftProblem = {field:'name'|'condition'|'scope'|'channels'|'interval'|'window'|'title'|'body';message:string}
export function draftProblem(d:NotifyDraft):DraftProblem|null {
  const name=d.name.trim()
  if (!name) return {field:'name',message:'請填寫規則名稱'}
  if ([...name].length>64) return {field:'name',message:'規則名稱最多 64 個字'}
  const u=universeOf(d.definition)
  if (!u.markets.length) return {field:'scope',message:'請至少選擇一個市場'}
  if (u.watch_only&&u.watch_group_ids&&!u.watch_group_ids.length) return {field:'scope',message:'請至少選擇一個自選群組'}
  if (!d.channels.length) return {field:'channels',message:'請至少選一個通知管道'}
  if (!intervals.includes(d.interval_minutes)) return {field:'interval',message:'請選擇掃描頻率'}
  const start=minutes(d.start_time),end=minutes(d.end_time)
  if (!(start>=minutes(sessionOpen)&&end<=minutes(sessionClose)&&start<=end)) return {field:'window',message:'時段須在 09:00～13:30 之間，開始不晚於結束'}
  const title=templateError('通知標題',d.title_template,80)
  if (title) return {field:'title',message:title}
  const body=templateError('通知內容',d.body_template,300)
  return body?{field:'body',message:body}:null
}
const unknownBraces = /\{([^{}]*)\}/g
/** Braces around words that are no placeholder, as members new to them write a title. */
export const hasUnknownBraces = (template:string) => [...template.matchAll(unknownBraces)].some(m=>!placeholders.includes(m[1]))
export const withoutUnknownBraces = (template:string) => template.replace(unknownBraces,(all,name)=>placeholders.includes(name)?all:name)

/** When a rule scans: every interval minutes from its start, within its window. */
export function scanTimes(d:Pick<NotifyDraft,'interval_minutes'|'start_time'|'end_time'>):string[] {
  const start=minutes(d.start_time),end=minutes(d.end_time),out:string[]=[]
  if (!(start<=end)||!d.interval_minutes) return out
  for (let m=start;m<=end;m+=d.interval_minutes) out.push(String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0'))
  return out
}

export type Message = {rule:string;time:string;hits:NotifyHit[]}
/** A template with its placeholders filled, as the server fills it (notify.Render). */
export function render(template:string,m:Message):string {
  const names=m.hits.slice(0,listSize).map(h=>`${h.symbol} ${h.name}`.trim())
  if (m.hits.length>listSize&&names.length) names[names.length-1]+='…'
  const first=m.hits[0]
  const values:Record<string,string>={'規則名稱':m.rule,'檔數':String(m.hits.length),'時間':m.time,'名單':names.join('、'),
    '第一檔':first?`${first.symbol} ${first.name}`.trim():'','第一檔價格':first?.close!=null?String(first.close):'',
    '第一檔漲跌幅':first?.change_rate!=null?`${first.change_rate>=0?'+':''}${(first.change_rate*100).toFixed(2)}%`:''}
  return template.replace(/\{([^{}]*)\}/g,(whole,key)=>key in values?values[key]:whole)
}
/** The preview's made-up stocks. */
export const sampleMessage = (rule:string):Message => ({rule:rule.trim()||'通知規則',time:'10:12',hits:[
  {symbol:'2330',name:'台積電',close:1085,change_rate:.0325},{symbol:'2317',name:'鴻海',close:222.5,change_rate:.021},
  {symbol:'2454',name:'聯發科',close:1395,change_rate:.018}]})

/** What a browser can do with push here, and why not. */
export function pushSupport(w:{isSecureContext?:boolean;navigator?:{serviceWorker?:unknown};PushManager?:unknown;Notification?:unknown}):string {
  if (!w.isSecureContext) return '這個網址不是 https，瀏覽器不允許推播；請改用正式網址或本機 localhost 開啟'
  if (!w.navigator?.serviceWorker||!w.PushManager||!w.Notification) return '這個瀏覽器不支援網頁推播，請改用 Chrome 或 Edge'
  return ''
}
/** The applicationServerKey from the server's base64url public key. */
export function keyBytes(base64url:string):Uint8Array {
  const base64=(base64url+'='.repeat((4-base64url.length%4)%4)).replace(/-/g,'+').replace(/_/g,'/')
  return Uint8Array.from(atob(base64),c=>c.charCodeAt(0))
}
/** A name for this browser the member can tell apart in the list. */
export function browserLabel(agent:string):string {
  const browser=/Edg\//.test(agent)?'Edge':/OPR\//.test(agent)?'Opera':/Chrome\//.test(agent)?'Chrome':/Firefox\//.test(agent)?'Firefox':/Safari\//.test(agent)?'Safari':'瀏覽器'
  const system=/Windows/.test(agent)?'Windows':/Android/.test(agent)?'Android':/iPhone|iPad/.test(agent)?'iOS':/Mac OS X/.test(agent)?'macOS':/Linux/.test(agent)?'Linux':''
  return [system,browser].filter(Boolean).join(' ')
}
/** A browser's state in the list. */
export function deviceState(d:NotifyDevice):string {
  if (d.stopped) return '管理員已停用'
  if (d.disabled_at) return d.last_error ? `已停用：${d.last_error}` : '已停用'
  if (d.failures) return `最近 ${d.failures} 次送出失敗：${d.last_error}`
  return d.last_success_at ? '正常' : '尚未送過'
}
/** The delivery id a notification's link opens (/?notify_delivery=12). */
export function deliveryFromURL(url:string,origin:string):number {
  try {return Number(new URL(url,origin).searchParams.get('notify_delivery'))||0} catch {return 0}
}

/** 通知測試's checks (通知方式 › 瀏覽器推播), in order: each waits for the one before it. */
export type TestState = 'ok'|'fail'|'wait'|'todo'
export type TestStep = {label:string;state:TestState;note:string}
export type TestFacts = {
  unsupported:string
  permission:string
  /** This browser's registration: undefined while it is read, null for none. */
  device:NotifyDevice|null|undefined
  /** The server's push to this browser: null before a test, 'sending' meanwhile. */
  sent:null|'sending'|{ok:boolean;error?:string}
  received:null|'waiting'|'yes'|'timeout'
  shown:null|'yes'|'no'
}
export const receiveSeconds = 30
export const windowsTips = '依序檢查：① Windows 設定 › 系統 › 通知：開啟「通知」，並允許 Google Chrome 或 Microsoft Edge；② 關閉「勿擾」與「專注」；③ 按 Windows 鍵＋N 打開通知中心，看通知是不是被收在那裡；④ 在瀏覽器的網站設定確認本站的「通知」是允許。改好後再測一次。'
export function testSteps(f:TestFacts):TestStep[] {
  const out:TestStep[]=[]
  let blocked=false
  const add=(label:string,state:TestState,note:string)=>{
    out.push(blocked?{label,state:'todo',note:'前一步通過後才會檢查'}:{label,state,note})
    if (state!=='ok') blocked=true
  }
  add('瀏覽器支援網頁推播',f.unsupported?'fail':'ok',f.unsupported||'支援')
  add('已允許本站的通知',f.permission==='granted'?'ok':'fail',f.permission==='granted'?'已允許'
    :f.permission==='denied'?'瀏覽器封鎖了本站的通知：在網址列左側的網站設定把「通知」改為允許，再測一次。'
    :'還沒允許：按上方「在這個瀏覽器啟用通知」。')
  const d=f.device
  add('這個瀏覽器已登記',d===undefined?'wait':d&&!d.disabled_at?'ok':'fail',d===undefined?'讀取中…'
    :d===null?'還沒登記：按上方「在這個瀏覽器啟用通知」。'
    :d.disabled_at?`推播已停用（${deviceState(d)}）：按上方「在這個瀏覽器啟用通知」重新啟用。`:`已登記為「${d.label||'這個瀏覽器'}」`)
  const s=f.sent
  add('伺服器送出推播',s===null?'todo':s==='sending'?'wait':s.ok?'ok':'fail',s===null?'按「開始測試」送一則測試通知'
    :s==='sending'?'送出中…':s.ok?'瀏覽器的推播服務已收下':`推播服務沒有收下：${s.error||'原因不明'}`)
  const r=f.received
  add('這個瀏覽器收到推播',r==='yes'?'ok':r==='timeout'?'fail':r==='waiting'?'wait':'todo',r==='yes'?'已收到，並交給 Windows 顯示'
    :r==='timeout'?`${receiveSeconds} 秒內沒有收到。可能是網路擋住了瀏覽器的推播服務（公司或學校網路常見），或瀏覽器在背景被關閉；換個網路或重新開啟瀏覽器再測一次。`
    :r==='waiting'?`等待中，最多 ${receiveSeconds} 秒…`:'')
  add('Windows 顯示通知',f.shown==='yes'?'ok':f.shown==='no'?'fail':'todo',f.shown==='yes'?'正常，盤中的通知也會這樣顯示'
    :f.shown==='no'?windowsTips:'畫面右下角有跳出「測試通知」嗎？請在下方回答')
  return out
}
