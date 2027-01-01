// 當沖: the 隔日當沖參考名單 a day's close gives for the next business day
// (internal/httpapi/daytrade.go). The stocks whose last three sessions
// turned over more than 4% of their shares a day on average, split by the
// long and short rules and ordered by that average, largest first. Any
// column but the next day's notes re-sorts the list; 排名 stays the list's.
// The page exports both lists as one Excel workbook, or one list as CSV or
// JSON, in the order shown (DaytradeExport). The columns
// after 排名 and 股票 show and move as the member arranges them (欄位設定,
// saved to the account like 市場篩選's). On the day a list is for, once the
// market opens, 盤中價 follows each stock's last trade every five seconds
// (user, 2026-12-21), after 股票.
import {useEffect, useState} from 'react'
import { PhoneAbout, PhoneBehind } from './PhoneList'
import {api, dateText, fmt, labels, timeText, today, type Row} from '../api'
import {publicText} from '../display'
import {bandwidthLevel, bandwidthScale, bandwidthText} from '../bandwidth'
import {daytradeColumnLabels, daytradeFixedColumns, daytradeSortable, defaultDaytradeColumns, normalizeDaytradeColumns, type DaytradeColumnKey, type DaytradeColumnSetting} from '../daytrade-columns'
import {visibleMarketColumns} from '../market-columns'
import {ColumnPicker, useColumnLayout, type ColumnStore} from './MarketColumns'
import {useChoice} from './ConfirmDialog'

type Side = 'long' | 'short'
const sides: [Side, string][] = [['long', '做多'], ['short', '做空']]
const percent = (v: unknown, digits = 2) => v == null ? '—' : fmt(Number(v) * 100, digits) + '%'
const signedPercent = (v: unknown, digits = 2) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + fmt(Number(v) * 100, digits) + '%'
const signed = (v: unknown, digits = 2) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + fmt(Number(v), digits)
const tone = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
// 布林位階: the middle band is 0, the bands ±10; past them the close is
// outside the channel.
const bandNote = (v: unknown) => v == null ? '' : Number(v) > 10 ? '在上軌之上' : Number(v) < -10 ? '在下軌之下' : ''
type SortKey = 'rank' | 'symbol' | 'live' | Exclude<DaytradeColumnKey, 'next'>
type Sort = {key: SortKey; dir: 'asc' | 'desc'}
const columnName: Record<SortKey, string> = {rank: '排名', symbol: '股票', live: '盤中價', ...daytradeColumnLabels}
const daytradeStore: ColumnStore<DaytradeColumnKey> = {storageKey: 'twstock:daytrade-column-layout', path: '/preferences/table-columns/daytrade', normalize: normalizeDaytradeColumns}
// The columns a list sorts by: 排名, 股票, 盤中價 while it shows (by the
// day's change) and the shown ones but the notes.
const sortKeys = (shown: DaytradeColumnKey[], live = false): SortKey[] => ['rank', 'symbol', ...(live ? ['live' as const] : []), ...shown.filter(daytradeSortable) as SortKey[]]
// The quotes refresh every five seconds; the collector samples every ten.
const liveEvery = 5000
type LiveQuote = {close?: number | null; change_rate?: number | null; source_time?: string}
type LiveQuotes = {date: string; at: string; items: Record<string, LiveQuote>}
const clock = (v: string) => new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false}).format(new Date(v))
// A row with its live quote: live_price the last trade, live_change the day's
// change in percentage points, live the same for sorting (none before a trade).
const withLive = (rows: Row[], quotes: LiveQuotes | null): Row[] => quotes ? rows.map(r => {
  const q = quotes.items[r.symbol], traded = q?.close != null && q.close > 0
  return {...r, live_price: traded ? q!.close : null, live_change: traded ? q!.change_rate ?? null : null, live: traded ? q!.change_rate ?? null : null}
}) : rows
// The list's own order: 近 3 日平均週轉率, largest first.
const defaultSort: Sort = {key: 'turnover3', dir: 'desc'}
const firstDir = (key: SortKey): Sort['dir'] => key === 'rank' || key === 'symbol' ? 'asc' : 'desc'
// Rows keep their rank in the list; a missing value goes last either way,
// equal values keep the list's order.
function sortDaytrade(rows: Row[], sort: Sort): Row[] {
  const ranked: Row[] = rows.map((r, i) => ({...r, rank: i + 1}))
  return ranked.sort((a, b) => {
    const x = a[sort.key], y = b[sort.key]
    if (x == null || y == null) return x == null && y == null ? a.rank - b.rank : x == null ? 1 : -1
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))
    return (sort.dir === 'asc' ? c : -c) || a.rank - b.rank
  })
}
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

