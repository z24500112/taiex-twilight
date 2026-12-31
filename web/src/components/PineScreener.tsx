import { useEffect, useMemo, useRef, useState } from 'react'
import { api, post, today } from '../api'
import { useResource } from './DataHooks'
import {
  defaultColumns, filterLabel, filterTemplates, formatScreenValue, percentRangeLabel, percentRanges, priceNames,
  screenColumns, screenCSV, screenOperators, screenRows, screenTimeframes, sortScreenRows, taiwan50,
  type ScreenColumn, type ScreenFilter, type ScreenOperand, type ScreenOperator, type ScreenRow,
} from '../pine-screener'
import { PineScanHistory } from './PineScanHistory'
import { ScreeningWatchDialog } from './ScreeningWatchDialog'
import './PineScreener.css'

type Script = { id: number; name: string; import_path: string; updated_at: string }
type Run = { id: number; date: string; pine: { script_id: number; name: string; timeframe: string; inputs?: Record<string, unknown> }
  state: string; done: number; total: number; message?: string; completed_at?: string }
type InputDef = { key: string; title?: string; type: string; defval?: unknown; options?: unknown[] }
type Scope = 'tw50' | 'twse' | 'tpex' | 'listed' | 'watch' | 'symbols'
const scopes: [Scope, string][] = [['tw50', '台灣 50'], ['listed', '上市＋上櫃'], ['twse', '上市'], ['tpex', '上櫃'], ['watch', '我的自選股'], ['symbols', '指定代號']]
// TradingView's Pine Screener uses the default of these inputs.
const fixedInputs = new Set(['timeframe', 'symbol', 'time'])
const saved = (): Partial<{ script: number; timeframe: string; scope: Scope; symbols: string; etf: boolean }> => {
  try { return JSON.parse(localStorage.getItem('pine-screener') || '{}') } catch { return {} }
}

function definition(scope: Scope, symbols: string, etf: boolean) {
  const all = ['twse', 'tpex', 'emerging']
  switch (scope) {
    case 'tw50': return { markets: ['twse'], symbols: taiwan50.symbols, include_etf: false, watch_only: false }
    case 'twse': return { markets: ['twse'], symbols: [], include_etf: etf, watch_only: false }
    case 'tpex': return { markets: ['tpex'], symbols: [], include_etf: etf, watch_only: false }
    case 'listed': return { markets: ['twse', 'tpex'], symbols: [], include_etf: etf, watch_only: false }
    case 'watch': return { markets: all, symbols: [], include_etf: true, watch_only: true }
    case 'symbols': return { markets: all, symbols: symbols.split(/[,，\s]+/).filter(Boolean), include_etf: true, watch_only: false }
  }
}

/** TradingView's Pine Screener on the site's data: one of the member's v6
 *  indicators on a scope of Taiwan stocks, its outputs on the last bar as
 *  columns, and filters on them. */
