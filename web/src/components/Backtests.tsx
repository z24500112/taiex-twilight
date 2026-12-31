import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { api, post, fmt, pct, labels, type Row } from '../api'
import { publicText } from '../display'
import { tone } from '../theme-colors'
import { useResource } from './DataHooks'
import { Term } from './Glossary'
import { EChart } from './EChart'
import { useManageData } from './Membership'
import { ExplanationTree, PreflightView } from './Strategies'
import { FillProgress, jobStateText, waitingOnFills } from './JobFill'
import { describe, groupRoot } from '../conditions'
import { BacktestComments, BacktestShare, BacktestVersion, CommentCount, SharedBacktestList, commentsReadEvent } from './BacktestSharing'
import { sharedTime } from './SharedItems'
import { BatchReport, batchBest, batchState } from './BacktestReport'
import { ReportBar, useReportPage } from './ReportBar'
import { useModules } from '../modules'
import { ReminderForm } from './PositionReminders'
import { useConfirm } from './ConfirmDialog'
import { ConditionAnalysis, OverallMetrics, overall, perDayText, type Focus } from './ConditionAnalysis'
import { TripColumnBar, TripValue, useTradeValues, useTripColumns } from './TripColumns'
import { visibleMarketColumns } from '../market-columns'
import { compareValues, isTradeValue, tradeValue, tripHeading, type TradeValues, type TripColumnKey, type TripOwnKey } from '../backtest-columns'
import './Backtests.css'

const types: Row = { intraday: '當沖', short: '短線', swing: '波段' }

/** The diagnostics' codes: a short name and what it means for the backtest. */
const diagnosticText: Record<string, [string, string]> = {
  position_limit: ['持股檔數上限', '訊號成立，但持股已滿，沒有下單'],
  cash_or_volume: ['資金或量能不足', '可用資金或前一期成交量不足一張'],
  cash: ['資金不足', '可用資金不足以買進'],
  price_limit: ['漲跌停', '保守模型：漲停不買進、跌停不賣出'],
  liquidity: ['流動性不足', '前一期成交量不足以平倉，不假設全部成交'],
  slippage_limit: ['滑價超過限制', '加上滑價後超過當日漲跌停價'],
  not_tradable: ['無法交易', '停牌、無成交或行情不完整'],
  suspension_entry: ['停牌／無成交後不進場', '停牌、無成交或剛從興櫃上市櫃，計算範圍還不夠，當天不進場'],
  suspension_exit: ['停牌／無成交後暫不判斷出場', '出場條件算不出來，只依停損、停利與持有天數出場'],
  untraded_day: ['一般交易時段無成交', '當天沒有成交或只有零股成交、沒有收盤價，當天不交易'],
  listing_entry: ['新上市暖機中不進場', '期間內才上市，上市後的 K 棒還不夠條件所需長度，當天不進場'],
  listing_exit: ['新上市暖機中暫不判斷出場', '出場條件算不出來，只依停損、停利與持有天數出場'],
  估值未公布: ['官方未公布估值', '官方當天沒有公布本益比、股價淨值比與殖利率，用到的條件不成立，當天不進場'],
  '估值未公布（出場）': ['官方未公布估值，不判斷出場', '用到估值的出場條件不成立，只依停損、停利與持有天數出場'],
  主力資料缺漏: ['來源沒有主力資料', '計算期間內有來源沒有主力資料的日子，條件不成立，當天不進場'],
  '主力資料缺漏（出場）': ['來源沒有主力資料，不判斷出場', '用到主力的出場條件不成立，只依停損、停利與持有天數出場'],
  八大行庫資料缺漏: ['來源沒有八大行庫資料', '計算期間內有來源沒有八大行庫資料的日子，條件不成立，當天不進場'],
  '八大行庫資料缺漏（出場）': ['來源沒有八大行庫資料，不判斷出場', '用到八大行庫的出場條件不成立，只依停損、停利與持有天數出場'],
  營收成長率無法計算: ['算不出月營收成長率', '比較月份的營收是 0、負數或官方沒有公布，條件不成立，當天不進場'],
  '營收成長率無法計算（出場）': ['算不出月營收成長率，不判斷出場', '用到月營收成長率的出場條件不成立，只依停損、停利與持有天數出場'],
  market_ineligible: ['市場不在股票池', '該日期的市場不在回測股票池內'],
  missing_limits: ['缺漲跌停價', '缺少當日有效漲跌停價'],
  not_daytrade_eligible: ['不可當沖', '沒有當日可當沖資格證據'],
  unknown_condition: ['進場條件缺漏', '條件含缺漏或暖機不足，回測因此停止'],
  unknown_exit: ['出場條件缺漏', '條件含缺漏或暖機不足，回測因此停止'],
  unknown_rank: ['排序值缺漏', '排序值缺漏，回測因此停止'],
  daily_gap: ['行情缺漏', '交易日缺行情且沒有停牌證據，回測因此停止'],
  delisted_held: ['持股終止上市', '終止上市後無法賣出，持股以最後收盤價計算到回測結束'],
  minute_gap: ['分鐘資料缺段', '分鐘資料含未確認缺段，回測因此停止'],
  corporate_action: ['公司行動無法調整', '配股、分割或減資缺資料或比例驗證不過，回測因此停止'],
  corporate_action_applied: ['公司行動已調整', '配股、分割、面額變更或減資，已依比例調整持股與現金'],
  fractional_action: ['分割產生零股', '分割產生不足一股，回測因此停止'],
  unclosed_intraday: ['當沖未平倉', '當沖未能在收盤前平倉'],
}

/** A signed share as text, its sign shown: +6.65% / -23.26%. */
const signed = (v: unknown) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + pct(v)
const money = (v: unknown) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + fmt(v, 0)
const tint = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
const day = (key: unknown) => String(key || '').slice(0, 10)

function Metric({ label, note, value, sub, kind = '' }: { label: string; note: string; value: string; sub?: ReactNode; kind?: string }) {
  return <div className="backtest-metric"><Term term={label} description={note} /><strong className={kind}>{value}</strong>{sub && <small>{sub}</small>}</div>
}

/**
 * 回測結果: the member's backtests with any four compared side by side, and, in
 * the list's place, the one opened in full — its performance against the market, the equity and
 * its drawdown, the months, each round trip, the positions left open and
 * why orders were not filled. A comparison of combinations is one row and
 * one report, its backtests within it (BacktestReport.tsx).
 */
