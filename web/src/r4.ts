// R4 崩盤破底反轉判讀 for the index and TX futures page. The server computes
// every reading (internal/r4); this module only labels what it returns.
// An answer's active is true, false or null; null means the data was not
// complete and is never shown as false.

export interface R4Answer{code:string;active:boolean|null;label:string}
export interface R4Outcome{status:string;outcomeDate:string|null;daysToOutcome:number|null}
export interface R4Notice{
 noticeId:string;stateCode:number;issuedAt:string;eventId:string;lockedLow:number;lockedLowDate:string;lockedLowKind:string
 displayEndedAt:string|null;displayEndReason:string|null
 outcome?:R4Outcome;target?:number;oneBreak?:R4Outcome;twoBreak?:R4Outcome;observedSeparatedBreakDates?:string[]
 windows?:(R4Outcome&{tradingDays:number})[]
}
export interface R4Payload{
 asOf:string
 legacyExcel:{C:string;CHeader:string;F:string;FHeader:string}
 stateCode:number|null;scope:string;crashActive:boolean|null
 risk:{score:number|null;maxScore:number;factors:Record<'foreignFutures'|'marginDensity'|'price'|'otc',0|1|null>}
 r4:{mainReading:string;crash:R4Answer;rebreak:R4Answer;reversal:R4Answer;activeLockedLow:{value:number;kind:string;issuedAt:string;noticeId:string}|null}
 data:{status:string;complete:boolean;qualityNotes:string[]}
 history:{
  currentFirstWarningDate:string|null;historicalFirstWarningDate:string|null
  lastCrashRelease:{date:string;reasonCode:string;reason:string}|null
  lastReversal:R4Notice|null;lastRebreak:R4Notice|null;lastHoldClue:R4Notice|null
  historicalLow:{closing:number|null;closingDate:string|null;intraday:number|null;intradayDate:string|null}
 }|null
}
export interface R4Pending{date:string;missing:string[];reason:string;attempts:number;next_attempt:string}
export interface R4Response{requested_date:string|null;first_date:string|null;latest_date:string|null;reading:R4Payload|null;pending:R4Pending|null}

// Only the TAIEX, the TPEx index and TX futures carry the reading.
export const r4Applies=(id:string)=>id==='IDX:TAIEX'||id==='IDX:TPEX'||id.startsWith('FUT:TX:')

export const r4Path=(date:string)=>'/market-data/r4'+(date?'?'+new URLSearchParams({date}):'')
// The workbook through a reading's date, in the accepted R4 Excel layout.
export const r4ExportPath=(date:string)=>'/api/v1/market-data/r4/export?'+new URLSearchParams({date})

export type R4Tone='active'|'off'|'unknown'
export const r4Tone=(a:R4Answer|null|undefined):R4Tone=>a?.active===true?'active':a?.active===false?'off':'unknown'

export const r4Date=(d:string|null|undefined)=>d?d.split('-').join('/'):'—'
export const r4Number=(v:number|null|undefined)=>v==null?'—':v.toLocaleString('zh-TW',{minimumFractionDigits:2,maximumFractionDigits:2})

const missingNames:Record<string,string>={taiex:'加權指數日線',otc:'櫃買指數收盤',foreignCash:'外資現貨買賣超',margin:'上市融資金額',txOI:'臺指期外資未平倉',marketCap:'上市總市值'}
export const r4Missing=(keys:string[])=>keys.map(k=>missingNames[k]||k).join('、')

export const r4Factors:[keyof R4Payload['risk']['factors'],string][]=[['foreignFutures','外資期貨惡化'],['marginDensity','融資壓力'],['price','價格轉弱'],['otc','櫃買轉弱']]
export const r4Factor=(v:0|1|null)=>v===1?'成立':v===0?'未成立':'資料不足'

const verdict=(o:R4Outcome|undefined,names:Record<string,string>)=>!o?'待定':(names[o.status]||'待定')+(o.status!=='pending'&&o.outcomeDate?'（'+r4Date(o.outcomeDate)+'）':'')

// One past notice as known on the reading's date.
export function r4NoticeLine(n:R4Notice):string{
 const head=`${r4Date(n.issuedAt)} 發出，鎖定${n.lockedLowKind} ${r4Number(n.lockedLow)}`
 if(n.stateCode===2)return `${head}，目標 ${r4Number(n.target)}：`+verdict(n.outcome,{success:'已達標',failure:'已跌破鎖點',late:'發訊時已達標'})
 if(n.stateCode===3)return `${head}：一次破底`+verdict(n.oneBreak,{success:'已發生',failure:'未發生（波段已結案）'})
 return `${head}：`+(n.windows||[]).map(w=>`${w.tradingDays}日`+verdict(w,{success:'守住',failure:'跌破'})).join('、')
}

// What the panel says about the requested day when its reading is older.
export function r4Status(res:R4Response,date:string):string{
 if(!res.reading)return res.first_date&&date&&date<res.first_date?`R4 判讀自 ${r4Date(res.first_date)} 起提供`:'尚無 R4 判讀'
 if(res.pending)return `${r4Date(res.pending.date)} 判讀待更新：尚缺 ${r4Missing(res.pending.missing)||'資料核對'}`
 if(date&&res.reading.asOf<date)return `${r4Date(date)} 非交易日或尚無判讀，顯示前一交易日`
 return ''
}
