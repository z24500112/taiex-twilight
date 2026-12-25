import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, fmt, pct, type Row } from '../api'
import { useResource } from './DataHooks'
import { useConfirm } from './ConfirmDialog'
import { jobStateText } from './JobFill'
import { BacktestComments, BacktestShare, VersionSettings } from './BacktestSharing'
import { sharedTime } from './SharedItems'
import { Distribution, overall, perDayText, savedSettings } from './ConditionAnalysis'
import { rateText, rowStats, targetMarks } from '../condition-analysis'
import { kindLabel, ruleAverages } from '../strategy-rules'
import { ReportBar } from './ReportBar'
import './ConditionAnalysis.css'
import './BacktestReport.css'

// 組合比較報告: a strategy's combinations backtested over one period are one
// report with a result for each (user, 2026-12-25: 「對使用者而言他是一份測試報告
// 但裡面有18個結果可以讓使用者做策略的比較」): the settings they share, their
// results beside each other, what each rule gave on average, and the
// combination picked in full.

const types: Row = { intraday: '當沖', short: '短線', swing: '波段' }
const tint = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
const signed = (v: unknown) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + pct(v)

/** How far a comparison is, in a word: r is its row (batchRow). */
export function batchState(r: Row): string {
  if (!r.completed) return r.cancelled ? '停止中' : `執行中 ${fmt(r.ended)}／${fmt(r.total)}`
  return r.done === r.total ? '已完成' : r.cancelled ? `已停止，完成 ${fmt(r.done)}／${fmt(r.total)}` : `完成 ${fmt(r.done)}／${fmt(r.total)}`
}
/** The combination that returned the most, in a word. */
export const batchBest = (r: Row) => r.best ? `總報酬最高 ${signed(r.best.performance?.total_return)}：${r.best.name}` : ''

/** Stops a comparison's combinations not begun yet, once asked. */
export function useStopBatch(after: () => void): [(id: number) => Promise<void>, ReactNode] {
  const [ask, dialog] = useConfirm()
  return [async id => {
    if (!await ask({ title: '停止後面的組合？', message: '執行中的這一個會跑完，後面的組合不會再執行；已經完成的結果會保留。', confirm: '停止', danger: true })) return
    await api(`/backtest-batches/${id}`, { method: 'DELETE' }); after()
  }, dialog]
}

type Line = { i: Row; o: ReturnType<typeof overall>; stats: ReturnType<typeof rowStats> | undefined | null }
type SortKey = 'place' | 'closed' | 'win' | 'day' | 'total' | 'drawdown'
const sortValue: Record<SortKey, (x: Line) => number | null | undefined> = {
  place: x => -x.i.place, closed: x => x.o?.closed, win: x => x.stats?.winRate, day: x => x.o?.closed ? x.o.perDay : null,
  total: x => x.i.performance?.total_return, drawdown: x => x.i.performance?.max_drawdown,
}