export function Backtests({ initialID, initialBatch, openStock, onStrategy }: { initialID?: number; initialBatch?: number; openStock: (symbol: string, date: string) => void; onStrategy: (id: number, combos?: boolean) => void }) {
  // The backtest shown, and the comparison's report it is within.
  const [page, setPage] = useState(1), [{ run: selected, batch }, setShown] = useState({ run: initialID || 0, batch: initialBatch || 0 }), [compare, setCompare] = useState<number[]>([]), [comparisonRows, setComparisonRows] = useState<Row[]>([])
  const open = batch > 0 || selected > 0, leave = useReportPage(batch ? 'b' + batch : selected ? String(selected) : '', () => setShown({ run: 0, batch: 0 }))
  const list = useResource(`/backtests?page=${page}`, open ? 0 : 8000), byCondition = !!useModules().modules?.conditions
  // 我的回測 or 他人分享: what other members share, with their comments.
  const [tab, setTab] = useState<'mine' | 'shared'>('mine')
  const shared = useResource<{ items: Row[] }>('/shared/backtests', 60000)
  const sharedUnread = (shared.data?.items || []).reduce((sum, r) => sum + Number(r.unread || 0), 0)
  const mineUnread = (list.data?.items || []).reduce((sum: number, r: Row) => sum + Number(r.unread || 0), 0)
  // Reading a thread refreshes the counts beside each backtest.
  const reloadList = list.reload, reloadShared = shared.reload
  useEffect(() => {
    const refresh = () => { void reloadList(); void reloadShared() }
    window.addEventListener(commentsReadEvent, refresh)
    return () => window.removeEventListener(commentsReadEvent, refresh)
  }, [reloadList, reloadShared])
  const setSelected = (run: number) => setShown({ run, batch: 0 }), openBatch = (id: number) => setShown({ run: 0, batch: id })
  useEffect(() => { if (initialID || initialBatch) setShown({ run: initialID || 0, batch: initialBatch || 0 }) }, [initialID, initialBatch])
  const toggleCompare = (id: number) => setCompare(compare.includes(id) ? compare.filter(v => v !== id) : compare.length < 4 ? [...compare, id] : compare)
  useEffect(() => {
    let active = true
    Promise.all(compare.map(async id => {
      const [run, analysis] = await Promise.all([api<Row>(`/backtests/${id}`), api<Row>(`/backtests/${id}/analysis`).catch(() => null)])
      return { ...run, analysis }
    })).then(v => { if (active) setComparisonRows(v) }).catch(() => {})
    return () => { active = false }
  }, [compare.join(',')])
  const onShared = () => { void list.reload(); void shared.reload() }
  // 刪除: the rows picked, a comparison's row as all of its backtests. They go
  // one at a time, so a long list shows how far it is.
  const [tidy, setTidy] = useState(false), [picked, setPicked] = useState<string[]>([]), [removing, setRemoving] = useState<{ done: number; all: number } | null>(null), [removeNote, setRemoveNote] = useState('')
  const [ask, confirmDialog] = useConfirm()
  const rows: Row[] = list.data?.items || [], keyOf = (r: Row) => r.batch ? 'b' + r.batch : String(r.id)
  const removable = (r: Row) => r.batch ? !!r.completed || !!r.cancelled : !['queued', 'running', 'waiting'].includes(r.state)
  const unfinished = (r: Row) => !r.batch && removable(r) && r.state !== 'completed'
  const pick = (test: (r: Row) => boolean) => setPicked([...new Set([...picked, ...rows.filter(r => removable(r) && test(r)).map(keyOf)])])
  const endTidy = () => { setTidy(false); setPicked([]) }
  const pickBox = (r: Row, label: string) => <input aria-label={label} type="checkbox" checked={picked.includes(keyOf(r))} disabled={!!removing || !removable(r)}
    title={removable(r) ? undefined : '還在計算，等它結束後才能刪除'} onChange={e => setPicked(e.target.checked ? [...picked, keyOf(r)] : picked.filter(k => k !== keyOf(r)))} />
  async function remove() {
    const batches = picked.filter(k => k.startsWith('b')).length, shares = rows.filter(r => picked.includes(keyOf(r)) && r.shared_at).length
    if (!await ask({ title: `刪除 ${fmt(picked.length)} 筆回測？`, danger: true, confirm: '刪除', message: <>交易明細、每日淨值與留言會一起刪除，<b>無法復原</b>。策略與選股範本不受影響。
      {batches > 0 && <><br />其中 {fmt(batches)} 份是組合比較報告，裡面的每個回測都會刪除。</>}{shares > 0 && <><br />其中有已分享的回測，其他會員也會看不到。</>}</> })) return
    setRemoveNote(''); setRemoving({ done: 0, all: picked.length })
    const failed: string[] = []
    let gone: string[] = []
    for (const key of picked) {
      try {
        const runs = key.startsWith('b') ? ((await api<Row>(`/backtest-batches/${key.slice(1)}`)).items as Row[]).map(i => i.run).filter(Boolean) : [Number(key)]
        for (const run of runs) await post(`/backtests/${run}`, {}, 'DELETE')
        gone = [...gone, key]
      } catch (e) { failed.push(`${key.startsWith('b') ? '組合比較報告' : '#' + key}：${e instanceof Error ? e.message : '刪除失敗'}`) }
      setRemoving({ done: gone.length + failed.length, all: picked.length })
    }
    setCompare(current => current.filter(id => !gone.includes(String(id))))
    setPicked(picked.filter(k => !gone.includes(k))); setRemoving(null)
    setRemoveNote(failed.length ? `已刪除 ${fmt(gone.length)} 筆；${failed.length} 筆沒有刪除。${failed.join('；')}` : `已刪除 ${fmt(gone.length)} 筆回測`)
    // The last page may be gone with its rows.
    if (page > 1 && gone.length >= rows.length) setPage(page - 1); else await list.reload()
  }
  const compared = compare.length > 0 && <button type="button" onClick={() => leave('.backtest-compare')}>版本比較（{compare.length}）</button>
  if (batch > 0) return <BatchReport key={batch} id={batch} pick={selected} compared={compared} onBack={() => leave()} onPick={run => setShown({ run, batch })} onShared={onShared} onStrategy={onStrategy}
    result={(run, led) => <BacktestResult key={run} id={run} within={{ compared: compare.includes(run), full: compare.length >= 4, onCompare: () => toggleCompare(run) }} reveal={led} openStock={openStock} onStrategy={onStrategy} onShared={onShared} />} />
  if (selected > 0) return <BacktestResult id={selected} compared={compared} onBack={() => leave()} openStock={openStock} onStrategy={onStrategy} onShared={onShared} onBatch={id => setShown({ run: selected, batch: id })} />
  return <>
    <section className="panel backtest-records"><div className="panel-header"><h2>回測紀錄</h2>
      <div className="backtest-list-tabs" role="tablist" aria-label="回測紀錄範圍">
        <button type="button" role="tab" aria-selected={tab === 'mine'} onClick={() => setTab('mine')}>我的回測{mineUnread > 0 && <b className="comment-unread">{mineUnread}</b>}</button>
        <button type="button" role="tab" aria-selected={tab === 'shared'} onClick={() => { setTab('shared'); void shared.reload() }}>
          他人分享{shared.data ? `（${shared.data.items.length}）` : ''}{sharedUnread > 0 && <b className="comment-unread">{sharedUnread}</b>}</button>
      </div>
      <span>{tab !== 'mine' ? '其他會員打開分享的回測' : tidy ? '勾選要刪除的回測' : '勾選最多4筆比較'}</span>
      {tab === 'mine' && !tidy && rows.length > 0 && <button type="button" onClick={() => { setTidy(true); setRemoveNote('') }}>刪除舊回測</button>}</div>
      {tab === 'mine' && tidy && <div className="backtest-tidy" role="group" aria-label="刪除舊回測">
        <button type="button" disabled={!!removing} onClick={() => pick(() => true)}>選本頁全部</button>
        <button type="button" disabled={!!removing || !rows.some(unfinished)} onClick={() => pick(unfinished)}>選本頁沒跑完的</button>
        {picked.length > 0 && <button type="button" disabled={!!removing} onClick={() => setPicked([])}>全部不選</button>}
        <span aria-live="polite">{removing ? `刪除中 ${fmt(removing.done)}／${fmt(removing.all)}` : `已選 ${fmt(picked.length)} 筆`}</span>
        <button type="button" className="danger" disabled={!!removing || !picked.length} onClick={() => void remove()}>刪除所選</button>
        <button type="button" disabled={!!removing} onClick={endTidy}>完成</button></div>}
      {tab === 'mine' && removeNote && <p className="notice" role="status">{removeNote}</p>}{confirmDialog}
      {tab === 'shared' ? <SharedBacktestList list={shared} onSelect={setSelected} onBatch={openBatch} /> : <>
      <div className="table-scroll"><table className="research-table"><thead><tr><th>{tidy ? '刪除' : '比較'}</th><th>策略／版本</th><th>類型／期間</th><th>狀態</th><th>進度</th><th>分享／留言</th></tr></thead>
        <tbody>{list.data?.items?.map((r: Row) => r.batch ? <tr key={'b' + r.batch}>
          <td>{tidy ? pickBox(r, `刪除組合比較報告${r.batch}`) : <span className="quiet-label" title="打開報告，就能比較裡面的所有組合">—</span>}</td>
          <td><button className="link-button" data-report={'b' + r.batch} onClick={() => openBatch(r.batch)}>{r.name}<small>組合比較報告 · {fmt(r.total)} 個組合{r.strategy_deleted ? ' · 策略已刪除' : ''}</small></button></td>
          <td>{types[r.type]}<small>{r.start}～{r.end}</small></td>
          <td>{batchState(r)}<small>{batchBest(r)}</small></td><td>{fmt(r.ended)}／{fmt(r.total)} 組</td>
          <td>{r.shared_at ? <span className="backtest-shared-tag">已分享</span> : <span className="quiet-label">未分享</span>}<small><CommentCount comments={r.comments} unread={r.unread} /></small></td></tr>
        : <tr key={r.id}>
          <td>{tidy ? pickBox(r, `刪除回測${r.id}`) : <input aria-label={`比較回測${r.id}`} type="checkbox" checked={compare.includes(r.id)} disabled={compare.length >= 4 && !compare.includes(r.id)}
            onChange={e => setCompare(e.target.checked ? [...compare, r.id] : compare.filter(v => v !== r.id))} />}</td>
          <td><button className="link-button" data-report={r.id} onClick={() => setSelected(r.id)}>{r.name} · v{r.version}<small>#{r.id}{r.combo ? ` · 組合：${r.combo}` : ''}{r.strategy_deleted ? ' · 策略已刪除' : ''}</small></button></td>
          <td>{types[r.type]}<small>{r.start}～{r.end}</small></td>
          <td>{jobStateText(r)}<small>{publicText(r.message)}</small>{waitingOnFills(r) && <FillProgress fill={r.fill} compact />}</td><td>{r.done}／{r.total}</td>
          <td>{r.shared_at ? <span className="backtest-shared-tag">已分享</span> : <span className="quiet-label">未分享</span>}<small><CommentCount comments={r.comments} unread={r.unread} /></small></td></tr>)}</tbody></table></div>
      {!list.data?.items?.length && <p className="panel-body">尚無回測；請在策略研究發布版本並建立回測。</p>}
      <div className="pagination"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><span>{page}／{list.data?.total_pages || 1}</span>
        <button disabled={page >= (list.data?.total_pages || 1)} onClick={() => setPage(page + 1)}>下一頁</button></div></>}</section>
    {comparisonRows.length > 0 && <section className="panel backtest-compare"><div className="panel-header"><h2>版本比較</h2></div><div className="table-scroll"><table>
      <thead><tr><th>策略</th><th>期間</th><th>總報酬</th><th>同期加權</th><th>年化報酬</th><th>最大回落</th><th>夏普值</th><th>勝率</th>{byCondition && <th>平均單日報酬</th>}<th>獲利因子</th><th>已平倉</th><th>完整性</th></tr></thead>
      <tbody>{comparisonRows.map(r => { const p = r.result?.performance || {}; const taiex = r.analysis?.benchmarks?.find((b: Row) => b.symbol === 'TAIEX')
        return <tr key={r.id}><td>{r.definition?.combo?.name || `${r.name} v${r.version}`}<small>#{r.id}{r.definition?.combo ? ` · ${r.name}` : ''}</small></td><td>{r.start_date?.slice(0, 10)}～{r.end_date?.slice(0, 10)}</td>
          <td className={tint(p.total_return)}>{signed(p.total_return)}</td><td className={tint(taiex?.return)}>{signed(taiex?.return)}</td>
          <td className={tint(p.annual_return)}>{signed(p.annual_return)}</td><td className="down">{pct(p.max_drawdown)}</td><td>{fmt(p.sharpe, 2)}</td>
          <td>{pct(p.win_rate)}</td>{byCondition && <td>{perDayText(overall(r.analysis)?.perDay ?? null)}</td>}<td>{fmt(p.profit_factor, 2)}</td><td>{fmt(p.closed_trades)}</td><td>{p.complete ? '完整' : '未完成／資料阻塞'}</td></tr> })}</tbody>
    </table></div></section>}
  </>
}

