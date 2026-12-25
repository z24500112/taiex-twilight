import { useMemo, useState, type ReactNode } from 'react'
import { fmt, pct, type Row } from '../api'
import { useResource } from './DataHooks'
import { Term } from './Glossary'
import { comparison, describe, operandText } from '../conditions'
import { band, bandNames, coveredBy, defaultSettings, groupRows, ownRows, rateText, rowStats, settingsError, targetMarks, termRows,
  type AnalysisRow, type AnalysisSettings, type ConditionData, type OwnRow, type RowStats } from '../condition-analysis'
import './ConditionAnalysis.css'

/** The trades a row, or a part of its distribution, is about. */
export type Focus = { label: string; trips: Set<number>; opens: Set<number> }
const signed = (v: number | null, digits = 2) => v == null ? '—' : (v > 0 ? '+' : '') + (v * 100).toFixed(digits) + '%'
const tint = (v: number | null) => v == null || v === 0 ? '' : v > 0 ? 'up' : 'down'
/** 平均單日報酬, or that it has none. */
export const perDayText = (v: number | null) => v == null ? '無法計算' : `${signed(v, 3)}／天`

function read<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v ?? fallback } catch { return fallback }
}
const keep = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)) } catch { /* this visit only */ } }
const settingsKey = 'condition-analysis'
export function savedSettings(): AnalysisSettings {
  const s = { ...defaultSettings, ...read<Partial<AnalysisSettings>>(settingsKey, {}) }
  return settingsError(s) ? defaultSettings : s
}

/** A percentage typed in; kept once it makes sense. */
function PercentField({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => string }) {
  const [text, setText] = useState(String(Number((value * 100).toPrecision(8)))), [error, setError] = useState('')
  return <label>{label}<span><input type="number" step="any" value={text} aria-invalid={!!error} onChange={e => { setText(e.target.value); setError(onChange(e.target.value.trim() === '' ? NaN : Number(e.target.value) / 100)) }} />%</span>
    {error && <small role="alert">{error}</small>}</label>
}

/** How the closed trades of a row spread, from the worst returns to the best. */
export function Distribution({ stats, onPick }: { stats: RowStats; onPick?: (band: number) => void }) {
  if (!stats.closed) return <span className="small-note">尚無已完成結果</span>
  return <div className="condition-bands"><div className="condition-bar">{stats.bands.map((n, i) => n > 0 && <button key={i} type="button" className={'band-' + i} style={{ flexGrow: n }}
    title={`${bandNames[i]}：${n} 筆，${pct(n / stats.closed)}`} aria-label={`${bandNames[i]} ${n} 筆，占 ${pct(n / stats.closed)}，${onPick ? '查看這些交易' : ''}`} disabled={!onPick} onClick={() => onPick?.(i)} />)}</div>
    <small>{stats.bands.map((n, i) => n > 0 && <span key={i}><i className={'band-' + i} />{(n / stats.closed * 100).toFixed(n === stats.closed ? 0 : 1)}%</span>)}</small></div>
}

type SortKey = 'winRate' | 'perDay' | 'average' | 'closed'
type Board = { id: 'terms' | 'groups'; title: string; rows: (AnalysisRow & { index?: number })[] }