function Results({ report, picked, onPick }: { report: Row; picked: number; onPick: (run: number) => void }) {
  const items: Row[] = report.items || [], [found, setFound] = useState<Record<number, Row>>({}), settings = useMemo(savedSettings, [report.batch])
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'place', desc: true })
  const ended = items.filter(i => i.run && i.performance).map(i => i.run as number)
  useEffect(() => {
    let live = true
    for (const run of ended) if (!found[run]) api<Row>(`/backtests/${run}/analysis`).then(a => { if (live) setFound(f => ({ ...f, [run]: a })) }).catch(() => {})
    return () => { live = false }
  }, [ended.join(',')])
  const lines: Line[] = items.map(i => { const a = found[i.run], o = overall(a)
    const stats = a && rowStats({ judge: () => '1' }, a.round_trips.map((_: Row, n: number) => ({ symbol: '', entry: '', set: 0, trip: n, open: -1, terms: '', groups: '', values: [] })), a.round_trips, settings)
    return { i, o, stats } })
  // Only whole backtests are ranked: one that stopped early is another span.
  const marks = targetMarks(lines.map(x => ({ winRate: x.i.state === 'completed' ? x.stats?.winRate ?? null : null })), settings.target), goal = Number((settings.target * 100).toPrecision(8)) + '%'
  const marked = new Map(lines.map((x, n) => [x.i.place, marks[n]]))
  const value = sortValue[sort.key]
  const shown = [...lines].sort((a, b) => { const x = value(a), y = value(b); return x == null ? (y == null ? a.i.place - b.i.place : 1) : y == null ? -1 : (sort.desc ? y - x : x - y) || a.i.place - b.i.place })
  const head = (key: SortKey, label: string) => <th aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
    <button type="button" className="sort-button" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : true })}>{label}{sort.key === key && key !== 'place' ? (sort.desc ? ' ▼' : ' ▲') : ''}</button></th>
  return <div className="table-scroll condition-analysis report-results"><table className="condition-table">
    <thead><tr>{head('place', '組合')}{head('win', '勝率')}{head('total', '總報酬')}{head('drawdown', '最大回落')}{head('day', '平均單日報酬')}{head('closed', '已有結果')}<th>報酬分布</th></tr></thead>
    <tbody>{shown.map(({ i, o, stats }) => { const mark = marked.get(i.place), ok = i.state === 'completed'
      return <tr key={i.place} className={mark === 'reached' ? 'reached' : ''} aria-current={i.run && i.run === picked ? 'true' : undefined}>
        <td className="condition-name">{i.run ? <button type="button" className="link-button" onClick={() => onPick(i.run)}>{i.name}</button> : i.name}
          {!ok && <small className="report-state">{i.run ? jobStateText({ state: i.state, message: i.message } as any) : report.completed || report.cancelled ? '沒有執行' : '等待前面的組合'}{i.state === 'running' && i.total > 0 && ` ${fmt(i.done)}／${fmt(i.total)}`}</small>}</td>
        <td><b className="condition-rate">{rateText(stats?.winRate ?? null, settings.target)}</b>{mark === 'reached' ? <small className="condition-mark reached">達標 {goal}</small> : mark === 'best' ? <small className="condition-mark">最高，未達 {goal}</small> : null}</td>
        <td className={tint(i.performance?.total_return)}><b>{signed(i.performance?.total_return)}</b></td><td className="down">{i.performance ? pct(i.performance.max_drawdown) : '—'}</td>
        <td className={tint(o?.perDay)}>{o?.closed ? perDayText(o.perDay) : '—'}</td>
        <td>{o ? <>{fmt(o.closed)} 筆{o.open > 0 && <small>庫存 {fmt(o.open)}</small>}</> : '—'}</td>
        <td>{stats ? <Distribution stats={stats} /> : '—'}</td></tr> })}</tbody></table></div>
}

/** What each rule gave, on average of the combinations that use it. */
function Rules({ items }: { items: Row[] }) {
  const kinds = useMemo(() => ruleAverages(items as any), [items])
  if (!kinds.length) return null
  return <details className="report-rules" open><summary><b>各規則的平均表現</b><span>同一個規則在不同組合裡的平均，看哪個規則比較有幫助</span></summary>
    <div className="table-scroll"><table className="backtest-compact"><thead><tr><th>規則</th><th>平均總報酬</th><th>平均勝率</th><th>平均最大回落</th><th>賺錢／使用的組合</th></tr></thead>
      {kinds.map(k => <tbody key={k.kind}><tr className="report-kind"><th colSpan={5} scope="rowgroup">{kindLabel(k.kind)}</th></tr>
        {k.rules.map(r => <tr key={r.key}><td>{r.name}</td><td className={tint(r.total)}>{signed(r.total)}</td><td>{r.win == null ? '—' : pct(r.win)}</td><td className="down">{pct(r.drawdown)}</td><td>{fmt(r.won)}／{fmt(r.count)}</td></tr>)}</tbody>)}</table></div>
    <p className="small-note">每個規則只出現在少數幾組，平均容易被單一組合拉高或拉低；請和上面的個別結果一起看。</p></details>
}