/** within: in a comparison's report, which has the settings, the sharing and
 * the comments; onBatch: a backtest of one is shown there. */
function BacktestResult({ id, reveal, within, compared, onBack, openStock, onStrategy, onShared, onBatch }: { id: number; reveal?: boolean; within?: { compared: boolean; full: boolean; onCompare: () => void }; compared?: ReactNode; onBack?: () => void; openStock: (symbol: string, date: string) => void; onStrategy: (id: number) => void; onShared: () => void; onBatch?: (id: number) => void }) {
  const canManage = useManageData()
  const detail = useResource(`/backtests/${id}`, 8000)
  const done = ['completed', 'completed_with_errors'].includes(detail.data?.state)
  // The analysis reads every step: ask once the run has finished, and again only if it is still running.
  const analysis = useResource(detail.data?.result ? `/backtests/${id}/analysis` : null, done ? 0 : 8000, detail.data?.completed_at || '')
  const d = detail.data, perf = d?.result?.performance || {}, a: Row | undefined = analysis.data
  // 條件分析 (a module): the trades of the row picked in it, for the details.
  const byCondition = !!useModules().modules?.conditions, [focus, setFocus] = useState<Focus | null>(null)
  useEffect(() => setFocus(null), [id, byCondition])
  const names = useMemo(() => {
    const out: Record<string, string> = {}
    for (const t of [...(a?.round_trips || []), ...(a?.open_positions || [])]) if (t.name) out[t.symbol] = t.name
    return out
  }, [a])
  // A combination picked in its report is led to, once its analysis has given
  // the page its height.
  const section = useRef<HTMLElement>(null)
  const drawn = !!d && (!d.result || !!analysis.data || !!analysis.error)
  useEffect(() => {
    if (!reveal || !drawn) return
    const frame = requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'start' }))
    return () => cancelAnimationFrame(frame)
  }, [reveal, drawn])
  const inBatch = !within && Number(d?.batch) || 0
  useEffect(() => { if (inBatch) onBatch?.(inBatch) }, [inBatch])
  const bar = (title: string, sub = '') => onBack && <ReportBar title={title} sub={sub} onBack={onBack}>{compared}</ReportBar>
  if (detail.error) return <>{bar(`回測 #${id}`)}<p className="notice error">{detail.error}</p></>
  if (!d || inBatch) return <>{bar(`回測 #${id}`)}<section className="panel"><p className="panel-body" role="status">載入回測…</p></section></>
  const taiex = a?.benchmarks?.find((b: Row) => b.symbol === 'TAIEX'), tpex = a?.benchmarks?.find((b: Row) => b.symbol === 'TPEx')
  const stats: Row = a?.trades || {}, dd: Row = a?.drawdown || {}
  const unrealized = (a?.open_positions || []).reduce((sum: number, p: Row) => sum + p.profit, 0)
  const pf = d.preflight
  return <>{bar(d.definition?.combo?.name || `${d.name} · 版本${d.version}`, `#${id} · ${d.start_date?.slice(0, 10)}～${d.end_date?.slice(0, 10)}`)}<section ref={section} className="panel backtest-result" aria-label={`回測 #${id}`}>
    <header className="backtest-head">
      <div>
        <h2>{d.definition?.combo?.name || `${d.name} · 版本${d.version}`}{d.strategy_deleted && <small className="quiet-label">（策略已刪除）</small>}</h2>
        <p className="backtest-meta"><span>#{id}</span><span>{types[d.definition?.type] || ''}</span><span>{d.start_date?.slice(0, 10)}～{d.end_date?.slice(0, 10)}</span>
          <span className={`backtest-state ${d.state === 'completed' && perf.complete ? 'ok' : d.state === 'completed_with_errors' || d.result && !perf.complete ? 'warn' : ''}`}>
            {d.state === 'completed' && perf.complete ? '完整績效' : d.result && !perf.complete ? '未完整' : jobStateText(d)}</span>
          {d.engine_version && <span className="quiet-label">{d.engine_version}</span>}</p>
        {!d.mine && !within && <p className="backtest-owner">{d.shared_at ? '分享者' : '建立者'}：<b>{d.owner}</b>{d.shared_at ? <> · 分享於 {sharedTime(d.shared_at)}</> : <> · 未分享，系統管理員檢視</>}</p>}
        <p className="small-note">{publicText(d.message)}</p>
        {waitingOnFills(d) && <FillProgress fill={d.fill} />}
      </div>
      <div className="backtest-actions">
        {within && d.result && <button type="button" aria-pressed={within.compared} disabled={!within.compared && within.full} title="和其他回測並排比較，最多 4 筆" onClick={within.onCompare}>{within.compared ? '移出版本比較' : '加入版本比較'}</button>}
        {canManage && d.mine && ['running', 'queued', 'waiting'].includes(d.state) && <button onClick={() => post(`/jobs/${d.job_id}/control`, { action: 'pause' }).then(() => detail.reload())}>暫停</button>}
        {canManage && d.mine && ['paused', 'needs_input'].includes(d.state) && <button onClick={() => post(`/jobs/${d.job_id}/control`, { action: 'resume' }).then(() => detail.reload())}>續跑</button>}
        <a className="button-link" href={`/api/v1/backtests/${id}/export`}>下載交易 CSV</a>
      </div>
    </header>
    {d.mine && !within && <BacktestShare path={`/backtests/${id}`} d={d} onChanged={() => { void detail.reload(); onShared() }} />}
    <BacktestVersion id={id} d={d} within={!!within} onStrategy={onStrategy} />
    {pf?.missing && <details className="backtest-preflight"><summary>
      <b>{pf.ready ? '資料檢查通過' : '資料尚未完整'}</b> · {fmt(pf.symbols)} 檔 · {fmt(pf.price_rows)} 筆日行情
      {!!pf.suspensions?.length && <> · 區間內停牌 {pf.suspensions.length} 檔</>}{!!pf.untraded?.length && <> · 無一般成交 {pf.untraded.length} 檔</>}{!!pf.listings?.length && <> · 期間內上市 {pf.listings.length} 檔</>}{!!pf.missing?.length && <> · 缺漏 {pf.missing.length} 項</>}</summary>
      <PreflightView value={pf} /></details>}
    {d.result && <>
      {!perf.complete && <p className="notice error">回測未完整：不可將部分結果視為完整績效。{publicText(d.message)}</p>}
      <div className="backtest-headline">
        <Metric label="總報酬" note="期末淨值相對起始資金的報酬；期末持倉以最後有效價格估值，未扣賣出費稅。" value={signed(perf.total_return)} kind={tint(perf.total_return)}
          sub={taiex?.return != null ? <>同期加權 <span className={tint(taiex.return)}>{signed(taiex.return)}</span> · 超額 <span className={tint(taiex.excess)}>{signed(taiex.excess)}</span></> : '同期加權：無報酬指數資料'} />
        <Metric label="年化報酬" note="依回測交易日數（一年 252 日）換算的複合年報酬；期間短時數字波動很大。" value={signed(perf.annual_return)} kind={tint(perf.annual_return)}
          sub={a?.volatility != null && <>年化波動度 {pct(a.volatility)}</>} />
        <Metric label="最大回落" note="淨值相對先前最高點的最大跌幅，以及高點、低點與回到高點的日期。" value={pct(perf.max_drawdown)} kind={perf.max_drawdown < 0 ? 'down' : ''}
          sub={dd.trough && <>{dd.peak || '起始資金'} → {dd.trough}<br />{dd.recovered ? `${dd.recovered} 回到高點` : '尚未回到高點'}</>} />
        <Metric label="夏普值" note="日淨值報酬平均 ÷ 標準差 × √252，無風險利率以 0 計。" value={fmt(perf.sharpe, 2)}
          sub={<>獲利因子 {fmt(perf.profit_factor, 2)}</>} />
      </div>
      <div className="backtest-stats">
        <Metric label="勝率" note="獲利的已平倉交易占全部已平倉交易的比例。" value={pct(perf.win_rate)} sub={`${fmt(stats.wins)} 勝 ${fmt(stats.losses)} 敗`} />
        <Metric label="已平倉交易" note="買進後已賣出的交易趟數。" value={fmt(perf.closed_trades)} sub={`平均持有 ${fmt(perf.average_held_days, 1)} 天`} />
        <Metric label="平均每筆報酬" note="每一趟已平倉交易報酬率（含買賣費稅）的平均。" value={signed(stats.average_return)} kind={tint(stats.average_return)}
          sub={`每筆期望損益 ${money(stats.expectancy)} 元`} />
        <Metric label="平均獲利／虧損" note="獲利交易與虧損交易各自的平均報酬率。" value={`${signed(stats.average_win)}／${signed(stats.average_loss)}`}
          sub={`賺賠比 ${fmt(stats.payoff, 2)}`} />
        <Metric label="最大單筆獲利" note="損益金額最大的一趟交易。" value={money(stats.best?.profit)} kind={tint(stats.best?.profit)}
          sub={stats.best && `${stats.best.symbol} ${stats.best.name || ''} · ${signed(stats.best.return)}`} />
        <Metric label="最大單筆虧損" note="損益金額最小的一趟交易。" value={money(stats.worst?.profit)} kind={tint(stats.worst?.profit)}
          sub={stats.worst && `${stats.worst.symbol} ${stats.worst.name || ''} · ${signed(stats.worst.return)}`} />
        <Metric label="最長連勝／連敗" note="依出場順序，連續獲利與連續虧損的最多趟數。" value={`${fmt(stats.longest_wins)}／${fmt(stats.longest_losses)}`} />
        <Metric label="平均資金使用率" note="每日持股市值占淨值比例的平均。" value={pct(a?.exposure)} sub={`費稅合計 ${fmt(perf.fees, 0)} 元`} />
        <Metric label="期末持倉" note="回測結束時仍持有的股票；未強制平倉，以最後有效價格估值。" value={`${fmt(perf.open_positions)} 檔`}
          sub={a && <>未實現 <span className={tint(unrealized)}>{money(unrealized)}</span> 元</>} />
        <Metric label="同期櫃買" note="櫃買含息報酬指數同期報酬與策略的超額報酬。" value={signed(tpex?.return)} kind={tint(tpex?.return)}
          sub={tpex?.excess != null ? <>超額 <span className={tint(tpex.excess)}>{signed(tpex.excess)}</span></> : '無報酬指數資料'} />
        {byCondition && <OverallMetrics a={a} />}
      </div>
    </>}
    {analysis.error && <p className="notice error">{analysis.error}</p>}
    {a?.pool && <PoolSection id={id} pool={a.pool} />}
    {a && a.series?.length > 0 && <Charts a={a} />}
    {byCondition && a && d.result && <ConditionAnalysis key={id} id={id} a={a} onFocus={setFocus} />}
    {d.result && <Details id={id} a={a} names={names} openStock={openStock} focus={focus} onFocus={setFocus} more={byCondition} mark={`${d.completed_at || ''}/${d.state}`} />}
    {!within && <BacktestComments id={id} d={d} />}
  </section></>
}

