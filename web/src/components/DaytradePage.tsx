// 當沖: the 隔日當沖參考名單 a day's close gives for the next business day
// (internal/httpapi/daytrade.go). The stocks whose last three sessions
// turned over more than 4% of their shares a day on average, split by the
// long and short rules and ordered by that average, largest first.
import {useEffect, useState} from 'react'
import {api, dateText, fmt, labels, timeText, type Row} from '../api'

type Side = 'long' | 'short'
const sides: [Side, string][] = [['long', '做多'], ['short', '做空']]
const percent = (v: unknown, digits = 2) => v == null ? '—' : fmt(Number(v) * 100, digits) + '%'
const signedPercent = (v: unknown, digits = 2) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + fmt(Number(v) * 100, digits) + '%'
const signed = (v: unknown, digits = 2) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + fmt(Number(v), digits)
const tone = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
const rules: Record<Side, string> = {
  long: '月線斜率 ≥ 1%、MACD 訊號線 > 0、OSC > 0',
  short: '月線斜率 ≤ 0.03%、MACD 訊號線 < 0、OSC < 0',
}

function NextDay({row, next}: {row: Row; next?: string}) {
  const notes = []
  if (row.disposition) notes.push(<span key="d" className="badge failed" title={`處置期間 ${dateText(row.disposition.start)}～${dateText(row.disposition.end)}`}>
    處置中{row.disposition.match_minutes ? `・每 ${row.disposition.match_minutes} 分鐘撮合` : ''}</span>)
  if (row.suspension) notes.push(<span key="s" className="badge waiting" title={`${row.suspension.reason}，至 ${dateText(row.suspension.end)}`}>
    暫停先賣後買</span>)
  if (!notes.length) return <span className="muted">{next ? '可正常當沖' : '—'}</span>
  return <span className="daytrade-notes">{notes}</span>
}

function ListTable({side, rows, next, openStock}: {side: Side; rows: Row[]; next?: string; openStock: (s: string) => void}) {
  if (!rows.length) return <p className="empty-line">這一天沒有符合{side === 'long' ? '做多' : '做空'}條件的股票</p>
  return <div className="table-scroll"><table className="stock-table disposition-table disposition-cards daytrade-table"><thead><tr>
    <th className="num">排名</th><th className="stock-col">股票</th><th className="num">收盤價</th><th className="num">成交張數</th>
    <th className="num">近 3 日平均週轉率</th><th className="num">當日週轉率</th><th className="num">月線斜率</th>
    <th className="num">MACD 訊號線</th><th className="num">OSC</th><th>下一個交易日</th>
  </tr></thead><tbody>{rows.map((r, i) => <tr key={r.symbol}>
    <td data-label="排名" className="num daytrade-rank">{i + 1}</td>
    <td className="stock-cell"><button type="button" className="link-button disposition-stock" onClick={() => openStock(r.symbol)} aria-label={`開啟 ${r.symbol} ${r.name}`}>
      <span className="stock-name">{r.name}</span><span className="stock-code">{r.symbol}{r.market && ` · ${labels[r.market] ?? r.market}`}</span></button></td>
    <td data-label="收盤價" className="num">{fmt(r.close, 2)}<small className={'block-note ' + tone(r.change_rate)}>{signedPercent(r.change_rate)}</small></td>
    <td data-label="成交張數" className="num">{fmt(r.volume_lots)}</td>
    <td data-label="近 3 日平均週轉率" className="num"><b>{percent(r.turnover3)}</b></td>
    <td data-label="當日週轉率" className="num">{percent(r.turnover)}</td>
    <td data-label="月線斜率" className={'num ' + tone(r.ma20_slope)}>{signedPercent(r.ma20_slope, 3)}</td>
    <td data-label="MACD 訊號線" className={'num ' + tone(r.macd_signal)}>{signed(r.macd_signal)}</td>
    <td data-label="OSC" className={'num ' + tone(r.osc)}>{signed(r.osc)}</td>
    <td data-label="下一個交易日"><NextDay row={r} next={next}/></td>
  </tr>)}</tbody></table></div>
}

