// The Pine script notification page's data and rules, apart from its markup.
// A notification is a v6 indicator, a stock scope chosen as a screening's and
// the phrases to be mailed about; the server reads the script's texts,
// calculates each trading day and sends the mail (internal/pinenotify).

export type NotifyUniverse = {markets:string[];symbols:string[];include_etf:boolean;watch_only:boolean
  watch_group_ids?:number[];capital_tiers?:string[]}
/** A phrase the script can draw on candles, read from its syntax tree. */
export type MarkerCandidate = {text:string;kinds:string[];lines:number[];dynamic:boolean}
export type NotifyAnalysis = {error?:string;title?:string;candidates:MarkerCandidate[];sinks:number;dynamic:boolean}
export type NotifyRun = {id:number;rule_id:number;trading_date:string;origin:'schedule'|'manual'
  state:'queued'|'running'|'completed'|'failed'|'cancelled';sample:number;total:number;done:number;hits:number;errors:number;error:string
  send_mail:boolean;mail_state:'pending'|'skipped'|'sent'|'failed';mail_error:string;mailed_to:string;mailed_at:string|null
  created_at:string;started_at:string|null;completed_at:string|null}
export type NotifyDraft = {name:string;script_id:number|null;source:string;bars:number;universe:NotifyUniverse;markers:string[]
  notify_all:boolean;trigger_mode:'prices'|'postclose';send_empty:boolean;enabled:boolean}
export type NotifyRule = NotifyDraft & {id:number;armed_at:string|null;analysis_state:'pending'|'done'|'failed'
  analysis?:NotifyAnalysis|null;last_run:NotifyRun|null}
/** A phrase a run found on the candles, with how many stocks showed it. */
export type SeenPhrase = {text:string;stocks:number}

export const barChoices = [500,1000,2000,5000]

export const newDraft = ():NotifyDraft => ({name:'新的通知',script_id:null,source:'',bars:500,
  universe:{markets:['twse','tpex'],symbols:[],include_etf:false,watch_only:false},markers:[],notify_all:false,
  trigger_mode:'prices',send_empty:true,enabled:false})

function scope(u:NotifyUniverse):NotifyUniverse {
  return {markets:[...u.markets],symbols:[...u.symbols],include_etf:!!u.include_etf,watch_only:!!u.watch_only,
    ...(u.watch_only&&u.watch_group_ids?{watch_group_ids:[...u.watch_group_ids]}:{}),
    ...(u.capital_tiers?.length?{capital_tiers:[...u.capital_tiers]}:{})}
}
/** What the page edits of a saved notification, in the order it is sent. */
export const draftOf = (rule:NotifyDraft):NotifyDraft => ({name:rule.name,script_id:rule.script_id??null,source:rule.source,bars:rule.bars,
  universe:scope(rule.universe),markers:[...rule.markers],notify_all:rule.notify_all,trigger_mode:rule.trigger_mode,
  send_empty:rule.send_empty,enabled:rule.enabled})
export const sameDraft = (a:NotifyDraft,b:NotifyDraft) => JSON.stringify(draftOf(a))===JSON.stringify(draftOf(b))

/** Stock codes typed with commas or spaces between them, each once. */
export function parseSymbols(text:string):string[] {
  return [...new Set(text.split(/[,，、\s]+/).map(code=>code.trim().toUpperCase()).filter(Boolean))]
}

export function universeError(u:NotifyUniverse):string {
  if (!u.markets.length) return '請至少選擇一個市場'
  if (u.symbols.length>5000) return '指定代號最多 5000 檔'
  if (u.symbols.some(code=>code.length>12)) return '股票代號不正確'
  if (u.watch_only && u.watch_group_ids && !u.watch_group_ids.length) return '請至少選擇一個自選群組'
  return ''
}