/** A screened pool's selection: the template, how many stocks it selected
 * each day, and a day's list with the stocks bought the next open. */
function PoolSection({ id, pool }: { id: number; pool: Row }) {
  const catalog = useResource('/rule-fields')
  const series: Row[] = pool.series || []
  const lastSelected = [...series].reverse().find(p => p.matched > 0)?.date || series[series.length - 1]?.date || ''
  const [day, setDay] = useState(lastSelected)
  const list = useResource(day ? `/backtests/${id}/pool?date=${day}` : null)
  const label = tone('#9db0ca')
  const axis = { axisLabel: { color: label }, axisLine: { lineStyle: { color: tone('#314258') } } }
  const condition = pool.definition?.condition
  return <section className="backtest-pool" aria-label="連動快速選股">
    <h3>連動快速選股：{pool.name}</h3>
    {condition && <p className="small-note">選股條件：{describe(groupRoot(condition), (catalog.data?.items || []) as any)}</p>}
    <p className="small-note">每天收盤後先用這個範本選股（和快速選股頁的算法相同），只在當天入選的股票裡判斷進場條件；持有中的股票照常依各套條件出場。</p>
    {pool.unverified && <p className="notice">選股範本用到集保大戶持股等公布時間未驗證的欄位，算法與快速選股頁相同；回測結果僅供研究參考。</p>}
    <div className="backtest-stats backtest-pool-stats">
      <Metric label="每天入選" note="每個交易日範本選出的股票檔數。" value={`平均 ${fmt(pool.average, 1)} 檔`} sub={`最少 ${fmt(pool.min)}～最多 ${fmt(pool.max)} 檔`} />
      <Metric label="沒有入選的日子" note="範本一檔都沒選出的交易日，那天不會有新的進場。" value={`${fmt(pool.empty)} 天`} sub={`共 ${fmt(pool.days)} 個交易日`} />
      <Metric label="曾經入選" note="期間內至少入選過一天的股票；只有這些股票會被判斷進場。" value={`${fmt(pool.candidates)} 檔`} sub={`實際買過 ${fmt(pool.bought)} 檔`} />
      <Metric label="每天選股範圍" note="範本的市場、股本級距等範圍內，每天平均的股票檔數。" value={`${fmt(pool.scope, 0)} 檔`}
        sub={pool.unknown > 0 ? `每天平均 ${fmt(pool.unknown, 1)} 檔資料不足、未入選` : '沒有資料不足的股票'} />
    </div>
    {series.length > 0 && <figure className="backtest-pool-chart"><figcaption>每天入選檔數</figcaption>
      <EChart height={180} label="每天入選檔數" option={{ tooltip: { trigger: 'axis' }, grid: { left: 44, right: 16, top: 12, bottom: 32 },
        xAxis: { type: 'category', data: series.map(p => p.date), ...axis }, yAxis: { type: 'value', minInterval: 1, ...axis, splitLine: { lineStyle: { color: tone('#263548') } } },
        series: [{ name: '入選檔數', type: 'bar', data: series.map(p => p.matched), itemStyle: { color: tone('#d9bd80') } }] }} />
    </figure>}
    <div className="backtest-pool-day">
      <label>查看某一天的入選名單<input type="date" value={day} min={series[0]?.date} max={series[series.length - 1]?.date} onChange={e => setDay(e.target.value)} /></label>
      {list.error && <p className="notice error">{list.error}</p>}
      {list.data && (!list.data.trading_day ? <p className="small-note">這天不是回測期間的交易日。</p>
        : !list.data.matched.length ? <p className="small-note">這天範本沒有選出任何股票（範圍 {fmt(list.data.scope)} 檔）。</p>
          : <div className="table-scroll"><table className="backtest-compact"><caption className="small-note">{list.data.date}：範圍 {fmt(list.data.scope)} 檔，入選 {fmt(list.data.matched.length)} 檔{list.data.unknown ? `，${fmt(list.data.unknown)} 檔資料不足` : ''}</caption>
            <thead><tr><th>股票</th><th>名稱</th><th>隔天開盤</th></tr></thead>
            <tbody>{list.data.matched.map((s: Row) => <tr key={s.symbol}><td>{s.symbol}</td><td>{s.name}</td><td>{s.bought ? <b className="up">買進</b> : <span className="small-note">未買進</span>}</td></tr>)}</tbody></table></div>)}
    </div>
  </section>
}

