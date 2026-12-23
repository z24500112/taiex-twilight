import {tone} from '../theme-colors'
import {publicText} from '../display'
import { useState } from 'react'
import { fmt, labels, timeText, type Row } from '../api'
import { formatLots, formatSigned } from '../chart'
import { useResource,useTaipeiDate } from './DataHooks'
import { currentQuotes } from '../realtime'
import { AdminOnly } from './AdminOnly'

export function LiveStatus() {
  return <AdminOnly><AdminLiveStatus/></AdminOnly>
}
function AdminLiveStatus() {
  const { data, error } = useResource('/realtime/status', 10000)
  const date=useTaipeiDate()
  return <div className="live-status"><span className={'live-dot ' + (data?.state === 'collecting' ? '' : 'inactive')}/><strong>{publicText(data?.message || '連接即時收集服務…')}</strong><span>台北日期 {date} · 當日報價 {fmt(data?.date===date?data?.quotes?.[0]?.count||0:0)} 檔</span><span>來源最後回應 {timeText(data?.last_success_at || data?.quotes?.[0]?.last_success_at)}</span>{data?.budget?.[0] && <span>請求額度 {fmt(data.budget[0].used)} / {fmt(data.limit)} 次／時</span>}{error && <span className="error">{error}</span>}</div>
}
export function RealtimePage({ openStock }: { openStock: (symbol: string) => void }) {
  const { data, error } = useResource('/realtime/quotes', 10000)
  const [watch, setWatch] = useState(false), [search, setSearch] = useState(''), [sort, setSort] = useState('total_amount'), [direction, setDirection] = useState(-1), [page, setPage] = useState(1)
  const date=useTaipeiDate()
  const all: Row[] = currentQuotes<Row>(data?.items || [],date)
  const indices = all.filter(r => r.kind === 'index')
  const rows = all.filter(r => r.kind !== 'index' && (!watch || r.watched) && (r.symbol + r.name).includes(search)).sort((a, b) => ((a[sort] ?? -Infinity) - (b[sort] ?? -Infinity)) * direction)
  const pages = Math.max(1, Math.ceil(rows.length / 50)), current = Math.min(page, pages)
  return <><LiveStatus/><div className="realtime-index-grid">{['001', '101'].map(symbol => { const q = indices.find(r => r.symbol === symbol); return <section className="panel" key={symbol}><button className="text-button" onClick={()=>openStock(symbol==='001'?'IDX:TAIEX':'IDX:TPEX')}>查看圖表 →</button><span>{symbol === '001' ? '加權指數' : '櫃買指數'}</span><strong>{fmt(q?.close, 2)}</strong><small style={{ color: q?.change > 0 ? tone('#ef6f7a') : q?.change < 0 ? tone('#55cda5') : undefined }}>{formatSigned(q?.change)}　{q?.change_rate == null ? '—' : formatSigned(q.change_rate) + '%'}</small><small>{q?timeText(q.source_time):'等待今日指數資料'}</small></section> })}</div><section className="panel"><div className="panel-header"><div><h2>盤中行情</h2><p>{date} · 僅顯示當日成交資料 · 每 10 秒更新</p></div></div><div className="panel-body"><div className="intraday-tools"><input aria-label="搜尋即時行情" placeholder="代號或名稱" value={search} onChange={e => { setSearch(e.target.value); setPage(1) }}/><label className="checkbox"><input type="checkbox" checked={watch} onChange={e => { setWatch(e.target.checked); setPage(1) }}/>只看自選股</label><select aria-label="即時行情排序" value={sort} onChange={e => { setSort(e.target.value); setPage(1) }}><option value="total_amount">成交金額</option><option value="change_rate">漲跌幅</option><option value="total_volume">成交量</option></select><button onClick={() => setDirection(-direction)}>{direction === -1 ? '由大到小 ↓' : '由小到大 ↑'}</button></div>{error && <p className="notice error">{error}</p>}{data?.excluded_count>0&&<p className="small-note">{fmt(data.excluded_count)} 檔尚無今日成交資料，已從即時名單排除。</p>}<div className="table-scroll"><table><thead><tr><th>股票</th><th>市場</th><th>最新</th><th>漲跌幅</th><th>成交張數</th><th>成交金額</th><th>最後成交</th></tr></thead><tbody>{rows.slice((current - 1) * 50, current * 50).map(q => <tr key={q.symbol}><td><button className="text-button" onClick={() => openStock(q.symbol)}>{q.symbol} {q.name}</button></td><td>{labels[q.market]}</td><td>{fmt(q.close, 2)}</td><td className={q.change_rate > 0 ? 'up' : q.change_rate < 0 ? 'down' : ''}>{formatSigned(q.change_rate)}%</td><td>{formatLots(q.total_volume)}</td><td>{fmt(q.total_amount)}</td><td>{q.trading_date} {timeText(q.source_time)}</td></tr>)}</tbody></table></div>{!rows.length && <div className="empty compact"><h3>{all.length?'沒有符合篩選條件的當日行情':'等待今日行情'}</h3><p>僅顯示 {date} 的成交資料；開盤前、休市或來源尚未更新時，不以過往行情代替。</p></div>}<div className="intraday-tools"><span>{fmt(rows.length)} 檔 · {current} / {pages} 頁</span><button disabled={current === 1} onClick={() => setPage(current - 1)}>上一頁</button><button disabled={current === pages} onClick={() => setPage(current + 1)}>下一頁</button></div></div></section></>
}