export function BatchReport({ id, pick, compared, onBack, onPick, onShared, onStrategy, result }: {
  id: number; pick: number; compared: ReactNode; onBack: () => void; onPick: (run: number) => void; onShared: () => void; onStrategy: (id: number, combos: boolean) => void
  /** The combination's backtest in full; led to when it was just picked. */
  result: (run: number, led: boolean) => ReactNode }) {
  const [running, setRunning] = useState(false), report = useResource<Row>(`/backtest-batches/${id}`, running ? 8000 : 0), catalog = useResource('/rule-fields')
  const d = report.data, items: Row[] = d?.items || []
  useEffect(() => setRunning(!!d && !d.completed), [d?.completed])
  const [stop, dialog] = useStopBatch(() => void report.reload())
  const table = useRef<HTMLHeadingElement>(null)
  if (report.error && !d) return <><ReportBar title="組合比較報告" onBack={onBack} /><p className="notice error" role="alert">{report.error}</p></>
  if (!d) return <><ReportBar title="組合比較報告" onBack={onBack} /><section className="panel"><p className="panel-body" role="status">載入組合比較報告…</p></section></>
  const runs = items.filter(i => i.run), at = runs.findIndex(i => i.run === pick)
  const step = (by: number, label: string) => <button type="button" className="report-step" disabled={at < 0 || !runs[at + by]} onClick={() => onPick(runs[at + by].run)}>{label}</button>
  const choose = <select aria-label="查看組合" value={pick || 0} onChange={e => onPick(Number(e.target.value))}><option value={0} disabled>請選擇組合</option>{runs.map(i => <option key={i.run} value={i.run}>{i.name}</option>)}</select>
  return <><ReportBar title={d.name} sub={`${fmt(d.total)} 個組合 · ${d.start}～${d.end}`} onBack={onBack}>{(pick > 0 || compared) && <>
      {pick > 0 && <>{step(-1, '上一組')}{choose}{step(1, '下一組')}<button type="button" onClick={() => table.current?.scrollIntoView({ block: 'start' })}>比較表</button></>}{compared}</>}</ReportBar>
    <section className="panel backtest-result backtest-report" aria-label={`組合比較報告 #${id}`}>
    <header className="backtest-head"><div>
      <h2>{d.name}{d.strategy_deleted && <small className="quiet-label">（策略已刪除）</small>}</h2>
      <p className="backtest-meta"><span className="refine-tag">組合比較報告</span><span>{types[d.type] || ''}</span><span>{d.start}～{d.end}</span><span>{fmt(d.total)} 個組合</span>
        <span className={`backtest-state ${d.completed && d.done === d.total ? 'ok' : d.completed ? 'warn' : ''}`}>{batchState(d)}</span></p>
      {!d.mine && <p className="backtest-owner">{d.shared_at ? '分享者' : '建立者'}：<b>{d.owner}</b>{d.shared_at ? <> · 分享於 {sharedTime(d.shared_at)}</> : <> · 未分享，系統管理員檢視</>}</p>}
      {d.best && <p className="small-note">{batchBest(d)}</p>}
    </div>
      <div className="backtest-actions">{d.mine && !d.completed && !d.cancelled && <button type="button" onClick={() => void stop(id)}>停止後面的組合</button>}
        {d.strategy && <button type="button" onClick={() => onStrategy(d.strategy, true)}>修改規則組合</button>}</div></header>
    {d.mine && <BacktestShare path={`/backtest-batches/${id}`} d={d} report onChanged={() => { void report.reload(); onShared() }} />}
    <details className="backtest-version"><summary><b>共用設定</b><span>股票池、排序、資金與成本，每個組合都相同</span></summary>
      <div className="backtest-version-body"><VersionSettings v={d.definition || {}} fields={catalog.data?.items || []} /></div></details>
    <h3 ref={table} className="report-results-head">組合比較</h3>
    <p className="small-note">點組合名稱，下方會顯示它的完整回測結果；點欄位標題可以排序。</p>
    <Results report={d} picked={pick} onPick={onPick} />
    <Rules items={items} />
    {runs.length > 0 && <div className="report-pick"><h3>組合明細</h3>{pick ? <p className="small-note">用上方固定列可以切換組合，或跳回比較表。</p> : <label>查看{choose}</label>}</div>}
    {pick > 0 && result(pick, true)}
    {d.thread && <BacktestComments id={d.thread} d={d} />}
    <p className="small-note">勝率目標與報酬分布的門檻和「條件分析」用同一組設定。這是回測研究，不是個人化的投資建議，我也不是持牌的投資顧問。</p>
    {dialog}
  </section></>
}
