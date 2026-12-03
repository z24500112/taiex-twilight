export function taipeiDate(value:string|number|Date):string {
 const date=new Date(value)
 return Number.isNaN(date.getTime())?'':new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'}).format(date)
}
export function currentQuotes<T extends {trading_date?:string;source_time?:string}>(rows:T[],date:string):T[]{
 return rows.filter(q=>q.trading_date===date&&!!q.source_time&&taipeiDate(q.source_time)===date)
}