export function ConditionAnalysis({ id, a, onFocus }: { id: number; a: Row; onFocus: (focus: Focus) => void }) {
  const data = useResource<ConditionData>(`/backtests/${id}/conditions`), catalog = useResource('/rule-fields')
  const [settings, setSettings] = useState(savedSettings)
  const ownKey = `${settingsKey}-rows-${id}`
  const [own, setOwn_] = useState<OwnRow[]>(() => { const v = read<OwnRow[]>(ownKey, []); return Array.isArray(v) ? v : [] })
  const setOwn = (next: OwnRow[]) => { setOwn_(next); keep(ownKey, next) }
  const [tab, setTab] = useState<Board['id']>('terms'), [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'winRate', desc: true })
  const [picked, setPicked] = useState<string[]>([])
  const fields: Row[] = catalog.data?.items || []
  const d = data.data, trips = a.round_trips as any[]

  const boards = useMemo<Board[]>(() => {
    if (!d) return []
    const terms = termRows(d), groups = groupRows(d), mine = ownRows(d, own, [...terms, ...groups])
    return [{ id: 'terms', title: '單一條件', rows: [...terms, ...mine.filter(r => r.kind === 'threshold')] },
      { id: 'groups', title: '條件組合', rows: [...groups, ...mine.filter(r => r.kind === 'group')] }]
  }, [d, own])
  const board = boards.find(b => b.id === tab)
  const lines = useMemo(() => {
    if (!d || !board) return []
    const stats = board.rows.map(r => rowStats(r, d.entries, trips, settings)), marks = targetMarks(stats, settings.target), covered = coveredBy(board.rows)
    return board.rows.map((row, i) => ({ row, stats: stats[i], mark: marks[i], covered: covered[i].map(j => board.rows[j]) }))
      .sort((x, y) => { const p = x.stats[sort.key], q = y.stats[sort.key]; return p == null ? (q == null ? 0 : 1) : q == null ? -1 : sort.desc ? q - p : p - q })
  }, [d, board, trips, settings, sort])

  const text = (r: AnalysisRow) => r.name ? `${r.name}（完整進場條件）` : describe(r.condition, fields as any)
  const change = (part: Partial<AnalysisSettings>) => { const next = { ...settings, ...part }, error = settingsError(next); if (!error) { setSettings(next); keep(settingsKey, next) } return error }
  const goal = Number((settings.target * 100).toPrecision(8)) + '%'
  if (data.error || catalog.error) return <section className="condition-analysis"><h3>條件分析</h3><p className="notice error">{data.error || catalog.error}</p></section>
  if (!d || !catalog.data) return <section className="condition-analysis"><h3>條件分析</h3><p role="status">載入條件分析…</p></section>
  if (!d.entries.length) return <section className="condition-analysis"><h3>條件分析</h3><p className="small-note">無進場紀錄。</p></section>
  const head = (key: SortKey, label: string, note: string) => <th aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
    <button type="button" className="sort-button" title={note} onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : true })}>{label}{sort.key === key ? (sort.desc ? ' ▼' : ' ▲') : ''}</button></th>
  const pick = (label: string, stats: RowStats, part?: number) => onFocus({ label: part == null ? label : `${label} · ${bandNames[part]}`, opens: new Set(part == null ? stats.opens : []),
    trips: new Set(part == null ? stats.trips : stats.trips.filter(i => band(trips[i], settings) === part)) })
  const removeOwn = (index: number) => {
    // A combination made of the row goes with it; the others keep their places.
    const gone = new Set([index]); own.forEach((o, i) => { if (o.kind === 'group' && o.members.includes('o' + index)) gone.add(i) })
    const place = (k: string) => k.startsWith('o') ? 'o' + (Number(k.slice(1)) - [...gone].filter(g => g < Number(k.slice(1))).length) : k
    setPicked([]); setOwn(own.filter((_, i) => !gone.has(i)).map(o => o.kind === 'group' ? { ...o, members: o.members.map(place) } : o))
  }
  return <section className="condition-analysis" aria-label="條件分析">
    <header><div><h3>條件分析</h3>
      <p className="small-note">統計這次回測的進場紀錄中，各條件在進場訊號日成立時的結果。這不是單一指標用在全市場的勝率，條件之間也可能互相重疊。</p></div>
      <div className="condition-settings">
        <PercentField label="勝率目標" value={settings.target} onChange={target => change({ target })} />
        <PercentField label="大幅虧損 ≤" value={settings.low} onChange={low => change({ low })} />
        <PercentField label="高報酬 ≥" value={settings.high} onChange={high => change({ high })} />
      </div></header>
    <div className="research-tabs" role="tablist" aria-label="條件分析榜">{boards.map(b => <button key={b.id} type="button" role="tab" aria-selected={tab === b.id} className={tab === b.id ? 'active' : ''}
      onClick={() => setTab(b.id)}>{b.title}（{b.rows.length}）</button>)}</div>
    <p className="condition-legend" aria-hidden>{bandNames.map((n, i) => <span key={n}><i className={'band-' + i} />{n}</span>)}</p>
    <div className="table-scroll"><table className="condition-table"><thead><tr><th aria-label="選取" /><th>{tab === 'terms' ? '條件' : '組合'}</th>
      {head('closed', '已有結果', '符合這個條件而且已經賣出的進場紀錄；兩平也算')}{head('winRate', '勝率', '獲利筆數 ÷ 已有結果筆數；庫存不算')}
      {head('perDay', '平均單日報酬', '交易報酬率加總 ÷ 持有天數加總，不是帳戶的每日報酬')}{head('average', '平均／中位數報酬', '每筆交易報酬率')}
      <th>報酬加總</th><th>平均持有</th><th>報酬分布</th></tr></thead>
      <tbody>{lines.map(({ row, stats, mark, covered }) => { const name = text(row)
        return <tr key={row.key} className={mark === 'reached' ? 'reached' : ''}>
          <td><input type="checkbox" aria-label={`選取 ${name}`} checked={picked.includes(row.key)} disabled={row.own && row.condition.op === 'and' || row.own && row.condition.op === 'or'}
            onChange={e => setPicked(e.target.checked ? [...picked, row.key] : picked.filter(k => k !== row.key))} /></td>
          <td className="condition-name"><button type="button" className="link-button" disabled={!stats.trips.length && !stats.opens.length} onClick={() => pick(name, stats)}>{name}</button>
            {row.name && <small>{describe(row.condition, fields as any)}</small>}
            {row.own && <small><em>自訂</em><button type="button" className="link-button" onClick={() => removeOwn(row.index!)}>移除</button></small>}
            {stats.always && <small className="condition-note">每筆都符合，無法比較</small>}
            {covered.length > 0 && <small className="condition-note">成立時必定也符合：{covered.map(text).join('、')}</small>}
            {row.alone && <small>僅此組成立 {fmt(stats.alone)} 筆</small>}</td>
          <td>{fmt(stats.closed)} 筆<Counts stats={stats} /></td>
          <td><b className="condition-rate">{rateText(stats.winRate, settings.target)}</b>{stats.closed > 0 && <small>{fmt(stats.wins)} 勝{stats.flats > 0 && ` · ${fmt(stats.flats)} 兩平`}</small>}
            {mark === 'reached' ? <small className="condition-mark reached">達標 {goal}</small> : mark === 'best' ? <small className="condition-mark">本榜最高，未達 {goal}</small> : null}</td>
          <td className={tint(stats.perDay)}>{stats.closed ? perDayText(stats.perDay) : '—'}</td>
          <td><span className={tint(stats.average)}>{signed(stats.average)}</span>／<span className={tint(stats.median)}>{signed(stats.median)}</span></td>
          <td className={tint(stats.sum)}>{signed(stats.sum)}</td><td>{stats.averageDays == null ? '—' : `${fmt(stats.averageDays, 1)} 天`}</td>
          <td><Distribution stats={stats} onPick={b => pick(name, stats, b)} /></td></tr> })}</tbody></table></div>
    <div className="condition-own">
      <OwnThreshold operands={d.operands} fields={fields} onAdd={o => { setOwn([...own, o]); setTab('terms') }} />
      <div><h4>自選組合</h4><p className="small-note">在上面的榜勾選兩個以上，組成新的組合列。</p>
        <button type="button" disabled={picked.length < 2} onClick={() => { setOwn([...own, { kind: 'group', op: 'and', members: picked }]); setPicked([]); setTab('groups') }}>全部符合（{picked.length}）</button>
        <button type="button" disabled={picked.length < 2} onClick={() => { setOwn([...own, { kind: 'group', op: 'or', members: picked }]); setPicked([]); setTab('groups') }}>任一符合（{picked.length}）</button></div>
    </div>
    <p className="small-note">點條件名稱或分布的一段，下方「回測明細」只列出那些交易。「未判斷」表示那筆進場依另一套條件，沒有讀取這個條件需要的資料。這是回測研究，不是個人化的投資建議，我也不是持牌的投資顧問。</p>
  </section>
}

