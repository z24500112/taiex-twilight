export interface IntradayRecovery {
 id:number;symbol:string;contract:string;session:string;trading_date:string;
 start:string;end:string;missing_minutes:number;state:string;reason:string;
 due_at:string;next_retry:string|null;recovered_at:string|null;version:string;job_id:number|null
}
export const recoveryDone=(r:IntradayRecovery)=>r.state==='complete'||r.state==='no_trades'
export function recoveryTitle(items:IntradayRecovery[]){
 if(!items.length)return ''
 const pending=items.filter(r=>!recoveryDone(r))
 if(!pending.length)return items.every(r=>r.state==='no_trades')?'空白時段已核對：無成交':'分時缺段已補齊'
 if(pending.some(r=>r.state==='paused'))return '分時補抓已暫停'
 if(pending.some(r=>r.state==='recovering'))return '分時缺段補抓中'
 if(pending.some(r=>r.state==='source_missing'))return '來源仍缺資料，等待後續核對'
 if(pending.some(r=>r.state==='waiting_retry'))return '分時缺段等待重試'
 if(pending.every(r=>r.state==='waiting_publication'))return '缺段等待盤後正式資料補齊'
 return '分時缺段已排入補抓'
}