// 布林帶寬 in percent from the list's decimal; 布林帶寬（下軌） in the user's colors.
function Bandwidth({value, colored}: {value: unknown; colored: boolean}) {
  const percent = value == null ? null : Number(value) * 100, level = colored ? bandwidthLevel(percent) : null
  return <><span className={level?.className} title={level?.title}>{bandwidthText(percent)}{percent == null ? '' : '%'}</span>
    {level?.note && <small className="block-note bandwidth-note">{level.note}</small>}</>
}

function SortHead({id, sort, onSort}: {id: SortKey; sort: Sort; onSort: (id: SortKey) => void}) {
  const active = sort.key === id
  return <th className={id === 'symbol' ? 'stock-col' : 'num'} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
    <button type="button" className={'sort-header' + (active ? ' active' : '')} onClick={() => onSort(id)}>
      {columnName[id]}<span aria-hidden="true">{active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span></button></th>
}

// One export for the page (user, 2026-12-21): Excel holds both lists, a sheet
// each; CSV and JSON hold one, asked for in a dialog that starts on the tab
// shown. Both lists keep the page's order.
const exportFormats: [string, string, string][] = [['xlsx', 'Excel', '做多、做空各一個工作表'], ['csv', 'CSV', '選擇做多或做空名單'], ['json', 'JSON', '選擇做多或做空名單']]
function DaytradeExport({date, side, sort, counts}: {date: string; side: Side; sort: Sort; counts: Record<Side, number>}) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('')
  const [choose, dialog] = useChoice<Side>()
  // 盤中價 is not in the file: sorted by it, the file keeps the list's own order.
  const order = sort.key === 'live' ? defaultSort : sort
  const download = async (format: string, label: string) => {
    let which: Side | 'both' = 'both'
    if (format !== 'xlsx') {
      const picked = await choose({title: `匯出 ${label}`, message: order === sort ? '要匯出哪一份名單？順序與畫面目前的排序相同。' : '要匯出哪一份名單？檔案不含盤中價，順序依近 3 日平均週轉率。', initial: side,
        choices: sides.map(([id, name]) => ({value: id, label: name + '名單', note: counts[id] ? `${counts[id]} 檔` : '這一天沒有符合的股票', disabled: !counts[id]}))})
      if (!picked) return
      which = picked
    }
    setBusy(format); setError('')
    try {
      const response = await fetch('/api/v1/daytrade/export?' + new URLSearchParams({date, side: which, sort: order.key, dir: order.dir, format}))
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('session-expired'))
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error || '匯出失敗，請再試一次')
      }
      const file = URL.createObjectURL(await response.blob())
      const link = document.createElement('a'); link.href = file
      link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || (which === 'both' ? `daytrade-${date}.xlsx` : `daytrade-${date}-${which}.${format}`)
      link.click(); window.setTimeout(() => URL.revokeObjectURL(file), 1000)
    } catch (e) { setError(publicText((e as Error).message)) }
    finally { setBusy('') }
  }
  return <div className="market-export daytrade-export" role="group" aria-label="匯出當沖名單">
    {dialog}
    <span>匯出</span>
    {exportFormats.map(([format, label, hint]) =>
      <button key={format} type="button" title={hint} disabled={!!busy} onClick={() => void download(format, label)}>{busy === format ? '匯出中…' : label}</button>)}
    {error && <span className="notice error" role="alert">{error}</span>}
  </div>
}