function Charts({ a }: { a: Row }) {
  const dates = a.series.map((p: Row) => p.date)
  const percent = (v: unknown) => v == null ? null : Math.round(Number(v) * 10000) / 100
  const label = tone('#9db0ca')
  const axis = { axisLabel: { color: label }, axisLine: { lineStyle: { color: tone('#314258') } } }
  const split = { splitLine: { lineStyle: { color: tone('#263548') } } }
  const lines = [['策略', (p: Row) => p.return, tone('#d9bd80')], ['加權含息', (p: Row) => p.benchmarks?.TAIEX, tone('#7ba5d2')], ['櫃買含息', (p: Row) => p.benchmarks?.TPEx, tone('#b39ddb')]] as const
  const dd = a.drawdown || {}
  return <div className="backtest-charts">
    <figure><figcaption>報酬率與大盤</figcaption>
      <EChart height={300} label="策略與大盤的累積報酬率" option={{ tooltip: { trigger: 'axis', valueFormatter: (v: number) => v == null ? '—' : v.toFixed(2) + '%' },
        legend: { top: 0, textStyle: { color: label } }, grid: { left: 56, right: 20, top: 36, bottom: 32 },
        xAxis: { type: 'category', data: dates, ...axis }, yAxis: { type: 'value', scale: true, ...axis, ...split, axisLabel: { color: label, formatter: '{value}%' } },
        series: lines.filter(([name, pick]) => name === '策略' || a.series.some((p: Row) => pick(p) != null)).map(([name, pick, color]) => ({ name, type: 'line', showSymbol: false,
          connectNulls: false, data: a.series.map((p: Row) => percent(pick(p))), lineStyle: { color, width: name === '策略' ? 2.2 : 1.4 }, itemStyle: { color } })) }} />
    </figure>
    <figure><figcaption>回落（淨值距先前高點）</figcaption>
      <EChart height={200} label="淨值回落" option={{ tooltip: { trigger: 'axis', valueFormatter: (v: number) => v.toFixed(2) + '%' },
        grid: { left: 56, right: 20, top: 16, bottom: 32 }, xAxis: { type: 'category', data: dates, ...axis },
        yAxis: { type: 'value', max: 0, ...axis, ...split, axisLabel: { color: label, formatter: '{value}%' } },
        series: [{ name: '回落', type: 'line', showSymbol: false, data: a.series.map((p: Row) => percent(p.drawdown)), lineStyle: { color: tone('#62c7aa'), width: 1.2 },
          areaStyle: { color: tone('#62c7aa'), opacity: .25 }, itemStyle: { color: tone('#62c7aa') },
          markArea: dd.trough ? { silent: true, itemStyle: { color: tone('#62c7aa'), opacity: .08 }, data: [[{ xAxis: dd.peak || dates[0] }, { xAxis: dd.recovered || dates[dates.length - 1] }]] } : undefined }] }} />
    </figure>
    <div className="backtest-grid">
      <figure className="wide"><figcaption>每月報酬</figcaption><Months months={a.months} /></figure>
      <figure><figcaption>單筆交易報酬分布</figcaption>
        {a.trades?.closed ? <EChart height={240} label="單筆交易報酬分布" option={{ tooltip: { trigger: 'axis' }, grid: { left: 40, right: 12, top: 16, bottom: 52 },
          xAxis: { type: 'category', data: a.histogram.map((b: Row) => b.from == null ? `${percent(b.to)}%以下` : b.to == null ? `${percent(b.from)}%以上` : `${percent(b.from)}～${percent(b.to)}%`), ...axis,
            axisLabel: { color: label, rotate: 45, fontSize: 10 } }, yAxis: { type: 'value', minInterval: 1, ...axis, ...split },
          series: [{ name: '交易趟數', type: 'bar', data: a.histogram.map((b: Row) => ({ value: b.count, itemStyle: { color: (b.from ?? -1) >= 0 ? tone('#ee7f87') : tone('#62c7aa') } })) }] }} />
          : <p className="small-note">尚無已平倉交易。</p>}
      </figure>
      <figure><figcaption>出場原因</figcaption>
        {a.exit_reasons?.length ? <div className="table-scroll"><table className="backtest-compact"><thead><tr><th>原因</th><th>趟數</th><th>勝率</th><th>平均報酬</th><th>損益合計</th></tr></thead>
          <tbody>{a.exit_reasons.map((r: Row) => <tr key={r.reason}><td>{r.reason}</td><td>{fmt(r.count)}</td><td>{pct(r.win_rate)}</td>
            <td className={tint(r.average_return)}>{signed(r.average_return)}</td><td className={tint(r.profit)}>{money(r.profit)}</td></tr>)}</tbody></table></div>
          : <p className="small-note">尚無已平倉交易。</p>}
      </figure>
      {a.sets?.length > 1 && <figure className="wide"><figcaption>各套進出場條件</figcaption>
        <div className="table-scroll"><table className="backtest-compact"><thead><tr><th>套別</th><th>趟數</th><th>勝率</th><th>平均報酬</th><th>平均持有</th><th>損益合計</th>{a.hold_add && <><th>加碼趟數</th><th>續抱趟數</th></>}</tr></thead>
          <tbody>{a.sets.map((s: Row) => <tr key={s.set}><td>{s.name}</td><td>{fmt(s.count)}</td><td>{s.count ? pct(s.win_rate) : '—'}</td>
            <td className={tint(s.average_return)}>{s.count ? signed(s.average_return) : '—'}</td><td>{s.count ? `${fmt(s.average_days, 1)} 天` : '—'}</td>
            <td className={tint(s.profit)}>{money(s.profit)}</td>{a.hold_add && <><td>{fmt(s.added || 0)}</td><td>{fmt(s.extended || 0)}</td></>}</tr>)}</tbody></table></div>
        <p className="small-note">股票用哪一套進場，就依那一套的出場條件與風控出場；趟數為 0 表示這一套在期間內沒有成交。</p>
      </figure>}
      {a.hold_add && <figure className="wide"><figcaption>續抱與加碼</figcaption>
        <div className="backtest-stats backtest-hold-add">
          <Metric label="加碼的交易" note="有加碼的已平倉交易趟數，與總共加碼的次數。" value={`${fmt(a.hold_add.added)} 趟`} sub={`共加碼 ${fmt(a.hold_add.adds)} 次`} />
          <Metric label="有加碼／沒加碼平均報酬" note="有加碼與沒加碼的交易，各自每趟平均報酬率（以全部投入的成本計算）。" value={`${signed(a.hold_add.added_return)}／${signed(a.hold_add.not_added_return)}`} />
          <Metric label="續抱的交易" note="持有天數到期時因續抱條件成立而繼續持有的已平倉交易。" value={`${fmt(a.hold_add.extended)} 趟`} />
          <Metric label="續抱／其他平均報酬" note="續抱過的交易與其他交易，各自每趟平均報酬率。" value={`${signed(a.hold_add.extended_return)}／${signed(a.hold_add.other_return)}`} />
        </div>
      </figure>}
      <figure className="wide"><figcaption>個股貢獻</figcaption><Contributions gains={a.top_gains || []} losses={a.top_losses || []} /></figure>
    </div>
  </div>
}