function Counts({ stats }: { stats: RowStats }) {
  const parts: ReactNode[] = [`進場 ${fmt(stats.entries)}`]
  if (stats.open) parts.push(`庫存 ${fmt(stats.open)}`)
  if (stats.missing) parts.push(`資料不足 ${fmt(stats.missing)}`)
  if (stats.excluded) parts.push(`損益或天數不足 ${fmt(stats.excluded)}`)
  if (stats.notJudged) parts.push(`未判斷 ${fmt(stats.notJudged)}`)
  return <small>{parts.join(' · ')}</small>
}

/** A threshold of the member's own on a number the strategy read. */
function OwnThreshold({ operands, fields, onAdd }: { operands: ConditionData['operands']; fields: Row[]; onAdd: (o: OwnRow) => void }) {
  const numbers = operands.map((o, i) => ({ i, o: o.operand })).filter(({ o }) => !['布林值', '分類'].includes(fields.find(f => f.id === o.field)?.unit))
  const [operand, setOperand] = useState(numbers[0]?.i ?? -1), [op, setOp] = useState('gte'), [value, setValue] = useState('')
  const chosen = numbers.find(n => n.i === operand), percent = fields.find(f => f.id === chosen?.o.field)?.unit === '小數比例'
  if (!numbers.length) return <div><h4>自訂門檻</h4><p className="small-note">這個策略的進場條件沒有讀取數值欄位。</p></div>
  const number = value.trim() === '' ? NaN : Number(value) / (percent ? 100 : 1)
  return <form onSubmit={e => { e.preventDefault(); if (Number.isFinite(number)) { onAdd({ kind: 'threshold', operand, op, value: number }); setValue('') } }}>
    <h4>自訂門檻</h4><p className="small-note">只能用這個策略進場條件讀過的欄位；其他欄位在這次回測沒有存值。</p>
    <select aria-label="欄位" value={operand} onChange={e => setOperand(Number(e.target.value))}>{numbers.map(({ i, o }) => <option key={i} value={i}>{operandText(o, fields as any)}</option>)}</select>
    <select aria-label="比較" value={op} onChange={e => setOp(e.target.value)}>{['gt', 'gte', 'lt', 'lte'].map(k => <option key={k} value={k}>{comparison[k]}</option>)}</select>
    <span><input aria-label="門檻" type="number" step="any" value={value} onChange={e => setValue(e.target.value)} />{percent && '%'}</span>
    <button disabled={!Number.isFinite(number)}>加入</button></form>
}