function Cell({id, r, next}: {id: DaytradeColumnKey; r: Row; next?: string}) {
  const label = daytradeColumnLabels[id]
  switch (id) {
    case 'close': return <td data-label={label} className="num">{fmt(r.close, 2)}<small className={'block-note ' + tone(r.change_rate)}>{signedPercent(r.change_rate)}</small></td>
    case 'volume_lots': return <td data-label={label} className="num">{fmt(r.volume_lots)}</td>
    case 'turnover3': return <td data-label={label} className="num"><b>{percent(r.turnover3)}</b></td>
    case 'turnover': return <td data-label={label} className="num">{percent(r.turnover)}</td>
    case 'ma20_slope': return <td data-label={label} className={'num ' + tone(r.ma20_slope)}>{signedPercent(r.ma20_slope, 3)}</td>
    case 'macd_signal': return <td data-label={label} className={'num ' + tone(r.macd_signal)}>{signed(r.macd_signal)}</td>
    case 'osc': return <td data-label={label} className={'num ' + tone(r.osc)}>{signed(r.osc)}</td>
    case 'boll_position': return <td data-label={label} className={'num ' + tone(r.boll_position)}>{signed(r.boll_position)}{bandNote(r.boll_position) && <small className="block-note">{bandNote(r.boll_position)}</small>}</td>
    case 'bandwidth_lower': return <td data-label={label} className="num daytrade-bandwidth"><Bandwidth value={r.bandwidth_lower} colored/></td>
    case 'bandwidth': return <td data-label={label} className="num"><Bandwidth value={r.bandwidth} colored={false}/></td>
    case 'next': return <td data-label={label}><NextDay row={r} next={next}/></td>
  }
}

function ListTable({side, rows, next, sort, onSort, openStock, shown, live}: {side: Side; rows: Row[]; next?: string; sort: Sort; onSort: (id: SortKey) => void; openStock: (s: string) => void; shown: DaytradeColumnKey[]; live: boolean}) {
  if (!rows.length) return <p className="empty-line">這一天沒有符合{side === 'long' ? '做多' : '做空'}條件的股票</p>
  return <div className="table-scroll"><table className="stock-table disposition-table disposition-cards daytrade-table"><thead><tr>
    <SortHead id="rank" sort={sort} onSort={onSort}/><SortHead id="symbol" sort={sort} onSort={onSort}/>
    {live && <SortHead id="live" sort={sort} onSort={onSort}/>}
    {shown.map(id => daytradeSortable(id) ? <SortHead key={id} id={id as SortKey} sort={sort} onSort={onSort}/> : <th key={id}>{daytradeColumnLabels[id]}</th>)}
  </tr></thead><tbody>{sortDaytrade(rows, sort).map(r => <tr key={r.symbol}>
    <td data-label="排名" className="num daytrade-rank">{r.rank}</td>
    <td className="stock-cell"><button type="button" className="link-button disposition-stock" onClick={() => openStock(r.symbol)} aria-label={`開啟 ${r.symbol} ${r.name}`}>
      <span className="stock-name">{r.name}</span><span className="stock-code">{r.symbol}{r.market && ` · ${labels[r.market] ?? r.market}`}</span></button></td>
    {live && <td data-label="盤中價" className="num daytrade-live">{r.live_price != null ? <>{fmt(r.live_price, 2)}
      <small className={'block-note ' + tone(r.live_change)}>{r.live_change == null ? '—' : (r.live_change > 0 ? '+' : '') + fmt(r.live_change, 2) + '%'}</small></> : <span className="muted">尚無成交</span>}</td>}
    {shown.map(id => <Cell key={id} id={id} r={r} next={next}/>)}
  </tr>)}</tbody></table></div>
}

