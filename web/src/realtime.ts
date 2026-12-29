// Made once: a script's sixty thousand minute bars each ask for their day.
const taipeiDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'})
export function taipeiDate(value:string|number|Date):string {
 const date=new Date(value)
 return Number.isNaN(date.getTime())?'':taipeiDay.format(date)
}
export function currentQuotes<T extends {trading_date?:string;source_time?:string}>(rows:T[],date:string):T[]{
 return rows.filter(q=>q.trading_date===date&&!!q.source_time&&taipeiDate(q.source_time)===date)
}
// Where TWSE's session stands, by the server's clock: open while it trades,
// closed from 13:30 on a day the live feed has quotes of.
export type MarketSession={open:boolean;closed?:boolean;date:string}
/** Whether a stock followed to the newest data still reads today from the live
 * feed: the market has closed and the day's official prices are not in. A stock
 * without a trade today has nothing to show of it; quotes not read yet do not
 * hold the page back. */
export function awaitsOfficialDay(session:MarketSession|null|undefined,formal:string|undefined,date:string,
  quotes?:{trading_date?:string;source_time?:string;close?:unknown}[]):boolean{
 if(!session?.closed||session.date!==date||!formal||formal>=date)return false
 return !quotes||currentQuotes(quotes,date).some(q=>Number(q.close)>0)
}