export default function PineScreener({ openStock }: { openStock: (symbol: string, date: string) => void }) {
  const initial = useMemo(saved, [])
  const scripts = useResource<{ items: Script[] }>('/pine-scripts')
  const indicators = (scripts.data?.items ?? []).filter(script => !script.import_path)
  const [script, setScript] = useState(initial.script ?? 0)
  const [timeframe, setTimeframe] = useState(initial.timeframe ?? '1D')
  const [scope, setScope] = useState<Scope>(initial.scope ?? 'tw50')
  const [symbols, setSymbols] = useState(initial.symbols ?? '')
  const [etf, setEtf] = useState(initial.etf ?? false)
  const [date, setDate] = useState('')
  const [inputs, setInputs] = useState<Record<string, unknown>>({})
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [runId, setRunId] = useState(0)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [watchOpen, setWatchOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const runs = useResource<{ items: (Omit<Run, 'pine'> & { name: string; timeframe: string })[] }>('/pine-screening-runs')
  useEffect(() => { if (!runId && runs.data?.items[0]) setRunId(runs.data.items[0].id) }, [runs.data, runId])
  useEffect(() => { if (!script && indicators[0]) setScript(indicators[0].id) }, [indicators, script])
  useEffect(() => { localStorage.setItem('pine-screener', JSON.stringify({ script, timeframe, scope, symbols, etf })) }, [script, timeframe, scope, symbols, etf])
  useEffect(() => setInputs({}), [script])

  // Progress is read often while a scan runs, and rarely once it is done.
  const [settledRun, setSettledRun] = useState(0)
  const progress = useResource<Run>(runId ? '/screening-runs/' + runId : null, runId === settledRun ? 30000 : 2500)
  const running = !!progress.data && !['completed', 'completed_with_errors', 'failed', 'needs_input', 'paused'].includes(progress.data.state)
  useEffect(() => { if (progress.data && !running) setSettledRun(runId) }, [progress.data, running, runId])
  const finished = progress.data?.state === 'completed'
  const result = useResource<{ run: Run; items: ScreenRow[] }>(runId && progress.data && !running ? '/pine-screening-runs/' + runId : null, 0, String(progress.data?.state))
  const rows = result.data?.run.id === runId ? result.data.items : []
  const run = result.data?.run
  const { columns, alerts } = useMemo(() => screenColumns(rows), [rows])
  const [shown, setShown] = useState<string[]>([])
  const [filters, setFilters] = useState<ScreenFilter[]>([])
  const [sort, setSort] = useState<{ column: string | null; descending: boolean }>({ column: null, descending: true })
  const signature = columns.map(c => c.id + c.title).join('|') + alerts.join('|')
  useEffect(() => { setShown(defaultColumns(columns)); setFilters(current => current.filter(f => f.kind === 'alert' ? alerts.includes(f.alert) : columns.some(c => c.id === f.plot))) }, [signature]) // eslint-disable-line react-hooks/exhaustive-deps
  const visible = shown.map(id => columns.find(c => c.id === id)).filter((c): c is ScreenColumn => !!c)
  const passing = useMemo(() => sortScreenRows(screenRows(rows, filters), sort.column, sort.descending), [rows, filters, sort])
  // A row whose script failed passes no filter on its own merits: it is never added to a watchlist.
  const passingSymbols = useMemo(() => passing.filter(row => row.status === 'matched').map(row => row.symbol), [passing])
  const changed = !!run && (run.pine.script_id !== script || run.pine.timeframe !== timeframe ||
    JSON.stringify(run.pine.inputs ?? {}) !== JSON.stringify(inputs))

  async function scan() {
    if (!script || busy) return
    setBusy(true); setMessage('')
    try {
      const body = { ...(date && { date }), definition: { ...definition(scope, symbols, etf), pine: { script_id: script, timeframe, bars: 500, inputs } } }
      const created = await post('/screening-runs', body)
      setRunId(created.id)
      void runs.reload()
    } catch (e) { setMessage((e as Error).message) }
    finally { setBusy(false) }
  }
  // The scan shown may be among the deleted ones: the newest left takes its place.
  function gone(scans: number[]) {
    void runs.reload().then(() => setRunId(current => scans.includes(current) ? 0 : current))
  }
  function exportCSV() {
    const blob = new Blob([screenCSV(passing, visible)], { type: 'text/csv;charset=utf-8' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `pine-screener-${run?.date ?? today()}-${run?.pine.name ?? ''}.csv`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const templates = filterTemplates(columns, alerts)
  const pills = [...templates.plots, ...filters.flatMap(f => f.kind === 'plot' && !templates.plots.includes(f.plot) ? [f.plot] : [])]
  const minuteFrame = /^\d+$/.test(timeframe)

  return <section className="pine-screener panel" aria-label="Pine 選股器">
    <div className="pine-screener-bar">
      <label>範圍<select value={scope} onChange={e => setScope(e.target.value as Scope)}>
        {scopes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      {scope === 'symbols' && <label>代號<input value={symbols} placeholder="2330, 2317" onChange={e => setSymbols(e.target.value)} /></label>}
      {['twse', 'tpex', 'listed'].includes(scope) && <label className="pine-screener-check"><input type="checkbox" checked={etf} onChange={e => setEtf(e.target.checked)} />包含 ETF</label>}
      <label>指標<select value={script} onChange={e => setScript(Number(e.target.value))}>
        {!indicators.length && <option value={0}>腳本庫沒有指標</option>}
        {indicators.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>週期<select value={timeframe} onChange={e => setTimeframe(e.target.value)}>
        {screenTimeframes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <button type="button" aria-haspopup="dialog" disabled={!script} onClick={() => setSettingsOpen(true)}>參數設定</button>
      <label>分析日期（空白為最新交易日）<input type="date" value={date} max={today()} onChange={e => setDate(e.target.value)} /></label>
      <button className="primary" disabled={!script || busy || running} onClick={scan}>{running ? '掃描中…' : '掃描'}</button>
    </div>
    <p className="small-note">每檔計算最近 500 根 K 棒，讀最後一根的輸出{scope === 'tw50' && `；台灣 50 成分股依 TradingView 在 ${taiwan50.asOf} 的清單`}{minuteFrame && '；分鐘 K 多數股票只有 2026 年 11 月起的盤中取樣資料，113 檔另有 3 月起的官方分鐘 K'}。</p>
    {message && <p className="notice" role="alert">{message}</p>}
    {progress.data && <div className="pine-screener-status" role="status">
      {running ? <span>掃描中 {progress.data.done}／{progress.data.total}</span>
        : finished ? <span>{run && <>「{run.pine.name}」· {screenTimeframes.find(([id]) => id === run.pine.timeframe)?.[1]} · 分析日期 {run.date} · </>}
          符合 {passing.length}／{rows.length} 檔</span>
        : <span>{progress.data.message || progress.data.state}</span>}
      {changed && finished && <span className="pine-screener-rescan">指標或參數已變更，請重新掃描</span>}
      {!!runs.data?.items.length && <label>之前的掃描<select value={runId} onChange={e => setRunId(Number(e.target.value))}>
        {runs.data.items.map(item => <option key={item.id} value={item.id}>#{item.id} {item.name} · {screenTimeframes.find(([id]) => id === item.timeframe)?.[1] ?? item.timeframe} · {item.date}</option>)}</select></label>}
      {!!runs.data?.items.length && <button type="button" aria-haspopup="dialog" onClick={() => setHistoryOpen(true)}>管理掃描紀錄</button>}
    </div>}
    {finished && rows.length > 0 && <>
      <div className="pine-screener-filters" role="group" aria-label="篩選條件">
        {pills.map(id => <FilterPill key={id} column={columns.find(c => c.id === id)!} columns={columns}
          filter={filters.find(f => f.kind === 'plot' && f.plot === id)}
          onChange={next => setFilters(current => [...current.filter(f => !(f.kind === 'plot' && f.plot === id)), ...(next ? [next] : [])])} />)}
        {templates.alerts.map(title => {
          const active = filters.some(f => f.kind === 'alert' && f.alert === title)
          return <button key={'alert:' + title} className="pine-screener-pill" aria-pressed={active}
            onClick={() => setFilters(current => active ? current.filter(f => !(f.kind === 'alert' && f.alert === title)) : [...current, { kind: 'alert', alert: title }])}>
            {active ? title + '：成立' : title}</button>
        })}
        <AddFilter columns={columns.filter(c => !pills.includes(c.id))} onAdd={id => setFilters(current => [...current,
          { kind: 'plot', plot: id, operator: 'above', operand: { kind: 'value', value: 0 } }])} />
        {filters.length > 0 && <button className="link-button" onClick={() => setFilters([])}>清除篩選</button>}
        <span className="spacer" />
        <ColumnMenu columns={columns} shown={shown} onChange={setShown} />
        <button onClick={exportCSV} disabled={!passing.length}>匯出 CSV</button>
        <button onClick={() => setWatchOpen(true)} disabled={!passingSymbols.length} aria-haspopup="dialog">加入自選群組（{passingSymbols.length} 檔）</button>
      </div>
      <div className="table-scroll"><table className="pine-screener-table">
        <thead><tr>
          <SortHeader id="symbol" label="代號" sort={sort} onSort={setSort} />
          {visible.map(column => <SortHeader key={column.id} id={column.id} label={column.title} sort={sort} onSort={setSort} numeric />)}
        </tr></thead>
        <tbody>{passing.map(row => <tr key={row.symbol}>
          <th scope="row"><button className="link-button" onClick={() => openStock(row.symbol, run?.date ?? '')}>
            <b>{row.symbol}</b> {row.name}</button>
            {row.status !== 'matched' && <span className="pine-screener-error" role="img" aria-label={'錯誤：' + row.error} title={row.error}>⚠</span>}</th>
          {visible.map(column => <td key={column.id}>{formatScreenValue(row.plots?.find(p => p.id === column.id)?.value, column)}</td>)}
        </tr>)}</tbody>
      </table></div>
      {!passing.length && <p className="small-note">沒有符合全部條件的股票。</p>}
    </>}
    {finished && !rows.length && <p className="small-note">這次掃描沒有股票。</p>}
    {watchOpen && run && <ScreeningWatchDialog source={{ run: run.id, kind: 'pine', date: run.date, count: passingSymbols.length, symbols: passingSymbols }} onClose={() => setWatchOpen(false)} />}
    {historyOpen && <PineScanHistory current={runId} onClose={() => setHistoryOpen(false)} onDeleted={gone} />}
    {settingsOpen && <InputsDialog script={script} values={inputs} onClose={() => setSettingsOpen(false)} onApply={next => { setInputs(next); setSettingsOpen(false) }} />}
  </section>
}

function SortHeader({ id, label, sort, onSort, numeric = false }: { id: string; label: string; numeric?: boolean
  sort: { column: string | null; descending: boolean }; onSort: (sort: { column: string | null; descending: boolean }) => void }) {
  const active = sort.column === id
  return <th scope="col" className={numeric ? 'numeric' : undefined} aria-sort={active ? (sort.descending ? 'descending' : 'ascending') : undefined}>
    <button className="link-button" onClick={() => onSort({ column: id, descending: active ? !sort.descending : id !== 'symbol' })}>
      {label}{active ? (sort.descending ? ' ▼' : ' ▲') : ''}</button></th>
}

/** A popover anchored under its button that closes on Escape or outside clicks. */
function usePopover() {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key) }
  }, [open])
  return { open, setOpen, box }
}

function FilterPill({ column, columns, filter, onChange }: { column: ScreenColumn; columns: ScreenColumn[]
  filter?: ScreenFilter; onChange: (filter: ScreenFilter | null) => void }) {
  const { open, setOpen, box } = usePopover()
  const current = filter?.kind === 'plot' ? filter : undefined
  const [operator, setOperator] = useState<ScreenOperator>(current?.operator ?? 'above')
  const [operand, setOperand] = useState<ScreenOperand>(current?.operand ?? { kind: 'value', value: 0 })
  const [value, setValue] = useState(String(current?.operand.kind === 'value' ? current.operand.value : 0))
  const [upper, setUpper] = useState(String(current?.upper ?? 0))
  const [range, setRange] = useState(JSON.stringify(current?.range ?? [0, 3]))
  const percent = operator === 'above_pct' || operator === 'below_pct', pair = operator === 'between' || operator === 'outside'
  const valid = operand.kind !== 'value' || value.trim() !== '' && Number.isFinite(Number(value))
  function apply() {
    const chosen: ScreenOperand = operand.kind === 'value' ? { kind: 'value', value: Number(value) } : operand
    onChange({ kind: 'plot', plot: column.id, operator, operand: chosen,
      ...(pair && { upper: Number(upper) }), ...(percent && { range: JSON.parse(range) }) })
    setOpen(false)
  }
  const operandKey = operand.kind === 'plot' ? 'plot:' + operand.id : operand.kind
  return <div className="pine-screener-pill-wrap" ref={box}>
    <button className="pine-screener-pill" aria-expanded={open} aria-pressed={!!current} onClick={() => setOpen(!open)}>
      {current ? filterLabel(current, columns) : column.title} ▾</button>
    {open && <div className="pine-screener-popover" role="dialog" aria-label={'篩選 ' + column.title}>
      <b>{column.title}</b>
      <select aria-label="條件" value={operator} onChange={e => setOperator(e.target.value as ScreenOperator)}>
        {screenOperators.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
      {percent && <select aria-label="百分比區間" value={range} onChange={e => setRange(e.target.value)}>
        {percentRanges.map(r => <option key={JSON.stringify(r)} value={JSON.stringify(r)}>{percentRangeLabel(r)}</option>)}</select>}
      <select aria-label="比較對象" value={operandKey} onChange={e => {
        const key = e.target.value
        setOperand(key === 'value' ? { kind: 'value', value: Number(value) } : key.startsWith('plot:') ? { kind: 'plot', id: key.slice(5) }
          : { kind: key as 'open' | 'high' | 'low' | 'close' })
      }}>
        <option value="value">數值</option>
        {(['close', 'high', 'low', 'open'] as const).map(kind => <option key={kind} value={kind}>{priceNames[kind]}</option>)}
        {columns.filter(c => c.id !== column.id).map(c => <option key={c.id} value={'plot:' + c.id}>{c.title}</option>)}
      </select>
      {operand.kind === 'value' && <input aria-label="數值" inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} />}
      {pair && <input aria-label="上限" inputMode="decimal" value={upper} onChange={e => setUpper(e.target.value)} />}
      <div className="pine-screener-popover-actions">
        <button className="primary" disabled={!valid} onClick={apply}>套用</button>
        {current && <button onClick={() => { onChange(null); setOpen(false) }}>清除</button>}
      </div>
    </div>}
  </div>
}

function AddFilter({ columns, onAdd }: { columns: ScreenColumn[]; onAdd: (id: string) => void }) {
  const { open, setOpen, box } = usePopover()
  if (!columns.length) return null
  return <div className="pine-screener-pill-wrap" ref={box}>
    <button className="pine-screener-pill" aria-label="加入篩選" aria-expanded={open} onClick={() => setOpen(!open)}>＋</button>
    {open && <div className="pine-screener-popover" role="menu">
      {columns.map(c => <button key={c.id} role="menuitem" onClick={() => { onAdd(c.id); setOpen(false) }}>{c.title}</button>)}</div>}
  </div>
}

function ColumnMenu({ columns, shown, onChange }: { columns: ScreenColumn[]; shown: string[]; onChange: (ids: string[]) => void }) {
  const { open, setOpen, box } = usePopover()
  return <div className="pine-screener-pill-wrap" ref={box}>
    <button aria-expanded={open} onClick={() => setOpen(!open)}>管理欄位</button>
    {open && <div className="pine-screener-popover pine-screener-columns" role="dialog" aria-label="管理欄位">
      {columns.map(c => <label key={c.id}><input type="checkbox" checked={shown.includes(c.id)}
        onChange={e => onChange(e.target.checked ? columns.filter(x => x.id === c.id || shown.includes(x.id)).map(x => x.id) : shown.filter(id => id !== c.id))} />
        {c.title}</label>)}
      <button className="link-button" onClick={() => onChange(defaultColumns(columns))}>還原預設欄位</button>
    </div>}
  </div>
}

/** The indicator's inputs, as TradingView's Pine Screener settings list them. */
function InputsDialog({ script, values, onClose, onApply }: { script: number; values: Record<string, unknown>
  onClose: () => void; onApply: (values: Record<string, unknown>) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [defs, setDefs] = useState<InputDef[] | null>(null)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState(values)
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  // The server's Pine engine compiles the script and lists its inputs, so
  // this page needs no engine of its own.
  useEffect(() => {
    let cancelled = false
    api<{ inputs: InputDef[] }>('/pine-scripts/' + script + '/inputs')
      .then(found => { if (!cancelled) setDefs(found.inputs.filter(input => input.type !== 'color')) },
        e => { if (!cancelled) setError((e as Error).message) })
    return () => { cancelled = true }
  }, [script])
  return <dialog ref={ref} className="pine-screener-inputs" aria-labelledby="pine-screener-inputs-title" onCancel={e => { e.preventDefault(); onClose() }}>
    <header><h2 id="pine-screener-inputs-title">參數設定</h2><button onClick={onClose}>關閉</button></header>
    <div className="pine-screener-inputs-body">
      {error && <p className="notice" role="alert">{error}</p>}
      {!defs && !error && <p>讀取參數中…</p>}
      {defs && !defs.length && <p>這個指標沒有參數。</p>}
      {defs?.map(input => {
        const value = draft[input.key] ?? input.defval
        const fixed = fixedInputs.has(input.type)
        const set = (next: unknown) => setDraft({ ...draft, [input.key]: next })
        return <label key={input.key}>{input.title || input.key}
          {input.type === 'bool' ? <input type="checkbox" checked={!!value} onChange={e => set(e.target.checked)} />
            : input.options?.length ? <select value={String(value)} disabled={fixed} onChange={e => set(e.target.value)}>
              {input.options.map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}</select>
            : <input value={String(value ?? '')} disabled={fixed} inputMode={input.type === 'int' || input.type === 'float' ? 'decimal' : undefined}
              onChange={e => set(input.type === 'int' || input.type === 'float' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value)} />}
          {fixed && <small>選股器使用預設值，與 TradingView 相同</small>}
        </label>
      })}
    </div>
    <footer><button onClick={() => setDraft({})}>還原預設值</button><span className="spacer" /><button onClick={onClose}>取消</button>
      <button className="primary" disabled={!defs} onClick={() => onApply(Object.fromEntries(Object.entries(draft).filter(([key, value]) =>
        defs?.find(d => d.key === key)?.defval !== value && value !== '')))}>套用</button></footer>
  </dialog>
}