export default function DaytradePage({openStock}: {openStock: (s: string) => void}) {
  const [date, setDate] = useState('')
  const [side, setSide] = useState<Side>('long')
  const [sort, setSort] = useState<Sort>(defaultSort)
  const layout = useColumnLayout(true, daytradeStore), [columnsOpen, setColumnsOpen] = useState(false)
  const shown = visibleMarketColumns(layout.columns)
  // A hidden column no longer orders the list.
  const changeColumns = (next: DaytradeColumnSetting[]) => {
    layout.save(next)
    if (!sortKeys(visibleMarketColumns(next), true).includes(sort.key)) setSort(defaultSort)
  }
  const onSort = (key: SortKey) => setSort(s => s.key === key ? {key, dir: s.dir === 'asc' ? 'desc' : 'asc'} : {key, dir: firstDir(key)})
  const resorted = sort.key !== defaultSort.key || sort.dir !== defaultSort.dir
  const [data, setData] = useState<Row | null>(null)
  const [error, setError] = useState(''), [loading, setLoading] = useState(true)
  useEffect(() => {
    let live = true
    setLoading(true)
    api('/daytrade' + (date ? '?date=' + date : '')).then(r => { if (live) { setData(r); setError('') } })
      .catch(e => { if (live) setError(e.message) }).finally(() => live && setLoading(false))
    return () => { live = false }
  }, [date])
  // On the day a list is for, its stocks' quotes every five seconds; 盤中價
  // shows once the first of the day has come, that is once the market opens.
  const liveDay = data?.next && data.next === today() ? data.next : ''
  const symbols = [...(data?.long ?? []), ...(data?.short ?? [])].map((r: Row) => r.symbol).join(',')
  const [quotes, setQuotes] = useState<LiveQuotes | null>(null)
  useEffect(() => {
    setQuotes(null)
    if (!liveDay || !symbols) return
    let on = true
    const read = () => {
      if (document.hidden) return
      api('/realtime/quotes?symbols=' + symbols).then(r => {
        if (!on) return
        const items: Record<string, LiveQuote> = {}
        let at = ''
        for (const quote of r.items ?? []) { items[quote.symbol] = quote; if (quote.source_time > at) at = quote.source_time }
        setQuotes({date: r.date, at, items})
      }).catch(() => { /* the next read tries again */ })
    }
    read()
    const timer = setInterval(read, liveEvery)
    return () => { on = false; clearInterval(timer) }
  }, [liveDay, symbols])
  const live = quotes && quotes.date === liveDay && quotes.at ? quotes : null
  // Without 盤中價 the list no longer sorts by it.
  useEffect(() => { if (!live && sort.key === 'live') setSort(defaultSort) }, [live, sort.key])
  const lists: Record<Side, Row[]> = {long: withLive(data?.long ?? [], live), short: withLive(data?.short ?? [], live)}
  const unknown: Row[] = data?.unknown ?? []
  return <div className="daytrade-page">
    <section className="panel disposition-toolbar">
      <label>資料日 <input type="date" aria-label="當沖名單資料日" value={date || data?.date || ''} max={data?.latest || undefined} onChange={e => setDate(e.target.value)}/></label>
      {date && date !== data?.latest && <button type="button" onClick={() => setDate('')}>回到最新</button>}
      {data?.date && <div className="disposition-facts"><span>{dateText(data.date)} 收盤後產出</span>
        <span>供 {data.next ? dateText(data.next) : '下一個交易日'} 當沖參考</span>
        {data.prices_at && <span>收盤資料 {timeText(data.prices_at)} 匯入</span>}
        <span>週轉率合格 {data.eligible} 檔</span>
        {live && <span className="daytrade-live-note" role="status">盤中價每 5 秒更新・報價時間 {clock(live.at)}{clock(live.at) >= '13:30' ? '（已收盤）' : ''}</span>}</div>}
      {data?.date && lists.long.length + lists.short.length > 0 &&
        <PhoneBehind title="匯出"><DaytradeExport date={data.date} side={side} sort={sort} counts={{long: lists.long.length, short: lists.short.length}}/></PhoneBehind>}
    </section>
    {error && <p className="notice error">{error}</p>}
    <div className="research-tabs disposition-tabs" role="tablist" aria-label="當沖方向">
      {sides.map(([id, label]) => <button key={id} role="tab" aria-selected={side === id} className={side === id ? 'active' : ''} onClick={() => setSide(id)}>
        {label}<span className="tab-count">{lists[id].length}</span></button>)}
    </div>
    {loading && !data ? <div className="loading-row" role="status"><span className="spinner"/>載入當沖名單</div> :
      <section className="panel" role="tabpanel" aria-label={side === 'long' ? '做多名單' : '做空名單'}>
        <div className="panel-header"><div><h2>隔天當沖參考名單・{side === 'long' ? '做多' : '做空'}</h2>
          <p>{rules[side]}；近 3 日平均週轉率 &gt; 4%，依近 3 日平均週轉率由大到小排列</p>
          {resorted && <p className="daytrade-sorted">目前依「{columnName[sort.key]}」{sort.dir === 'desc' ? '由大到小' : '由小到大'}排列，排名仍是名單原本的名次
            <button type="button" className="link-button" onClick={() => setSort(defaultSort)}>恢復名單順序</button></p>}</div></div>
        <div className="market-column-bar daytrade-column-bar"><button type="button" className="market-column-button" aria-haspopup="dialog" onClick={() => setColumnsOpen(true)}>欄位設定</button>
          <span className="small-note">顯示 {shown.length + daytradeFixedColumns.length}／{layout.columns.length + daytradeFixedColumns.length} 欄</span>
          {layout.error && <span className="small-note market-column-error" role="alert">{layout.error}</span>}</div>
        {lists[side].length > 0 && <div className="daytrade-sort-select">
          <select aria-label="當沖名單排序" value={sort.key} onChange={e => { const key = e.target.value as SortKey; setSort({key, dir: firstDir(key)}) }}>
            {sortKeys(shown, !!live).map(id => <option key={id} value={id}>{columnName[id]}</option>)}</select>
          <button type="button" aria-label="切換排序方向" onClick={() => setSort(s => ({...s, dir: s.dir === 'asc' ? 'desc' : 'asc'}))}>{sort.dir === 'desc' ? '由大到小 ▼' : '由小到大 ▲'}</button>
        </div>}
        <ListTable side={side} rows={lists[side]} next={data?.next} sort={sort} onSort={onSort} openStock={openStock} shown={shown} live={!!live}/>
      </section>}
    {columnsOpen && <ColumnPicker columns={layout.columns} onChange={changeColumns} onClose={() => setColumnsOpen(false)} labels={daytradeColumnLabels}
      defaults={defaultDaytradeColumns} fixed={daytradeFixedColumns}
      description="勾選要顯示的欄位；拖曳左側握把或按上移、下移調整順序。設定存在你的帳號，做多、做空兩張表共用；匯出仍包含全部欄位。"/>}
    {data && <PhoneAbout title="名單怎麼產生"><section className="panel disposition-notes">
      <h3>名單怎麼產生</h3>
      <ul>
        <li>每天收盤資料匯入後（約 17:45）產出，這一天的名單供下一個交易日參考；選過去的資料日可以回看當時的名單。</li>
        <li>資格：近 3 個交易日的平均週轉率大於 4%。週轉率是當天成交股數 ÷ 當天有效股數（與快速選股相同的股本），3 天加總後除以 3。只列上市、上櫃普通股。</li>
        <li>做多：{rules.long}。做空：{rules.short}。月線斜率是今天月線 ÷ 昨天月線 − 1；MACD 為 12／26／9，與快速選股、K 線圖的數值相同。</li>
        <li>布林位階：布林 20 期、2 倍標準差，月線（中軌）為 0、上軌為 10、下軌為 -10，依收盤價換算；超過 ±10 表示收盤在通道外。與快速選股的「布林位階」相同，只供參考，不是名單條件。</li>
        <li>布林帶寬（下軌）：（上軌 − 下軌）÷ 下軌 × 100，色階為{bandwidthScale}。布林帶寬（國際）是（上軌 − 下軌）÷ 中軌 × 100，預設不顯示，可在「欄位設定」打開。兩者與快速選股的同名欄位相同，只供參考，不是名單條件。</li>
        <li>下一個交易日：標出處置中（分盤撮合、需預收款券）與暫停先賣後買的股票，不會從名單移除。</li>
        {unknown.length > 0 && <li>另有 {unknown.length} 檔週轉率合格但無法判斷：{unknown.map(u => `${u.symbol} ${u.name}（${u.reason}）`).join('、')}。</li>}
        <li>名單依收盤資料自動篩選，只供研究參考，不是投資建議。</li>
      </ul>
    </section></PhoneAbout>}
  </div>
}
