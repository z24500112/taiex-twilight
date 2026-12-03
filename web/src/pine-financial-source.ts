import type {PineBar, PineInstrument, PineRead} from './pine-data.ts'
import {loadPineEventDataset, type PineEventDataset} from './pine-events.ts'
import {periodBounds, type PineUnit} from './pine-periods.ts'
import {timeZone} from './pine-session-clock.ts'

const sourceZone='America/New_York'
const clock=timeZone(sourceZone)!
const day=86_400_000
const sourcePattern=/^FUND:(TWSE|TPEX);([0-9]{4}|00[0-9]{2,4}[A-Z]?);([A-Z][A-Z0-9_]*)_(FQ|FH|FY|TTM|D)$/i

export function financialTicker(ticker:string) {
  const parts=sourcePattern.exec(ticker.toUpperCase())
  if(!parts)return
  const [,exchange,code,field,period]=parts
  return {id:parts[0],ticker:parts[0].slice(5),issuer:exchange+':'+code,code,field,period}
}

// Display labels from the native Taiwan financial-index symbol metadata.
const names:Record<string,string>={
  TOTAL_EQUITY:'Total equity', SHRHLDRS_EQUITY:"Shareholders' equity", COMMON_EQUITY_TOTAL:'Common equity (total)',
  MINORITY_INTEREST:'Minority interest', COMMON_STOCK_PAR:'Common stock par / Carrying value',
  ADDITIONAL_PAID_IN_CAPITAL:'Additional paid-in capital / Capital surplus', PAID_IN_CAPITAL:'Paid in capital',
  RETAINED_EARNINGS:'Retained earnings', OTHER_COMMON_EQUITY:'Other common equity', TREASURY_STOCK_COMMON:'Treasury stock (common)',
  PREFERRED_STOCK_CARRYING_VALUE:'Preferred stock, carrying value', LONG_TERM_DEBT:'Long term debt',
  OTHER_LIABILITIES_TOTAL:'Other non-current liabilities (total)', DEFERRED_TAX_LIABILITIES:'Deferred tax liabilities',
  TOTAL_NON_CURRENT_LIABILITIES:'Total non-current liabilities', LONG_TERM_DEBT_EXCL_CAPITAL_LEASE:'Long term debt (excl. lease liabilities)',
  TOTAL_LIABILITIES:'Total liabilities', TOTAL_ASSETS:'Total assets', EQUITY_TO_ASSET:'Equity to assets ratio',
  TOTAL_CURRENT_ASSETS:'Total current assets', TOTAL_CURRENT_LIABILITIES:'Total current liabilities',
  TOTAL_INVENTORY:'Total inventory', CURRENT_RATIO:'Current ratio', QUICK_RATIO:'Quick ratio',
}

const quarterlyNames:Record<string,string>={
  INCOME_TAX_PAYABLE:'Income tax payable', CASH_N_EQUIVALENTS:'Cash & equivalents',
  CASH_N_SHORT_TERM_INVEST:'Cash and short term investments', TOTAL_NON_CURRENT_ASSETS:'Total non-current assets',
  PPE_TOTAL_NET:'Net property/plant/equipment', DEFERRED_TAX_ASSESTS:'Deferred tax assets',
  TOTAL_LIABILITIES_SHRHLDRS_EQUITY:"Total liabilities & shareholders' equities", BOOK_VALUE_PER_SHARE:'Book value per share',
  TOTAL_SHARES_OUTSTANDING:'Total common shares outstanding', BASIC_SHARES_OUTSTANDING:'Average basic shares outstanding',
  DILUTED_SHARES_OUTSTANDING:'Diluted shares outstanding', EARNINGS_PER_SHARE_BASIC:'Basic earnings per share (basic EPS)',
  EARNINGS_PER_SHARE_DILUTED:'Diluted earnings per share (diluted EPS)',
  TOTAL_REVENUE:'Total revenue', GROSS_PROFIT:'Gross profit', NET_INCOME:'Net income', OPER_INCOME:'Operating income',
}

function gap(message:string) {
  return Object.assign(Error('相容性缺口：'+message),{status:422})
}

export async function loadFinancialSource(source:NonNullable<ReturnType<typeof financialTicker>>,cutoff:string,read:PineRead,signal?:AbortSignal) {
  const observations=await loadPineEventDataset('financial',source.issuer,source.field,source.period,cutoff,read,signal)
  const name=names[source.field]??(source.period==='FQ'?quarterlyNames[source.field]:undefined)
  const {unit}=observations
  if(!name||!['TWD','ratio','shares','TWD/share'].includes(unit))
    throw gap('尚未核對 '+source.id+' 的財報商品規格')
  // Share counts have no currency and trade in whole shares. EPS and book
  // value both use TWD per share but expose different native tick sizes.
  const scale=unit==='TWD/share'?(source.field==='BOOK_VALUE_PER_SHARE'?1000:10000):unit==='ratio'?100:1
  const instrument:PineInstrument={symbol:source.id,ticker:source.ticker,name:name+' '+source.code,
    kind:'financial',market:'FUND',timezone:sourceZone,currency:unit==='ratio'||unit==='shares'?'NONE':'TWD',pricescale:scale}
  return {instrument,observations}
}

export function financialBars(data:PineEventDataset,unit:PineUnit,count:number,cutoff:string):PineBar[] {
  if(unit===''||unit==='S'||unit==='T')return []
  if(unit==='D'&&count!==1)throw gap('尚未核對財報商品的多日 K 棒邊界')
  const bars:PineBar[]=[]
  let previous=-Infinity
  for(const point of data.items){
    const open=point.openTime??point.time
    if(!Number.isSafeInteger(open)||open<=previous)throw gap('財報來源缺少依時序排列的觀測時間')
    previous=open
    const local=clock.local(open)
    const date=new Date(local).toISOString().slice(0,10)
    if(date>cutoff)continue
    if(local%day!==0||point.closeTime!==undefined&&point.closeTime!==clock.instant(local+day))
      throw gap('財報觀測時間無法對應紐約日線')
    const bounds=unit==='D'?{start:local,end:local+day}:periodBounds(local,unit,count)
    const openTime=unit==='D'?open:clock.instant(bounds.start)
    const closeTime=point.closeTime!==undefined&&unit==='D'?point.closeTime:clock.instant(bounds.end)
    const value=point.value===null||unit==='D'?point.value:Number(point.value.toFixed(8))
    const prior=bars.at(-1)
    if(prior?.openTime===openTime){
      if(value!==null){
        prior.open??=value
        prior.high=prior.high===null?value:Math.max(prior.high,value)
        prior.low=prior.low===null?value:Math.min(prior.low,value)
        prior.close=value
        prior.missing=false
      }
    }else{
      bars.push({date:new Date(bounds.start).toISOString().slice(0,10),openTime,closeTime,open:value,high:value,low:value,
        close:value,volume:null,forming:false,missing:value===null,gapBefore:false,session:'regular'})
    }
  }
  return bars
}
