import {fieldDefinition,valueText,type DisplayDataset} from './display.ts'
type Row=Record<string,any>
export const dataSections=[['datasets','法人籌碼'],['chips','主力／分點'],['finance','財務營收'],['valuation','行情估值'],['events','股利事件'],['more','更多資料']] as const
export function datasetSection(d:{id:string;group:string}) {
 if(d.id==='TaiwanStockBrokerDailyConcentration'||d.group==='券商分點')return 'chips'
 return ({'籌碼':'datasets','財務與營收':'finance','行情與估值':'valuation','股利與事件':'events'} as Record<string,string>)[d.group]||'more'
}
export const defaultDataset:Record<string,string>={datasets:'TaiwanStockInstitutionalInvestorsBuySell',chips:'TaiwanStockBrokerDailyConcentration',finance:'TaiwanStockMonthRevenue',valuation:'TaiwanStockPER',events:'TaiwanStockDividend',more:'TaiwanStockActiveETFHolding'}
export function defaultRange(d:{id:string;group:string;on_demand?:boolean}) {
 if(d.group==='財務與營收')return '5y'
 if(d.group==='股利與事件')return '1y'
 if(d.on_demand||d.id==='TaiwanSecuritiesTraderInfo')return 'day'
 return '3m'
}
export function rangeStart(end:string,range:string) {
 const d=new Date(end+'T00:00:00Z');if(!Number.isFinite(d.getTime()))return end
 if(range==='52w'){d.setUTCDate(d.getUTCDate()-363);return d.toISOString().slice(0,10)}
 // Clamp month ends rather than overflowing e.g. May 31 into March.
 const day=d.getUTCDate();d.setUTCDate(1)
 if(range==='5y')d.setUTCFullYear(d.getUTCFullYear()-5)
 else if(range==='1y')d.setUTCFullYear(d.getUTCFullYear()-1)
 else if(range==='3m')d.setUTCMonth(d.getUTCMonth()-3)
 else return end
 const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();d.setUTCDate(Math.min(day,last));return d.toISOString().slice(0,10)
}
export const netTone=(v:unknown)=>v==null?'':Number(v)>0?'up':Number(v)<0?'down':''
export const lotsText=(v:unknown)=>v==null?'—':Number(v).toLocaleString('zh-TW',{maximumFractionDigits:3})
export function financialMatrix(rows:Row[],d:DisplayDataset){
 const periods=[...new Set(rows.map(r=>String(r._date||r.date)))].sort().reverse()
 const subjects=new Map<string,{key:string;label:string;sample:Row;values:Record<string,unknown>}>()
 for(const r of rows){const key=JSON.stringify([r.type,r.origin_name||'']);const item=subjects.get(key)||{key,label:valueText(d,'type',r.type,r),sample:r,values:{}};item.values[String(r._date||r.date)]=r.value;subjects.set(key,item)}
 const priority=['Revenue','GrossProfit','OperatingIncome','IncomeAfterTaxes','EPS','TotalAssets','TotalLiabilities','Equity','CashFlowsFromOperatingActivities','CashFlowsFromInvestingActivities','CashFlowsFromFinancingActivities']
 const order=(r:Row)=>{const i=priority.indexOf(r.type);return i<0?999:i}
 return {periods,subjects:[...subjects.values()].sort((a,b)=>order(a.sample)-order(b.sample)||a.label.localeCompare(b.label,'zh-TW'))}
}
export function monthlyRevenue(rows:Row[]):Row[]{
 const months=new Map<string,Row>()
 for(const r of rows){if(!r.revenue_year||!r.revenue_month)continue;const key=`${r.revenue_year}-${String(r.revenue_month).padStart(2,'0')}`;const old=months.get(key);if(!old||Number(r._revision||0)>=Number(old._revision||0))months.set(key,{...r,period:key})}
 const rate=(v:unknown,base:unknown)=>typeof v==='number'&&typeof base==='number'&&base!==0?(v-base)/Math.abs(base)*100:null
 return [...months.values()].sort((a,b)=>a.period.localeCompare(b.period)).map(r=>{const date=new Date(r.period+'-01T00:00:00Z');date.setUTCMonth(date.getUTCMonth()-1);const prev=date.toISOString().slice(0,7);return {...r,mom:rate(r.revenue,months.get(prev)?.revenue),yoy:rate(r.revenue,months.get(`${Number(r.revenue_year)-1}-${String(r.revenue_month).padStart(2,'0')}`)?.revenue)}})
}
// Categories are kept separate; a date with multiple categories is never
// silently reduced to one line or added together across incompatible units.
export function seriesGroups(rows:Row[],d:DisplayDataset&{keys?:string[];market_wide?:boolean}){
 const keys=[...new Set([...(d.keys||[]),...(d.market_wide?['stock_id']:[])])].filter(k=>!['date','revenue_year','revenue_month','year','price','time','Time','top_k'].includes(k)&&rows.some(r=>r[k]!=null))
 if(!keys.length)return [{key:'',label:'全部',rows}]
 const groups=new Map<string,{key:string;label:string;rows:Row[]}>()
 for(const r of rows){const key=JSON.stringify(keys.map(k=>r[k]??null));const group=groups.get(key)||{key,label:keys.map(k=>valueText(d,k,r[k],r)).join(' · '),rows:[]};group.rows.push(r);groups.set(key,group)}
 return [...groups.values()]
}
export function numericFields(rows:Row[],d:DisplayDataset){return [...new Set(rows.flatMap(r=>Object.keys(r)))].filter(k=>!['stock_id','date','year','revenue_year','revenue_month','top_k'].includes(k)&&fieldDefinition(d,k).kind==='number'&&rows.some(r=>typeof r[k]==='number'))}