function Months({ months }: { months: Row[] }) {
  const years = [...new Set(months.map(m => m.month.slice(0, 4)))]
  const by = Object.fromEntries(months.map(m => [m.month, m.return]))
  if (!months.length) return <p className="small-note">尚無資料。</p>
  return <div className="table-scroll"><table className="backtest-months"><thead><tr><th>年</th>{Array.from({ length: 12 }, (_, i) => <th key={i}>{i + 1}月</th>)}<th>全年</th></tr></thead>
    <tbody>{years.map(y => {
      const values = Array.from({ length: 12 }, (_, i) => by[`${y}-${String(i + 1).padStart(2, '0')}`])
      const year = values.reduce((p: number | null, v) => v == null ? p : (p ?? 1) * (1 + v), null)
      return <tr key={y}><th>{y}</th>{[...values, year == null ? null : year - 1].map((v, i) => <td key={i} className={`backtest-month ${tint(v)}`}
        style={{ '--strength': v == null ? 0 : Math.min(1, Math.abs(v) / .1) } as CSSProperties}>{v == null ? '' : signed(v)}</td>)}</tr>
    })}</tbody></table></div>
}

function Contributions({ gains, losses }: { gains: Row[]; losses: Row[] }) {
  const scale = Math.max(1, ...gains.map(g => g.profit), ...losses.map(l => -l.profit))
  const list = (rows: Row[], title: string) => <div><h4>{title}</h4>{rows.length ? <ol>{rows.map(r => <li key={r.symbol}>
    <span>{r.symbol} {r.name}</span><span className="backtest-bar"><i className={tint(r.profit)} style={{ width: `${Math.abs(r.profit) / scale * 100}%` }} /></span>
    <b className={tint(r.profit)}>{money(r.profit)}</b><small>{r.trades} 趟</small></li>)}</ol> : <p className="small-note">無</p>}</div>
  return <div className="backtest-contributions">{list(gains, '賺最多')}{list(losses, '賠最多')}</div>
}

const pageSize = 50

