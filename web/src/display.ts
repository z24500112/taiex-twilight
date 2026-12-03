import { datasetNames } from './datasetNames.ts'

export const UNKNOWN_DEFINITION='資料定義待確認'
export interface DisplayField {label:string;description?:string;unit?:string;kind?:string;values?:Record<string,string>}
export interface DisplayDataset {id:string;name?:string;display?:{fields:Record<string,DisplayField>}}
const chinese=(v:string)=>/[\u3400-\u9fff]/.test(v)
export function publicText(value:unknown):string {
 if(value==null)return '—'
 return String(value)
  .replace(/Taiwan[A-Za-z0-9_]+/g,id=>datasetNames[id]||'資料集')
  .replace(/finmind[-_][\w-]+/gi,'系統籌碼算法（十五分點、零成交證據版）')
  .replace(/FinMind\s*算法/gi,'系統籌碼算法').replace(/FinMind/gi,'系統資料來源')
  .replace(/Sponsor\s*Pro/gi,'進階訂閱').replace(/Sponsor|Backer/gi,'資料訂閱')
  .replace(/LOCAL WORKSPACE|LOCAL FIRST/g,'研究工作台').replace(/本機私人空間/g,'會員研究空間').replace(/本機連線/g,'安全連線').replace(/本機管理者/g,'管理者').replace(/本機/g,'系統')
  .replace(/\bprice(?=\s*=)/g,'成交價').replace(/Mon-Fri/g,'週一至週五').replace(/\bTWD\b/g,'新台幣').replace(/\bOHLC\b/g,'開高低收')
}
export function fieldDefinition(dataset:DisplayDataset|undefined,key:string):DisplayField {
 return dataset?.display?.fields[key]||{label:UNKNOWN_DEFINITION,description:'此欄位尚無經確認的中文定義，原始內容保留於管理診斷。',kind:'unknown'}
}
export function fieldLabel(dataset:DisplayDataset|undefined,key:string){return fieldDefinition(dataset,key).label}
export function fieldUnit(dataset:DisplayDataset|undefined,key:string,row:Record<string,any>={}){
 if(dataset?.id?.startsWith('TaiwanStockActiveETFHolding')){
  if(['shares','shares_diff','change_shares'].includes(key)){
   const unit:Record<string,string>={stock:'股',etf:'股',bond:'面額',future:'口',futures:'口',option:'口'}
   if(unit[row.asset_type])return unit[row.asset_type]
  }
  if(key==='market_value'&&['TWD','NTD'].includes(row.currency))return '新台幣元'
 }
 if(key==='value'&&dataset?.id?.match(/FinancialStatements|BalanceSheet|CashFlowsStatement/))return row.type?.endsWith('_per')?'%':row.type==='EPS'?'元／股':'元'
 if(dataset?.id==='TaiwanStockTotalMarginPurchaseShortSale'&&['buy','sell','Return','TodayBalance','YesBalance'].includes(key))return row.name==='MarginPurchaseMoney'?'千元':'張'
 return fieldDefinition(dataset,key).unit||''
}
export function valueText(dataset:DisplayDataset|undefined,key:string,value:unknown,row:Record<string,any>={}):string {
 if(value==null||(typeof value==='string'&&value.trim()===''))return '—'
 const f=fieldDefinition(dataset,key),text=String(value)
 if(f.kind==='unknown')return UNKNOWN_DEFINITION
 if(f.kind==='financial'){
  const origin=row.origin_name
  const label=typeof origin==='string'&&chinese(origin)?origin:f.values?.[text]||dataset?.display?.fields.type?.values?.[String(row.type)]
  return label?publicText(label)+(String(row.type).endsWith('_per')&&!String(label).includes('%')?'（占比）':''):UNKNOWN_DEFINITION
 }
 if(f.values?.[text])return f.values[text]
 if(dataset?.id==='TaiwanStockDividendResult'&&key==='stock_or_cache_dividend')return ({'權':'除權','息':'除息','權息':'除權息'} as Record<string,string>)[text]|| (chinese(text)?text:UNKNOWN_DEFINITION)
 if(f.kind==='holding_range'){
  if(text==='total')return '合計'
  if(text==='difference')return '差異股數'
  if(/^more than [\d,]+$/i.test(text))return text.replace(/^more than /i,'')+' 股以上'
  if(/^[\d,]+\s*[-~]\s*[\d,]+$/.test(text))return text.replace(/\s*[-~]\s*/,'～')+' 股'
 }
 if(dataset?.id==='TaiwanStockInfo'&&key==='industry_category'&&text==='ETF')return '指數股票型基金'
 if(['note','Note'].includes(key)&&['None','none','null','nan'].includes(text))return '無註記'
 if(key==='yweek'&&/^\d{4}W\d{2}$/.test(text))return text.replace(/(\d{4})W(\d{2})/,'$1 年第 $2 週')
 if(key==='ymonth'&&/^\d{4}M\d{2}$/.test(text))return text.replace('M',' 年 ')+' 月'
 if(f.kind==='enum')return chinese(text)?publicText(text):UNKNOWN_DEFINITION
 if(f.kind==='identifier'||f.kind==='date'||f.kind==='name')return publicText(text)
 if(typeof value==='boolean')return value?'是':'否'
 if(typeof value==='number')return Number.isFinite(value)?value.toLocaleString('zh-TW',{maximumFractionDigits:4}):'—'
 if(typeof value==='object')return UNKNOWN_DEFINITION // rendered as a structured list by the view
 if(chinese(text))return publicText(text)
 if(/^-?[\d,.]+%?$/.test(text))return text
 return UNKNOWN_DEFINITION
}
export function sourceLabel(value:unknown){
 const s=String(value||'');if(!s)return '—'
 if(/finmind/i.test(s))return '系統資料來源'
 if(/twse/i.test(s))return '臺灣證券交易所'
 if(/tpex/i.test(s))return '證券櫃檯買賣中心'
 if(/excel/i.test(s))return 'Excel 原始指標'
 if(chinese(s))return publicText(s)
 return '交易資料來源'
}