export default function DaytradePage({openStock}: {openStock: (s: string) => void}) {
  const [date, setDate] = useState('')
  const [side, setSide] = useState<Side>('long')
  const [data, setData] = useState<Row | null>(null)
  const [error, setError] = useState(''), [loading, setLoading] = useState(true)
  useEffect(() => {
    let live = true
    setLoading(true)
    api('/daytrade' + (date ? '?date=' + date : '')).then(r => { if (live) { setData(r); setError('') } })
      .catch(e => { if (live) setError(e.message) }).finally(() => live && setLoading(false))
    return () => { live = false }
  }, [date])
  const lists: Record<Side, Row[]> = {long: data?.long ?? [], short: data?.short ?? []}
  const unknown: Row[] = data?.unknown ?? []
  return <div className="daytrade-page">
    <section className="panel disposition-toolbar">
      <label>資料日 <input type="date" aria-label="當沖名單資料日" value={date || data?.date || ''} max={data?.latest || undefined} onChange={e => setDate(e.target.value)}/></label>
      {date && date !== data?.latest && <button type="button" onClick={() => setDate('')}>回到最新</button>}
      {data?.date && <div className="disposition-facts"><span>{dateText(data.date)} 收盤後產出</span>
        <span>供 {data.next ? dateText(data.next) : '下一個交易日'} 當沖參考</span>
        {data.prices_at && <span>收盤資料 {timeText(data.prices_at)} 匯入</span>}
        <span>週轉率合格 {data.eligible} 檔</span></div>}
    </section>
    {error && <p className="notice error">{error}</p>}
    <div className="research-tabs disposition-tabs" role="tablist" aria-label="當沖方向">
      {sides.map(([id, label]) => <button key={id} role="tab" aria-selected={side === id} className={side === id ? 'active' : ''} onClick={() => setSide(id)}>
        {label}<span className="tab-count">{lists[id].length}</span></button>)}
    </div>
    {loading && !data ? <div className="loading-row" role="status"><span className="spinner"/>載入當沖名單</div> :
      <section className="panel" role="tabpanel" aria-label={side === 'long' ? '做多名單' : '做空名單'}>
        <div className="panel-header"><div><h2>隔天當沖參考名單・{side === 'long' ? '做多' : '做空'}</h2>
          <p>{rules[side]}；近 3 日平均週轉率 &gt; 4%，依近 3 日平均週轉率由大到小排列</p></div></div>
        <ListTable side={side} rows={lists[side]} next={data?.next} openStock={openStock}/>
      </section>}
    {data && <section className="panel disposition-notes">
      <h3>名單怎麼產生</h3>
      <ul>
        <li>每天收盤資料匯入後（約 17:45）產出，這一天的名單供下一個交易日參考；選過去的資料日可以回看當時的名單。</li>
        <li>資格：近 3 個交易日的平均週轉率大於 4%。週轉率是當天成交股數 ÷ 當天有效股數（與快速選股相同的股本），3 天加總後除以 3。只列上市、上櫃普通股。</li>
        <li>做多：{rules.long}。做空：{rules.short}。月線斜率是今天月線 ÷ 昨天月線 − 1；MACD 為 12／26／9，與快速選股、K 線圖的數值相同。</li>
        <li>下一個交易日：標出處置中（分盤撮合、需預收款券）與暫停先賣後買的股票，不會從名單移除。</li>
        {unknown.length > 0 && <li>另有 {unknown.length} 檔週轉率合格但無法判斷：{unknown.map(u => `${u.symbol} ${u.name}（${u.reason}）`).join('、')}。</li>}
        <li>名單依收盤資料自動篩選，只供研究參考，不是投資建議。</li>
      </ul>
    </section>}
  </div>
}