function Details({ id, a, names, openStock, focus, onFocus, more, mark }: { id: number; a?: Row; names: Record<string, string>; openStock: (symbol: string, date: string) => void; focus: Focus | null; onFocus: (focus: Focus | null) => void; more: boolean; mark: string }) {
  const [tab, setTab] = useState('trips'), box = useRef<HTMLDivElement>(null)
  // The columns the member arranged (user, 2026-12-31), and the values of those that have to be worked out.
  const layout = useTripColumns(), shown = visibleMarketColumns(layout.columns)
  const values = useTradeValues(id, shown.some(isTradeValue), mark)
  // The trips as 每趟交易 lists them, by their places in the analysis: what 匯出 Excel writes.
  const listed = useRef<Row[]>([])
  const exported = () => { const place = new Map<Row, number>((a?.round_trips || []).map((t: Row, i: number) => [t, i])); return listed.current.map(t => place.get(t)).filter(i => i !== undefined) }
  // A row picked in 條件分析 leads to its trades: the closed ones, or the held when it has no other.
  useEffect(() => {
    if (!focus) return
    setTab(focus.trips.size || !focus.opens.size ? 'trips' : 'open')
    box.current?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [focus])
  const trips = useMemo<Row[]>(() => focus ? (a?.round_trips || []).filter((_: Row, i: number) => focus.trips.has(i)) : a?.round_trips || [], [a, focus])
  const held = useMemo<Row[]>(() => focus ? (a?.open_positions || []).filter((_: Row, i: number) => focus.opens.has(i)) : a?.open_positions || [], [a, focus])
  useEffect(() => { if (tab !== 'trips') listed.current = trips }, [trips])
  const tabs: [string, string][] = [['trips', `每趟交易${a ? `（${fmt(trips.length)}）` : ''}`], ['open', `期末持倉${a ? `（${fmt(held.length)}）` : ''}`], ['trades', '逐筆買賣'], ['diagnostics', '未成交與診斷']]
  const stock = (symbol: string, key: string) => <button className="link-button" onClick={() => openStock(symbol, day(key))}>{symbol}<small>{names[symbol] || ''}</small></button>
  return <div className="backtest-details" ref={box}>
    {focus && <p className="backtest-focus" role="status"><span>只看：{focus.label}（已有結果 {fmt(focus.trips.size)} 筆{focus.opens.size > 0 && `、庫存 ${fmt(focus.opens.size)} 筆`}）</span><button type="button" onClick={() => onFocus(null)}>顯示全部交易</button></p>}
    <div className="research-tabs" role="tablist" aria-label="回測明細">{tabs.map(([k, v]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{v}</button>)}</div>
    {a && (tab === 'trips' ? trips.length > 0 : tab === 'open' && held.length > 0) && <TripColumnBar run={id} layout={layout} values={values} trips={exported} />}
    {tab === 'trips' && (a ? <RoundTrips id={id} trips={trips} stock={stock} more={more} shown={shown} values={values.values} listed={listed} /> : <p role="status">載入分析…</p>)}
    {tab === 'open' && (a ? <OpenPositions rows={held} stock={stock} run={id} shown={shown} values={values.values} /> : <p role="status">載入分析…</p>)}
    {tab === 'trades' && <Trades id={id} stock={stock} />}
    {tab === 'diagnostics' && <Diagnostics id={id} summary={a?.diagnostics || []} stock={stock} />}
  </div>
}

type Sort = { key: string; desc: boolean }
const tripSortable = (key: TripColumnKey) => key !== 'prices'
function RoundTrips({ id, trips, stock, more, shown, values, listed }: { id: number; trips: Row[]; stock: (symbol: string, key: string) => ReactNode; more: boolean; shown: TripColumnKey[]; values: TradeValues | null; listed: { current: Row[] } }) {
  const [filter, setFilter] = useState(''), [sort, setSort] = useState<Sort>({ key: 'exit', desc: true }), [page, setPage] = useState(1), [open, setOpen] = useState('')
  const [set, setSet] = useState(''), [reason, setReason] = useState('')
  const reasons = useMemo(() => [...new Set(trips.map(t => t.reason as string))].sort(), [trips])
  const why = reasons.includes(reason) ? reason : ''
  // A strategy with several condition sets names each trip's.
  const sets = useMemo(() => [...new Map(trips.filter(t => t.set_name).map(t => [t.set, t.set_name])).entries()].sort((a, b) => a[0] - b[0]), [trips])
  const rows = useMemo(() => {
    const kept = trips.filter(t => (filter === 'win' ? t.profit > 0 : filter === 'loss' ? t.profit <= 0 : true) && (set === '' || String(t.set) === set) && (!why || t.reason === why))
    // A value sorts by the entry's.
    const at = (t: Row) => isTradeValue(sort.key) ? tradeValue(values, sort.key, t.symbol, t.signal) : t[sort.key]
    return [...kept].sort((x, y) => compareValues(at(x), at(y), sort.desc))
  }, [trips, filter, sort, set, why, values])
  listed.current = rows
  // A column no longer shown no longer orders the list.
  const ordered = shown.some(key => key === sort.key)
  useEffect(() => { if (!ordered) setSort({ key: 'exit', desc: true }) }, [ordered])
  useEffect(() => setPage(1), [trips, filter, sort, set, why])
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const head = (key: string, label: string) => <th key={key} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
    <button className="sort-button" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : true })}>{label}{sort.key === key ? (sort.desc ? ' ▼' : ' ▲') : ''}</button></th>
  if (!trips.length) return <p className="small-note">尚無已平倉交易。</p>
  const columns = shown.filter(key => key !== 'set' || sets.length > 1)
  const cell: Record<TripOwnKey, (t: Row) => ReactNode> = {
    entry: t => <td key="entry">{day(t.entry)}<small>訊號 {day(t.signal)}</small></td>,
    exit: t => <td key="exit">{day(t.exit)}<small>訊號 {day(t.exit_signal)}</small></td>,
    held_days: t => <td key="held_days">{fmt(t.held_days)} 天{t.extended && <small className="backtest-tag">續抱</small>}</td>,
    prices: t => <td key="prices">{fmt(t.entry_price, 2)} → {fmt(t.exit_price, 2)}{t.adds > 0 && <small className="backtest-tag">加碼 {t.adds} 次，均價</small>}</td>,
    shares: t => <td key="shares">{fmt(t.shares / 1000, 3)}</td>,
    return: t => <td key="return" className={tint(t.return)}>{signed(t.return)}</td>,
    profit: t => <td key="profit" className={tint(t.profit)}>{money(t.profit)}<small>費稅 {fmt(t.fees, 0)}</small></td>,
    reason: t => <td key="reason">{t.reason}</td>,
    set: t => <td key="set">{t.set_name}</td>,
  }
  return <>
    <div className="task-toolbar"><span className="small-note">共 {fmt(rows.length)} 趟</span>{[['', '全部'], ['win', '只看獲利'], ['loss', '只看虧損']].map(([k, v]) =>
      <button key={k} className={filter === k ? 'selected' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{v}</button>)}
      {sets.length > 1 && <select aria-label="套別" value={set} onChange={e => setSet(e.target.value)}><option value="">全部套別</option>{sets.map(([k, v]) => <option key={k} value={String(k)}>{v}</option>)}</select>}
      {more && reasons.length > 1 && <select aria-label="出場原因" value={why} onChange={e => setReason(e.target.value)}><option value="">全部出場原因</option>{reasons.map(r => <option key={r}>{r}</option>)}</select>}</div>
    <div className="table-scroll"><table className="backtest-trips trip-table"><thead><tr><th>股票</th>{columns.map(key => tripSortable(key) ? head(key, tripHeading(key)) : <th key={key}>{tripHeading(key)}</th>)}<th aria-label="條件值" /></tr></thead>
      <tbody>{rows.slice((page - 1) * pageSize, page * pageSize).map(t => { const key = `${t.symbol}|${t.entry}`
        return [<tr key={key}><td>{stock(t.symbol, t.entry)}</td>{columns.map(c => isTradeValue(c) ? <TripValue key={c} field={c} all={values} symbol={t.symbol} from={t.signal} to={t.exit_signal} /> : cell[c](t))}
          <td><button className="link-button" aria-expanded={open === key} onClick={() => setOpen(open === key ? '' : key)}>{open === key ? '收合' : '條件值'}</button></td></tr>,
          open === key && <tr key={key + '|evidence'} className="backtest-evidence"><td colSpan={columns.length + 2}><Evidence id={id} trip={t} /></td></tr>]
      })}</tbody></table></div>
    {pages > 1 && <div className="pagination"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><span>{page}／{pages}</span>
      <button disabled={page >= pages} onClick={() => setPage(page + 1)}>下一頁</button></div>}
  </>
}

