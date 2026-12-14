// A stock's disposition record beside the 處置股 page: every disposition the
// exchanges announced for it, its attention announcements in the last 30
// business days, and whether a disposition announced the next business day
// would be a repeat (all prepaid). The server reads it
// (GET /api/v1/disposition/history).
import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {api, dateText, labels, type Row} from '../api'
import {clauseName, creditStatus, measureText, periodText, type Credit} from '../disposition'

// Whether the stock can be bought on margin or sold short the next business
// day: the exchange's stops in red, its limits in gold, and the stops ahead.
export function CreditBadges({credit, next}: {credit?: Credit | null; next?: string | null}) {
  const s = creditStatus(credit, next)
  return <>{s.items.length ? <span className="credit-badges">{s.items.map(i => <span key={i.text} className={'badge ' + (i.tone === 'stop' ? 'failed' : 'waiting')}>{i.text}</span>)}</span>
    : <span className="muted">{s.plain}</span>}
    {s.ahead.map(a => <small key={a} className="block-note">{a}</small>)}</>
}

export function DispositionHistory({query, date, onClose, onPick, openStock}: {
  query: string; date?: string; onClose: () => void; onPick: (symbol: string) => void; openStock: (s: string) => void
}) {
  const [data, setData] = useState<Row | null>(null), [error, setError] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    setData(null); setError('')
    const q = new URLSearchParams({q: query})
    if (date) q.set('date', date)
    api('/disposition/history?' + q).then(r => live && setData(r)).catch(e => live && setError((e as Error).message))
    return () => { live = false }
  }, [query, date])
  // A dialog: the page behind is inert, Escape closes it, focus stays inside
  // and returns where it was.
  useLayoutEffect(() => {
    const trigger = document.activeElement as HTMLElement | null, root = document.getElementById('root'), inert = root?.inert, overflow = document.body.style.overflow
    if (root) root.inert = true
    document.body.style.overflow = 'hidden'
    panel.current?.focus()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose() }
      if (e.key !== 'Tab') return
      const focusables = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled)') ?? [])
      const first = focusables[0], last = focusables.at(-1)
      if (!first) { e.preventDefault(); return }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', key, true)
    return () => { window.removeEventListener('keydown', key, true); if (root) root.inert = !!inert; document.body.style.overflow = overflow; trigger?.focus() }
  }, [onClose])

  const stock: Row | undefined = data?.stock, summary: Row = data?.summary ?? {}
  const dispositions: Row[] = data?.dispositions ?? [], attention: Row[] = data?.attention ?? []
  const last = dispositions[0]
  const title = stock ? `${stock.name} ${stock.symbol}` : '個股處置紀錄'
  return createPortal(<div className="disposition-overlay" onPointerDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="disposition-drawer" role="dialog" aria-modal="true" aria-labelledby="disposition-history-title" tabIndex={-1} ref={panel}>
      <header className="disposition-drawer-head">
        <div><span className="eyebrow">個股處置紀錄{data?.date ? ` · 截至 ${dateText(data.date)}` : ''}</span>
          <h2 id="disposition-history-title">{title}</h2>
          {stock && <span className="muted">{labels[stock.market] ?? stock.market}</span>}</div>
        <div className="disposition-drawer-actions">
          {stock && <button type="button" onClick={() => { onClose(); openStock(stock.symbol) }}>開啟個股</button>}
          <button type="button" aria-label="關閉個股處置紀錄" onClick={onClose}>關閉</button>
        </div>
      </header>
      <div className="disposition-drawer-body">
        {error && <p className="notice error">{error}</p>}
        {!data && !error && <div className="loading-row" role="status"><span className="spinner"/>載入處置紀錄</div>}
        {data?.choices && <section aria-label="符合的股票">
          <p>有好幾檔股票符合「{query}」，請選一檔：</p>
          <div className="disposition-choices">{data.choices.map((c: Row) => <button key={c.symbol} type="button" onClick={() => onPick(c.symbol)}>
            <b>{c.name}</b><span>{c.symbol} · {labels[c.market] ?? c.market}</span></button>)}</div>
        </section>}
        {stock && <>
          <div className="disposition-summary">
            <div><span>上次處置</span><b>{last ? periodText(last.start, last.end) : '沒有紀錄'}</b>
              <small>{last ? (summary.active ? '處置中' : `${dateText(last.announced_on)} 公告，${last.repeat ? '再次處置' : '第一次處置'}`) : `${dateText(data?.records_from)} 起沒有被處置過`}</small></div>
            <div><span>近一年處置</span><b>{summary.year ?? 0} 次</b><small>資料內共 {summary.total ?? 0} 次</small></div>
            <div className={summary.repeat_next ? 'warn' : ''}><span>若下一個交易日處置</span><b>{summary.repeat_next ? '再次處置' : '第一次處置'}</b>
              <small>{summary.repeat_next ? `全部預收款券${summary.repeat_until ? `；${dateText(summary.repeat_until)} 前公告都算` : ''}` : last ? '上次公告已超過 29 個營業日' : '近期沒有處置紀錄'}</small></div>
            <div><span>近 30 個營業日注意</span><b>{summary.attention ?? 0} 次</b><small>其中計入處置的 {summary.counted ?? 0} 次</small></div>
            <div className="disposition-summary-wide"><span>下一個交易日融資融券{data?.credit?.date ? `（${dateText(data.credit.date)} 交易所公布）` : ''}</span>
              <div className="disposition-credit"><CreditBadges credit={data?.credit} next={summary.next}/></div></div>
          </div>

          <section className="disposition-drawer-section" aria-label="處置紀錄">
            <h3>處置紀錄</h3>
            {dispositions.length === 0 ? <p className="empty-line">{dateText(data?.records_from)} 以來沒有被處置過</p> :
              <ol className="disposition-timeline">{dispositions.map(d => <li key={d.announced_on + d.start}>
                <div className="disposition-timeline-head">
                  <b>{periodText(d.start, d.end)}</b>
                  <span className={'badge ' + (d.repeat ? 'failed' : 'waiting')}>{d.repeat ? '再次處置' : '第一次處置'}</span>
                  {d.day_trade && <span className="badge running">含當沖標準</span>}
                </div>
                <p>{d.condition}</p>
                <small>{dateText(d.announced_on)} 公告 · {d.days} 個交易日 · {measureText(d.match_minutes, d.prepay)}{d.gap != null && ` · 距前一次公告 ${d.gap} 個營業日`}</small>
              </li>)}</ol>}
          </section>

          <section className="disposition-drawer-section" aria-label="近 30 個營業日的注意">
            <h3>近 30 個營業日的注意<small>{dateText(summary.since)} 起</small></h3>
            {attention.length === 0 ? <p className="empty-line">這段期間沒有被公布注意</p> :
              <ul className="disposition-attention">{attention.map((a, i) => <li key={a.date + i}>
                <span className="disposition-attention-date">{dateText(a.date)}</span>
                <span>{(a.clauses ?? []).map(clauseName).join('、')}{a.counted ? <span className="badge waiting">計入</span> : <span className="badge">不計入</span>}
                  <small>{a.description}</small></span>
              </li>)}</ul>}
          </section>
          <p className="small-note">處置與注意資料自 {dateText(data?.records_from)} 起。前一次處置公告後 29 個營業日內再被處置，屬再次處置（全部預收款券）；2021 年以來 734 次再次處置都符合這個算法。</p>
        </>}
      </div>
    </div>
  </div>, document.body)
}
