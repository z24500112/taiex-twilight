export interface MarketBar {
 product:string;contract:string;trading_date:string;session:string;start:string;end:string
 open:number|null;high:number|null;low:number|null;close:number|null;volume:number|null
 market_amount?:number|null;market_volume?:number|null;change?:number;settlement?:number;open_interest?:number
 market_volume_source?:'official'|'sampled'|'mixed';market_amount_source?:'official'|'sampled'|'mixed';activity_missing?:string[]
 source:'official'|'sampled';missing:string[];forming:boolean;rollover:boolean;revision:number
}
export const marketNames:Record<string,string>={'IDX:TAIEX':'台灣加權指數','IDX:TPEX':'櫃買指數','FUT:TX:NEAR':'臺指期近月連續'}
export const marketName=(id:string)=>marketNames[id]||'臺指期 '+id.slice(-6,-2)+'/'+id.slice(-2)
export const isMarketID=(id:string)=>id.startsWith('IDX:')||id.startsWith('FUT:TX:')
export function marketTimeline(rows:MarketBar[],interval:string):MarketBar[]{
 if(interval==='day')return rows
 const n=Number(interval)||1,out:MarketBar[]=[]
 for(const row of rows){const last=out.at(-1);if(last){const same=last.trading_date===row.trading_date&&last.session===row.session&&last.contract===row.contract
  const from=Date.parse(last.end),until=Date.parse(row.start)
  if(same&&until>from){for(let at=from;at<until;at+=n*60000)out.push({...row,start:new Date(at).toISOString(),end:new Date(Math.min(until,at+n*60000)).toISOString(),open:null,high:null,low:null,close:null,volume:null,market_volume:null,market_amount:null,market_volume_source:undefined,market_amount_source:undefined,activity_missing:['未取得此區間市場量額'],missing:['未取得此區間行情'],forming:false})}
 };out.push(row)}return out
}
export function marketTechnicalRows(rows:MarketBar[],daily:boolean){return rows.map((r,i)=>{
 const gap=(b:MarketBar)=>b.close==null||b.missing.some(s=>!/成交量|累積量/.test(s)&&/缺少|缺段|未取得/.test(s))
 return {key:r.start,volume:marketVolume(r),close:r.close,high:r.high,low:r.low,session:(daily?'day':r.session)+':'+r.contract,
 reset:r.rollover||gap(r)||!!(i&&gap(rows[i-1])),estimated:r.source==='sampled'||gap(r),forming:r.forming}
})}
/** UI volume is lots for indices, single-sided contracts for futures. */
export function marketVolume(row:MarketBar|null|undefined):number|null {
 if(!row)return null
 const v=row.product==='TX'?row.volume:row.market_volume
 return v==null||!Number.isFinite(v)||v<0?null:row.product==='TX'?v:v/1000
}
export const marketVolumeLabel=(future:boolean)=>future?'成交量（口）':'市場成交量（張）'
export const marketActivitySource=(source:string|undefined)=>source==='official'?'正式統計':source==='sampled'?'採樣估算':source==='mixed'?'含採樣估算':'缺資料'
export function remapMarketSelection(key:string|null,rows:MarketBar[]):string|null {
 if(!key)return null
 const at=Date.parse(key)
 return rows.find(b=>Date.parse(b.start)<=at&&at<Date.parse(b.end))?.start||null
}
export function preserveMarketRange(old:{first?:string;last?:string;count:number;follow:boolean},rows:MarketBar[]){const size=Math.min(rows.length,old.count);if(old.follow||!old.last)return {start:Math.max(0,rows.length-size),count:size};let end=rows.findIndex(b=>Date.parse(b.start)>Date.parse(old.last!));if(end<0)end=rows.length;return {start:Math.max(0,end-size),count:size}}
export function marketTime(t:string){return new Date(t).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})}