/** Why a notification cannot be saved yet, in the member's words. */
export const draftError = (draft:NotifyDraft):string => draftProblem(draft)?.message??''
/** The same with the part of the page it is about, to mark and lead to. */
export function draftProblem(draft:NotifyDraft):{field:'name'|'source'|'scope'|'markers';message:string}|null {
  const name=draft.name.trim()
  if (!name) return {field:'name',message:'請填寫通知名稱'}
  if ([...name].length>60) return {field:'name',message:'通知名稱最多 60 個字'}
  if (!draft.source.trim()) return {field:'source',message:'請貼上 Pine Script 原始碼'}
  if (!/^\s*\/\/\s*@version\s*=\s*6\s*$/m.test(draft.source)) return {field:'source',message:'Pine 腳本通知只接受 //@version=6 的指標'}
  if (/^\s*(?:strategy|library)\s*\(/m.test(draft.source)) return {field:'source',message:'Pine 腳本通知只接受指標，不接受策略與函式庫'}
  const universe=universeError(draft.universe)
  if (universe) return {field:'scope',message:universe}
  if (draft.enabled && !draft.notify_all && !draft.markers.length) return {field:'markers',message:'啟用前請至少勾選一個要通知的標記文字，或選擇不篩選'}
  return null
}

export const cleanMarker = (text:string) => text.replace(/[\r\n]+/g,' ').trim().slice(0,100)
export function toggleMarker(markers:string[],text:string,on:boolean):string[] {
  const marker=cleanMarker(text)
  if (!marker) return markers
  const rest=markers.filter(m=>m!==marker)
  return on ? [...rest,marker] : rest
}

export type PhraseRow = {text:string;from:'script'|'custom';kinds:string[];lines:number[];dynamic:boolean;stocks?:number;checked:boolean}
/** The checklist: the phrases read from the script, then the member's own
 *  keywords that the script's list does not have. A phrase seen in the last
 *  run carries how many stocks showed a line containing it. */
export function phraseRows(analysis:NotifyAnalysis|null|undefined,seen:SeenPhrase[],markers:string[]):PhraseRow[] {
  const chosen=new Set(markers)
  const shown=(text:string) => {
    let stocks=0
    for (const phrase of seen) if (phrase.text.includes(text)) stocks=Math.max(stocks,phrase.stocks)
    return seen.length ? {stocks} : {}
  }
  const rows:PhraseRow[]=(analysis?.candidates??[]).map(c=>({text:c.text,from:'script',kinds:c.kinds,lines:c.lines,dynamic:c.dynamic,
    ...shown(c.text),checked:chosen.has(c.text)}))
  const listed=new Set(rows.map(row=>row.text))
  for (const marker of markers) if (!listed.has(marker)) rows.push({text:marker,from:'custom',kinds:[],lines:[],dynamic:false,...shown(marker),checked:true})
  return rows
}

export const kindNames:Record<string,string> = {label:'標籤',shape:'圖形',char:'字元'}
export const marketNames:Record<string,string> = {twse:'上市',tpex:'上櫃',emerging:'興櫃',etf:'ETF'}

export const runActive = (run:Pick<NotifyRun,'state'>|null|undefined) => run?.state==='queued'||run?.state==='running'

/** A run's state in a few words. */
export function runState(run:NotifyRun):string {
  switch (run.state) {
    case 'queued': return '排隊中'
    case 'running': return run.total ? `計算中 ${run.done}／${run.total}（${Math.floor(run.done/run.total*100)}%）` : '準備股票清單'
    case 'completed': return `${run.hits} 檔符合`+(run.errors?`，${run.errors} 檔失敗`:'')
    case 'failed': return '執行失敗'
    case 'cancelled': return '已取消'
  }
}
export function runKind(run:NotifyRun):string {
  if (run.sample) return `抽樣試跑 ${run.sample} 檔`
  return run.origin==='schedule' ? '每日排程' : '手動執行'
}
export function mailState(run:NotifyRun):string {
  if (run.state==='queued'||run.state==='running') return run.send_mail ? '完成後寄出' : '不寄信'
  switch (run.mail_state) {
    case 'sent': return '已寄到 '+run.mailed_to
    case 'pending': return '寄送中'
    case 'failed': return '寄送失敗'+(run.mail_error?'：'+run.mail_error:'')
    case 'skipped': return run.state==='completed'&&run.send_mail ? '沒有符合的股票，未寄信' : '未寄信'
  }
}