/** A round trip's entry and exit, as the signals judged them. */
function Evidence({ id, trip }: { id: number; trip: Row }) {
  const [trades, setTrades] = useState<Row[] | null>(null), [error, setError] = useState('')
  useEffect(() => {
    const one = (key: string) => api<Row>(`/backtests/${id}/trades?${new URLSearchParams({ symbol: trip.symbol, key })}`).then(r => r.items || [])
    Promise.all([one(trip.entry), one(trip.exit)]).then(([entry, exit]) => setTrades([...entry.filter((t: Row) => t.side === 'buy'), ...exit.filter((t: Row) => t.side === 'sell')]))
      .catch(e => setError(e.message || '無法載入條件值'))
  }, [id, trip.symbol, trip.entry, trip.exit])
  if (error) return <p className="notice error">{error}</p>
  if (!trades) return <p role="status">載入條件值…</p>
  return <div className="backtest-evidence-body">{trades.map(t => <div key={t.side}><h4>{t.side === 'buy' ? '進場訊號' : '出場'} · {day(t.signal || t.key)}</h4>
    {t.evidence?.op ? <ExplanationTree value={t.evidence} /> : <p className="small-note">{t.reason}</p>}</div>)}</div>
}

function OpenPositions({ rows, stock, run, shown, values }: { rows: Row[]; stock: (symbol: string, key: string) => ReactNode; run: number; shown: TripColumnKey[]; values: TradeValues | null }) {
  // 個股提醒 (a module): a reminder of a stock still held.
  const reminding = !!useModules().modules?.reminders, [form, setForm] = useState(''), [set, setSet] = useState<string[]>([])
  if (!rows.length) return <p className="small-note">回測結束時沒有持倉。</p>
  const chosen = reminding && rows.find(p => p.symbol === form), added = shown.filter(isTradeValue)
  return <>{chosen && <ReminderForm key={form} from={{ run, symbol: chosen.symbol, name: chosen.name, entry: day(chosen.entry) }} onSaved={() => { setSet([...set, chosen.symbol]); setForm('') }} onClose={() => setForm('')} />}
    <div className="table-scroll"><table className="backtest-trips trip-table"><thead><tr><th>股票</th><th>進場</th><th>持有</th><th>成本價</th><th>最後價格</th><th>張數</th><th>未實現報酬</th><th>未實現損益</th>{added.map(key => <th key={key}>{tripHeading(key)}</th>)}{reminding && <th aria-label="提醒" />}</tr></thead>
    <tbody>{rows.map(p => <tr key={p.symbol}><td>{stock(p.symbol, p.entry)}</td><td>{day(p.entry)}<small>訊號 {day(p.signal)}</small></td><td>{fmt(p.days)} 天</td>
      <td>{fmt(p.entry_price, 2)}</td><td>{fmt(p.last_price, 2)}</td><td>{fmt(p.shares / 1000, 3)}</td><td className={tint(p.return)}>{signed(p.return)}</td>
      <td className={tint(p.profit)}>{money(p.profit)}</td>{added.map(key => <TripValue key={key} field={key} all={values} symbol={p.symbol} from={p.signal} to={values?.last || ''} />)}{reminding && <td>{set.includes(p.symbol) ? <span className="small-note">已加上提醒</span> : <button type="button" className="link-button" aria-expanded={form === p.symbol} onClick={() => setForm(form === p.symbol ? '' : p.symbol)}>提醒我</button>}</td>}</tr>)}</tbody></table>
    <p className="small-note">以最後有效價格估值，尚未扣除賣出的手續費與交易稅。</p></div></>
}

function Trades({ id, stock }: { id: number; stock: (symbol: string, key: string) => ReactNode }) {
  const [page, setPage] = useState(1)
  const rows = useResource(`/backtests/${id}/trades?page=${page}`, 0)
  return <><div className="table-scroll"><table className="backtest-trips"><thead><tr><th>日期</th><th>股票</th><th>買賣</th><th>張數 × 價格</th><th>費用／稅</th><th>原因</th></tr></thead>
    <tbody>{rows.data?.items?.map((r: Row, i: number) => <tr key={i}><td>{day(r.key)}{r.key?.length > 10 && <small>{r.key.slice(11, 16)}</small>}<small>訊號 {day(r.signal)}</small></td>
      <td>{stock(r.symbol, r.key)}</td><td className={r.side === 'buy' ? 'up' : 'down'}>{r.side === 'buy' ? '買進' : '賣出'}</td>
      <td>{fmt(r.shares / 1000, 3)} 張 × {fmt(r.price, 2)}</td><td>{fmt(r.fee)}／{fmt(r.tax)}</td>
      <td>{r.reason}{r.profit != null && <small className={tint(r.profit)}>損益 {money(r.profit)}</small>}
        {r.evidence?.op && <details><summary>訊號條件值</summary><ExplanationTree value={r.evidence} /></details>}</td></tr>)}</tbody></table></div>
    <div className="pagination"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><span>第{page}頁</span>
      <button disabled={!rows.data?.has_more} onClick={() => setPage(page + 1)}>下一頁</button></div></>
}

function Diagnostics({ id, summary, stock }: { id: number; summary: Row[]; stock: (symbol: string, key: string) => ReactNode }) {
  const [page, setPage] = useState(1), [open, setOpen] = useState(false)
  const rows = useResource(open ? `/backtests/${id}/diagnostics?page=${page}` : null, 0)
  return <>{summary.length ? <div className="table-scroll"><table className="backtest-compact"><thead><tr><th>情況</th><th>說明</th><th>次數</th><th>涉及股票</th></tr></thead>
    <tbody>{summary.map(s => { const [name, note] = diagnosticText[s.code] || [s.code, publicText(s.message)]
      return <tr key={s.code}><td>{name}</td><td>{note}</td><td>{fmt(s.count)}</td><td>{fmt(s.symbols)} 檔</td></tr> })}</tbody></table></div>
    : <p className="small-note">沒有未成交或診斷紀錄。</p>}
    {summary.length > 0 && <details className="backtest-diagnostic-list" onToggle={e => setOpen(e.currentTarget.open)}><summary>逐筆明細</summary>
      {open && <><div className="table-scroll"><table className="backtest-trips"><thead><tr><th>日期</th><th>股票</th><th>情況</th><th>說明</th></tr></thead>
        <tbody>{rows.data?.items?.map((r: Row, i: number) => <tr key={i}><td>{day(r.key)}</td><td>{stock(r.symbol, r.key)}</td>
          <td>{diagnosticText[r.code]?.[0] || r.code}</td><td>{publicText(r.message)}</td></tr>)}</tbody></table></div>
        <div className="pagination"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><span>第{page}頁</span>
          <button disabled={!rows.data?.has_more} onClick={() => setPage(page + 1)}>下一頁</button></div></>}
    </details>}</>
}