/** 進場／已有結果／庫存 and 平均單日報酬 of a whole backtest. */
export function overall(a: Row | undefined) {
  if (!a) return null
  const trips = a.round_trips || [], open = a.open_positions?.length || 0
  const entries = trips.map((_: Row, i: number) => ({ symbol: '', entry: '', set: 0, trip: i, open: -1, terms: '', groups: '', values: [] }))
  const s = rowStats({ judge: () => '1' }, entries, trips, defaultSettings)
  return { entries: trips.length + open, closed: s.closed, open, perDay: s.perDay, sum: s.sum, days: s.days }
}
export function OverallMetrics({ a }: { a: Row | undefined }) {
  const s = overall(a)
  if (!s) return null
  return <><div className="backtest-metric"><Term term="進場筆數" description="有實際買進就算一筆；加碼併入原本那一筆。已有結果是已經賣出的，庫存不算勝率。" /><strong>{fmt(s.entries)} 筆</strong><small>已有結果 {fmt(s.closed)} · 庫存 {fmt(s.open)}</small></div>
    <div className="backtest-metric"><Term term="平均單日報酬" description="已完成交易的報酬率加總 ÷ 持有天數加總。沒有按投入金額加權，不是帳戶的每日報酬。" />
      <strong className={tint(s.perDay)}>{s.closed ? perDayText(s.perDay) : '尚無結果'}</strong>{s.closed > 0 && <small>報酬加總 {signed(s.sum)} ÷ {fmt(s.days)} 天</small>}</div></>
}
