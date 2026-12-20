// 盤後總覽's news (user, 2026-12-20): 投顧新聞 (台股) and 國際新聞 (全世界)
// above 市場觀察, two columns, each with two feeds. The server reads the
// feeds every ten minutes (internal/news); only headlines, 鉅亨網's short
// summaries and links are shown, the article stays at its source.

export type NewsFeedID = 'advisor'|'tw'|'world_finance'|'world'|'english'
export type NewsStock = {symbol:string;name:string}
export type NewsItem = {id:number;title:string;summary:string;url:string;publisher:string;published_at:string;stocks:NewsStock[]}
export type NewsFeed = {items:NewsItem[];updated_at:string|null;error:string}
export type NewsList = {feeds:Record<NewsFeedID,NewsFeed>;interval_minutes:number}

export type NewsColumn = {id:'tw-market'|'world';title:string;note:string;feeds:{id:NewsFeedID;label:string;source:string;lang?:string}[]}
// The sources behind each feed (user, 2026-12-20 and 12-21; internal/news Sources).
export const newsColumns:NewsColumn[] = [
  {id:'tw-market',title:'投顧新聞',note:'台股',feeds:[
    {id:'advisor',label:'投顧觀點',source:'Google 新聞、Yahoo股市'},
    {id:'tw',label:'台股要聞',source:'鉅亨網、Yahoo股市、經濟日報、MoneyDJ、工商時報'}]},
  {id:'world',title:'國際新聞',note:'全世界',feeds:[
    {id:'world_finance',label:'國際財經',source:'鉅亨網、Yahoo股市'},
    {id:'world',label:'國際要聞',source:'Google 新聞、BBC 中文、自由時報'},
    {id:'english',label:'英文媒體',source:'CNBC、BBC、MarketWatch、Investing.com、紐約時報、衛報',lang:'en'}]},
]
/** How many headlines a column shows without scrolling, and at most. */
export const newsShown = 8, newsMax = 50
/** How many tagged stocks a headline's row has room for; the rest are counted. */
export const stocksShown = 2

const taipei = (iso:string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
    .formatToParts(new Date(iso)).map(p=>[p.type,p.value]))
  return {day:`${parts.year}-${parts.month}-${parts.day}`,md:`${parts.month}/${parts.day}`,hm:`${parts.hour}:${parts.minute}`}
}
/** A headline's time in Taipei: 21:35 today, 12/19 08:10 before. */
export function newsTime(iso:string, now:Date = new Date()):string {
  const at = taipei(iso), today = taipei(now.toISOString())
  return at.day === today.day ? at.hm : `${at.md} ${at.hm}`
}

const storageKey = (column:string) => 'news-feed:'+column
/** The feed a column last showed, if it is still one of its feeds. */
export function savedFeed(column:NewsColumn, storage:Pick<Storage,'getItem'>|undefined):NewsFeedID {
  let saved:string|null = null
  try {saved = storage?.getItem(storageKey(column.id)) ?? null} catch {}
  return column.feeds.find(f=>f.id===saved)?.id ?? column.feeds[0].id
}
export function saveFeed(column:NewsColumn, feed:NewsFeedID, storage:Pick<Storage,'setItem'>|undefined) {
  try {storage?.setItem(storageKey(column.id), feed)} catch {}
}
/** The next tab for the arrow, Home and End keys, or null for another key. */
export function nextTab(key:string, index:number, count:number):number|null {
  if (key==='ArrowRight') return (index+1)%count
  if (key==='ArrowLeft') return (index-1+count)%count
  if (key==='Home') return 0
  if (key==='End') return count-1
  return null
}
