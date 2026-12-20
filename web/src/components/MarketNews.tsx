import {useRef, useState, type KeyboardEvent} from 'react'
import {timeText} from '../api'
import {newsColumns, newsMax, newsShown, newsTime, nextTab, saveFeed, savedFeed, stocksShown, type NewsColumn, type NewsFeedID, type NewsList} from '../news'
import {useResource} from './DataHooks'
import './MarketNews.css'

const storage = () => {try {return window.localStorage} catch {return undefined}}

/** 盤後總覽's news above 市場觀察 (user, 2026-12-20): 投顧新聞 and 國際新聞
 *  side by side, each with two feeds. Both columns are the same height
 *  whatever they hold (user: 要對稱): every headline takes one row of the same
 *  height, eight rows show and the rest scroll. A headline opens its article
 *  at the source; a stock it is about opens the stock's page. */
export default function MarketNews({openStock}:{openStock:(symbol:string)=>void}) {
  const list = useResource<NewsList>('/news', 5*60*1000)
  return <div className="news-grid">
    {newsColumns.map(column=><NewsPanel key={column.id} column={column} list={list.data} error={list.error} openStock={openStock}/>)}
  </div>
}

function NewsPanel({column,list,error,openStock}:{column:NewsColumn;list:NewsList|null;error:string;openStock:(symbol:string)=>void}) {
  const [feed,setFeed] = useState<NewsFeedID>(()=>savedFeed(column,storage()))
  const tabs = useRef<(HTMLButtonElement|null)[]>([])
  const pick = (id:NewsFeedID) => {setFeed(id);saveFeed(column,id,storage())}
  const onKey = (event:KeyboardEvent, index:number) => {
    const next = nextTab(event.key,index,column.feeds.length)
    if (next===null) return
    event.preventDefault()
    pick(column.feeds[next].id)
    tabs.current[next]?.focus()
  }
  const data = list?.feeds[feed]
  const meta = column.feeds.find(f=>f.id===feed)!, source = meta.source
  const items = data?.items ?? []
  const shown = items.slice(0,newsMax)
  const panel = `news-${column.id}-panel`
  return <section className="panel news-panel" aria-label={column.title}>
    <div className="panel-header">
      <div><h2>{column.title}</h2><p>{column.note}{data?.updated_at?` · 更新於 ${timeText(data.updated_at)}`:''}</p></div>
      <div className="news-tabs" role="tablist" aria-label={column.title+'來源'}>
        {column.feeds.map((f,i)=><button key={f.id} ref={el=>{tabs.current[i]=el}} type="button" role="tab" id={'news-tab-'+f.id}
          aria-selected={feed===f.id} aria-controls={panel} tabIndex={feed===f.id?0:-1} className={feed===f.id?'active':''}
          onClick={()=>pick(f.id)} onKeyDown={e=>onKey(e,i)}>{f.label}</button>)}
      </div>
    </div>
    <div id={panel} role="tabpanel" aria-labelledby={'news-tab-'+feed} className="news-body">
      {!list&&!error&&<p className="loading-row" role="status"><span className="spinner" aria-hidden/>載入新聞…</p>}
      {!list&&error&&<p className="news-empty news-error" role="status">{error}</p>}
      {data?.error&&<p className="news-warn" role="status">新聞暫時無法更新（{data.error}），下面是之前讀到的。</p>}
      {list&&!items.length&&<p className="news-empty">{data?.updated_at?'目前沒有新聞。':`新聞還沒讀到：伺服器每 ${list.interval_minutes} 分鐘更新一次。`}</p>}
      {shown.length>0&&<ul className="news-list" key={feed} tabIndex={0} aria-label={meta.label} lang={meta.lang}>
        {shown.map(item=>{
          const tagged=item.stocks.slice(0,stocksShown), hidden=item.stocks.slice(stocksShown)
          return <li key={item.id} className="news-item">
            <a className="news-title" href={item.url} target="_blank" rel="noopener noreferrer" title={item.title}>{item.title}</a>
            <div className="news-meta">
              <time dateTime={item.published_at} title={timeText(item.published_at)}>{newsTime(item.published_at)}</time>
              {item.publisher&&<span className="news-publisher">{item.publisher}</span>}
              {item.summary&&<span className="news-summary" title={item.summary}>{item.summary}</span>}
              {tagged.map(s=><button key={s.symbol} type="button" className="news-stock" title={`打開 ${s.symbol} ${s.name} 的個股頁`} onClick={()=>openStock(s.symbol)}>{s.symbol} {s.name}</button>)}
              {hidden.length>0&&<span className="news-more-stocks" title={hidden.map(s=>s.symbol+' '+s.name).join('、')}>+{hidden.length}</span>}
            </div>
          </li>})}
      </ul>}
    </div>
    <div className="news-foot">
      <span className="news-source" title={'資料來源：'+source}>資料來源：{source} · 每 {list?.interval_minutes??10} 分鐘更新</span>
      {items.length>0&&<span className="news-count">共 {shown.length} 則{shown.length>newsShown?'，捲動看更多':''}</span>}
    </div>
  </section>
}
