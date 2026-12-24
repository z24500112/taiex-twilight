import { useEffect, useMemo, useState } from 'react'
import { api, fmt, pct, post, type Row } from '../api'
import { useResource } from './DataHooks'
import { ConditionEditor } from './ConditionEditor'
import { useConfirm } from './ConfirmDialog'
import { useReadiness } from './DataReadiness'
import { jobStateText } from './JobFill'
import { RiskField, riskConditions, setName } from './StrategySets'
import { Distribution, overall, perDayText, savedSettings } from './ConditionAnalysis'
import { clean, conditionError, fresh, groupRoot, strategyIntradayError } from '../conditions'
import { rateText, rowStats, targetMarks } from '../condition-analysis'
import { chosenKey, comboName, expand, kindLabel, outdated, ruleKinds, ruleText, sameKey, splitSet,
  type Chosen, type Combo, type RuleBody, type RuleKind, type StrategyRule } from '../strategy-rules'
import './StrategyCombos.css'

type Data = { items: Combo[]; batches: Row[]; limit: number; batch_limit: number }
const tint = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
const signed = (v: unknown) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + pct(v)

/** A rule being written: a new one, or a change of one. */
type Draft = { id?: number; kind: RuleKind; name: string; rule: RuleBody }
const starts = Object.fromEntries(riskConditions.map(([, key, start]) => [key, start]))
function newRule(kind: RuleKind): RuleBody {
  if (kind === 'stop') return { stop_loss: .08 }
  // 續抱 and 加碼 are the member's own to decide: a blank condition to fill in.
  if (kind === 'hold' || kind === 'add') return { condition: groupRoot({ op: 'and', children: [] }) }
  return { condition: groupRoot(kind === 'exit' ? { ...fresh(), op: 'lt' } : fresh()) }
}

function RuleEditor({ draft, d, fields, riskFields, onSave, onClose }: { draft: Draft; d: Row; fields: Row[]; riskFields: Row[]; onSave: (v: Draft) => Promise<void>; onClose: () => void }) {
  const [v, setV] = useState<Draft>(() => ({ ...draft, rule: { ...draft.rule, ...(draft.rule.condition ? { condition: groupRoot(draft.rule.condition) } : {}), ...(draft.rule.take_profit_if ? { take_profit_if: groupRoot(draft.rule.take_profit_if) } : {}) } }))
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const { kind, rule } = v, allowed = kind === 'entry' || kind === 'exit' ? fields : riskFields
  const put = (part: Partial<RuleBody>) => { const next: Row = { ...rule, ...part }; for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]; setV({ ...v, rule: next }) }
  const wrong = (c: any, f: Row[]) => c ? conditionError(c, f as any) || strategyIntradayError(c, f) : ''
  const problem = !v.name.trim() ? '請輸入規則名稱' : kind === 'stop' && rule.stop_loss == null && !rule.condition ? '請填停損比例或加上停損條件'
    : wrong(rule.condition, allowed) || (rule.take_profit_if && wrong(rule.take_profit_if, riskFields) && `停利條件：${wrong(rule.take_profit_if, riskFields)}`) || ''
  async function save() {
    setBusy(true); setError('')
    try { await onSave({ ...v, name: v.name.trim(), rule: { ...rule, ...(rule.condition ? { condition: clean(rule.condition) } : {}), ...(rule.take_profit_if ? { take_profit_if: clean(rule.take_profit_if) } : {}) } }) }
    catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return <section className="rule-editor" aria-label={`${v.id ? '修改' : '新增'}${kindLabel(kind)}規則`}>
    <h4>{v.id ? '修改' : '新增'}{kindLabel(kind)}規則</h4>
    {v.id && <p className="small-note">內容有變動時會存成新版本。已經使用這個規則的組合會保留原本的版本，由你決定要不要更新。</p>}
    <label>規則名稱<input value={v.name} maxLength={40} onChange={e => setV({ ...v, name: e.target.value })} /></label>
    {kind === 'stop' && <div className="strategy-fields"><RiskField label="虧損達到多少停損" percent value={rule.stop_loss} shared={d.stop_loss} onChange={n => put({ stop_loss: n })} /></div>}
    {kind === 'stop' && !rule.condition ? <button type="button" className="strategy-risk-add" onClick={() => put({ condition: groupRoot(starts.stop_loss_if() as any) })}>＋加上停損條件</button>
      : <>{rule.condition && <ConditionEditor value={rule.condition} onChange={condition => put({ condition })} fields={allowed} />}
        {kind === 'stop' && <button type="button" className="link-button" onClick={() => put({ condition: undefined })}>移除停損條件</button>}</>}
    {kind === 'exit' && <><div className="strategy-fields">
      <RiskField label="持有幾個交易日後出場" value={rule.hold_days} shared={d.hold_days} onChange={n => put({ hold_days: n })} />
      <RiskField label="收盤確認停利" percent value={rule.take_profit} shared={d.take_profit} onChange={n => put({ take_profit: n })} /></div>
      {rule.take_profit_if ? <div className="strategy-risk-condition"><div className="strategy-risk-head"><h4>停利條件</h4><button type="button" className="link-button" onClick={() => put({ take_profit_if: undefined })}>移除停利條件</button></div>
        <ConditionEditor value={rule.take_profit_if} onChange={take_profit_if => put({ take_profit_if })} fields={riskFields} /></div>
        : <button type="button" className="strategy-risk-add" onClick={() => put({ take_profit_if: groupRoot(starts.take_profit_if() as any) })}>＋加上停利條件</button>}</>}
    {kind === 'add' && <div className="strategy-fields"><RiskField label="每次加碼比例" percent value={rule.add_ratio} shared={.5} onChange={n => put({ add_ratio: n })} />
      <RiskField label="每檔最多加碼次數" value={rule.max_adds} shared={2} onChange={n => put({ max_adds: n })} /></div>}
    {kind === 'hold' && <p className="small-note">持有天數到期那天成立就繼續持有，之後每天再判斷；停損、停利與出場條件照常會賣出。</p>}
    {(error || problem) && <p className="notice error" role="alert">{error || problem}</p>}
    <div className="strategy-actions"><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="primary" disabled={busy || !!problem} onClick={() => void save()}>{busy ? '儲存中…' : '儲存規則'}</button></div>
  </section>
}

/** The combinations as lines from rule to rule; the chosen one stands out. */
function ComboMap({ combos, active, onPick }: { combos: Combo[]; active: number; onPick: (id: number) => void }) {
  const width = 760, column = width / ruleKinds.length, box = column - 34, high = 34, gap = 12
  const nodes = ruleKinds.map(({ kind, none }) => {
    const seen = new Map<number, string>()
    for (const c of combos) { const r = c.rules[kind]; seen.set(r?.version_id || 0, r ? r.name + (r.latest > 1 ? `（${r.version}）` : '') : none) }
    return [...seen].sort((a, b) => a[0] - b[0])
  })
  const y = (k: number, id: number) => 30 + nodes[k].findIndex(n => n[0] === id) * (high + gap) + high / 2
  const height = 30 + Math.max(...nodes.map(n => n.length)) * (high + gap)
  const path = (c: Combo) => ruleKinds.slice(1).map(({ kind }, k) => {
    const x1 = k * column + box + 6, x2 = (k + 1) * column + 6, y1 = y(k, c.rules[ruleKinds[k].kind]?.version_id || 0), y2 = y(k + 1, c.rules[kind]?.version_id || 0), m = (x1 + x2) / 2
    return `M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${x2} ${y2}`
  }).join('')
  const chosen = combos.find(c => c.id === active)
  const order = [...combos].sort((a, b) => Number(a.id === active) - Number(b.id === active))
  return <div className="combo-map table-scroll"><svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`組合連線圖${chosen ? `：${chosen.name}` : ''}`}>
    {ruleKinds.map(({ kind, label }, k) => <text key={kind} x={k * column + 6 + box / 2} y={16} textAnchor="middle" className="combo-map-head">{label}</text>)}
    {order.map(c => <path key={c.id} d={path(c)} className={(c.id === active ? 'active' : '') + (c.enabled ? '' : ' off')} onClick={() => onPick(c.id)}><title>{c.name}</title></path>)}
    {nodes.map((list, k) => list.map(([id, name]) => { const on = chosen && (chosen.rules[ruleKinds[k].kind]?.version_id || 0) === id
      return <g key={k + '-' + id} className={'combo-node' + (on ? ' active' : '') + (id ? '' : ' none')}><rect x={k * column + 6} y={y(k, id) - high / 2} width={box} height={high} rx={6} />
        <text x={k * column + 6 + box / 2} y={y(k, id) + 4} textAnchor="middle">{name.length > 9 ? name.slice(0, 8) + '…' : name}<title>{name}</title></text></g> }))}
  </svg></div>
}

function ComboCard({ combo, rules, fields, active, busy, onActive, onChange, onDelete }: { combo: Combo; rules: StrategyRule[]; fields: Row[]; active: boolean; busy: boolean
  onActive: () => void; onChange: (next: { name?: string; enabled?: boolean; rules?: Chosen }) => void; onDelete: () => void }) {
  const [name, setName_] = useState(combo.name), old = outdated(combo)
  useEffect(() => setName_(combo.name), [combo.name])
  return <li className={'combo-card' + (active ? ' active' : '') + (combo.enabled ? '' : ' off')} onFocus={onActive} onPointerEnter={onActive}>
    <header><label className="combo-on"><input type="checkbox" checked={combo.enabled} disabled={busy} aria-label={`啟用組合 ${combo.name}`} onChange={e => onChange({ enabled: e.target.checked })} />{combo.enabled ? '啟用' : '停用'}</label>
      <input aria-label="組合名稱" value={name} maxLength={40} disabled={busy} onChange={e => setName_(e.target.value)} onBlur={() => { if (name.trim() && name.trim() !== combo.name) onChange({ name: name.trim() }); else setName_(combo.name) }}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
      <button type="button" className="link-button" disabled={busy} onClick={onDelete}>刪除</button></header>
    <div className="combo-rules">{ruleKinds.map(({ kind, label, none }) => { const ref = combo.rules[kind], own = rules.filter(r => r.kind === kind)
      return <label key={kind}><span>{label}</span><select value={ref?.version_id || 0} disabled={busy} title={ref ? ruleText(kind, ref.rule, fields) : none} onChange={e => onChange({ rules: { [kind]: Number(e.target.value) } })}>
        {none && <option value={0}>{none}</option>}
        {ref && !own.some(r => r.version_id === ref.version_id) && <option value={ref.version_id}>{ref.name}（第 {ref.version} 版）</option>}
        {own.map(r => <option key={r.version_id} value={r.version_id}>{r.name}{r.version > 1 ? `（第 ${r.version} 版）` : ''}</option>)}</select></label> })}</div>
    {old.length > 0 && <p className="combo-old">{old.map(kindLabel).join('、')}規則有新版本。<button type="button" disabled={busy} onClick={() => onChange({ rules: Object.fromEntries(old.map(k => [k, combo.rules[k]!.latest_id])) })}>更新到最新版本</button></p>}
  </li>
}

/** 展開全部搭配: the rules to cross, the combinations they make, and only
 * those the member keeps are made. */
function Expand({ rules, combos, room, busy, onAdd, onClose }: { rules: StrategyRule[]; combos: Combo[]; room: number; busy: boolean; onAdd: (list: { name: string; rules: Chosen }[]) => void; onClose: () => void }) {
  const [chosen, setChosen] = useState<Record<RuleKind, number[]>>({ entry: [], exit: [], stop: [], hold: [], add: [] }), [skip, setSkip] = useState<string[]>([])
  const have = new Set(combos.map(c => chosenKey(Object.fromEntries(ruleKinds.map(({ kind }) => [kind, c.rules[kind]?.rule_id || 0])))))
  const count = ruleKinds.reduce((n, { kind }) => n * Math.max(1, chosen[kind].length), chosen.entry.length && chosen.exit.length ? 1 : 0)
  const list = count > 0 && count <= 200 ? expand(chosen).map(c => ({ c, key: chosenKey(c), name: comboName(c, rules) })) : []
  const made = list.filter(x => !have.has(x.key) && !skip.includes(x.key))
  const toggle = (kind: RuleKind, id: number) => setChosen({ ...chosen, [kind]: chosen[kind].includes(id) ? chosen[kind].filter(v => v !== id) : [...chosen[kind], id] })
  return <section className="combo-expand" aria-label="展開全部搭配"><h4>展開全部搭配</h4>
    <p className="small-note">勾選要互相搭配的規則，下面會先列出所有組合，確認後才建立。沒有勾選的類型就不使用。</p>
    <div className="combo-expand-kinds">{ruleKinds.map(({ kind, label, none }) => <fieldset key={kind}><legend>{label}</legend>
      {none && <label><input type="checkbox" checked={chosen[kind].includes(0)} onChange={() => toggle(kind, 0)} />{none}</label>}
      {rules.filter(r => r.kind === kind).map(r => <label key={r.id}><input type="checkbox" checked={chosen[kind].includes(r.id)} onChange={() => toggle(kind, r.id)} />{r.name}</label>)}</fieldset>)}</div>
    {!count ? <p className="small-note">至少要勾選一個進場和一個出場規則。</p> : count > 200 ? <p className="notice error" role="alert">共有 {fmt(count)} 種搭配，太多了；請減少勾選的規則。</p>
      : <><p><b>共 {fmt(count)} 種搭配</b>{list.length - list.filter(x => !have.has(x.key)).length > 0 && `，其中 ${fmt(list.filter(x => have.has(x.key)).length)} 種已經有了`}</p>
        <ul>{list.map(x => <li key={x.key}><label><input type="checkbox" disabled={have.has(x.key)} checked={!have.has(x.key) && !skip.includes(x.key)}
          onChange={() => setSkip(skip.includes(x.key) ? skip.filter(k => k !== x.key) : [...skip, x.key])} />{x.name}{have.has(x.key) && <small>已建立</small>}</label></li>)}</ul></>}
    {made.length > room && <p className="notice error" role="alert">最多還能建立 {fmt(room)} 個組合。</p>}
    <div className="strategy-actions"><button type="button" onClick={onClose}>取消</button><button type="button" className="primary" disabled={busy || !made.length || made.length > room}
      onClick={() => onAdd(made.map(x => ({ name: x.name, rules: Object.fromEntries(ruleKinds.flatMap(({ kind }) => { const r = rules.find(r => r.id === x.c[kind]); return r ? [[kind, r.version_id]] : [] })) })))}>建立 {fmt(made.length)} 個組合</button></div>
  </section>
}

/** A comparison's backtests beside each other. */
function Batch({ batch, onOpen, onStop }: { batch: Row; onOpen: (run: number) => void; onStop: () => void }) {
  const items: Row[] = batch.items || [], [found, setFound] = useState<Record<number, Row>>({}), settings = useMemo(savedSettings, [batch.id])
  const ended = items.filter(i => i.run && i.performance && ['completed', 'completed_with_errors', 'needs_input'].includes(i.state)).map(i => i.run as number)
  useEffect(() => {
    let live = true
    for (const run of ended) if (!found[run]) api<Row>(`/backtests/${run}/analysis`).then(a => { if (live) setFound(f => ({ ...f, [run]: a })) }).catch(() => {})
    return () => { live = false }
  }, [ended.join(',')])
  const lines = items.map(i => { const a = found[i.run], o = overall(a)
    const stats = a && rowStats({ judge: () => '1' }, a.round_trips.map((_: Row, n: number) => ({ symbol: '', entry: '', set: 0, trip: n, open: -1, terms: '', groups: '', values: [] })), a.round_trips, settings)
    return { i, o, stats } })
  // Only whole backtests are ranked: one that stopped early is another span.
  const marks = targetMarks(lines.map(x => ({ winRate: x.i.state === 'completed' ? x.stats?.winRate ?? null : null })), settings.target), goal = Number((settings.target * 100).toPrecision(8)) + '%'
  return <div className="combo-batch"><p className="combo-batch-head"><b>{batch.start}～{batch.end}</b><span>{batch.completed ? (batch.cancelled ? '已停止' : '已完成') : batch.cancelled ? '停止中，執行中的回測跑完後結束' : `執行中：${items.filter(i => i.state === 'completed').length}／${items.length} 個組合`}</span>
    {!batch.completed && !batch.cancelled && <button type="button" onClick={onStop}>停止後面的組合</button>}</p>
    <div className="table-scroll condition-analysis"><table className="condition-table"><thead><tr><th>組合</th><th>狀態</th><th>已有結果</th><th>勝率</th><th>平均單日報酬</th><th>總報酬</th><th>最大回落</th><th>報酬分布</th></tr></thead>
      <tbody>{lines.map(({ i, o, stats }, n) => <tr key={i.place} className={marks[n] === 'reached' ? 'reached' : ''}>
        <td className="condition-name">{i.run ? <button type="button" className="link-button" onClick={() => onOpen(i.run)}>{i.name}</button> : i.name}
          <small>{(i.combo?.rules || []).map((r: Row) => `${kindLabel(r.kind)}：${r.name}${r.version > 1 ? `（第 ${r.version} 版）` : ''}`).join(' · ')}</small></td>
        <td>{i.run ? jobStateText({ state: i.state, message: i.message } as any) : batch.completed || batch.cancelled ? '沒有執行' : '等待前面的組合'}{i.state === 'running' && i.total > 0 && <small>{fmt(i.done)}／{fmt(i.total)}</small>}</td>
        <td>{o ? <>{fmt(o.closed)} 筆<small>進場 {fmt(o.entries)}{o.open > 0 && ` · 庫存 ${fmt(o.open)}`}</small></> : '—'}</td>
        <td><b className="condition-rate">{rateText(stats?.winRate ?? null, settings.target)}</b>{marks[n] === 'reached' ? <small className="condition-mark reached">達標 {goal}</small> : marks[n] === 'best' ? <small className="condition-mark">本榜最高，未達 {goal}</small> : null}</td>
        <td className={tint(o?.perDay)}>{o?.closed ? perDayText(o.perDay) : '—'}</td><td className={tint(i.performance?.total_return)}>{signed(i.performance?.total_return)}</td>
        <td className="down">{i.performance ? pct(i.performance.max_drawdown) : '—'}</td><td>{stats ? <Distribution stats={stats} /> : '—'}</td></tr>)}</tbody></table></div></div>
}

/** 規則組合: the member's rules, the strategy's combinations of them, and
 * their backtests beside each other. */
export function StrategyCombos({ id, d, sets, dirty, fields, riskFields, start, end, onSpan, onOpenRun }: { id: number | null; d: Row; sets: Row[]; dirty: boolean; fields: Row[]; riskFields: Row[]
  start: string; end: string; onSpan: (start: string, end: string) => void; onOpenRun: (run: number) => void }) {
  const library = useResource<{ items: StrategyRule[] }>('/strategy-rules')
  const [polling, setPolling] = useState(false), combos = useResource<Data>(id ? `/strategies/${id}/combos` : null, polling ? 8000 : 0)
  const [editing, setEditing] = useState<Draft | null>(null), [expanding, setExpanding] = useState(false), [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState(''), [shown, setShown] = useState(0)
  const [ask, dialog] = useConfirm(), [ready, readyDialog] = useReadiness()
  const rules = library.data?.items || [], items = combos.data?.items || [], batches = combos.data?.batches || [], on = items.filter(c => c.enabled)
  const open = batches.some(b => !b.completed)
  useEffect(() => setPolling(open), [open])
  useEffect(() => { setEditing(null); setExpanding(false); setMessage(''); setError(''); setShown(0) }, [id])
  const reload = async () => { await Promise.all([library.reload(), combos.reload()]) }
  async function act(work: () => Promise<string | void>) {
    setBusy(true); setError(''); setMessage('')
    try { const done = await work(); await reload(); if (done) setMessage(done) } catch (e) { setError((e as Error).message); await reload() } finally { setBusy(false) }
  }
  const save = async (v: Draft) => { const r = await post(v.id ? `/strategy-rules/${v.id}` : '/strategy-rules', v.id ? { name: v.name, rule: v.rule } : { kind: v.kind, name: v.name, rule: v.rule }, v.id ? 'PUT' : 'POST'); await reload(); setEditing(null); setMessage(`已儲存規則「${v.name}」（第 ${r.version} 版）`) }
  // The set's rules, those the library has already used again, and the
  // combination that is the set itself.
  const takeApart = (set: Row, i: number) => act(async () => {
    const chosen: Chosen = {}, label = setName(set, i)
    for (const [kind, rule] of Object.entries(splitSet(set)) as [RuleKind, RuleBody][]) {
      const same = rules.find(r => r.kind === kind && sameKey(r.rule) === sameKey(rule))
      chosen[kind] = same ? same.version_id : (await post('/strategy-rules', { kind, name: `${label}－${kindLabel(kind)}`.slice(0, 40), rule })).version_id
    }
    if (id && !items.some(c => ruleKinds.every(({ kind }) => (c.rules[kind]?.version_id || 0) === (chosen[kind] || 0)))) await post(`/strategies/${id}/combos`, { combos: [{ name: label, rules: chosen }] })
    return `已從「${label}」拆出規則`
  })
  const changeCombo = (c: Combo, next: { name?: string; enabled?: boolean; rules?: Chosen }) => act(async () => {
    const chosen = { ...Object.fromEntries(ruleKinds.map(({ kind }) => [kind, c.rules[kind]?.version_id || 0])), ...next.rules }
    await post(`/strategy-combos/${c.id}`, { name: next.name ?? c.name, enabled: next.enabled ?? c.enabled, rules: chosen }, 'PUT')
  })
  const add = (list: { name: string; rules: Chosen }[]) => act(async () => { await post(`/strategies/${id}/combos`, { combos: list }); setExpanding(false); return `已建立 ${list.length} 個組合` })
  const removeCombo = async (c: Combo) => { if (await ask({ title: `刪除組合「${c.name}」？`, message: '規則會留在規則庫；已經跑過的回測結果不受影響。', confirm: '刪除', danger: true })) await act(async () => { await api(`/strategy-combos/${c.id}`, { method: 'DELETE' }) }) }
  const removeRule = async (r: StrategyRule) => { if (await ask({ title: `刪除規則「${r.name}」？`, message: '已經跑過的回測結果不受影響。', confirm: '刪除', danger: true })) await act(async () => { await api(`/strategy-rules/${r.id}`, { method: 'DELETE' }) }) }
  async function run() {
    const body = { combos: on.map(c => c.id), start, end }
    setBusy(true); setError(''); setMessage('')
    try {
      const answer = await ready(`/strategies/${id}/combo-check`, body, { ranged: true, effect: '回測遇到缺少的資料會停在那一天，並標示不完整。' })
      if (!answer) return
      const to = answer === 'run' ? end : answer.day
      await post(`/strategies/${id}/combo-backtests`, { ...body, end: to })
      if (to !== end) onSpan(start, to)
      setShown(0); setMessage(`已送出 ${on.length} 個組合，會一個接一個回測，全部完成後通知你。`)
      await combos.reload()
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  const limit = combos.data?.batch_limit || 20, first = rules.find(r => r.kind === 'entry'), last = rules.find(r => r.kind === 'exit')
  const why = !id ? '請先保存策略草稿，再建立組合。' : dirty ? '草稿有尚未保存的修改。組合會使用已保存的股票池、排序與資金設定，請先保存草稿。' : !on.length ? '請先建立並啟用至少一個組合。' : on.length > limit ? `一次最多回測 ${limit} 個組合，目前啟用 ${on.length} 個。` : open ? '上一批組合回測還沒結束。' : ''
  const batch = batches[shown]
  return <div className="strategy-combos">
    <p className="small-note">把進場、出場、停損、續抱、加碼存成可以重複使用的規則，再搭配成不同組合互相比較。每個組合各自跑一次完整的回測，資金互不影響；股票池、排序與資金設定都用這個策略的。</p>
    {(library.error || combos.error || error) && <p className="notice error" role="alert">{error || library.error || combos.error}</p>}
    {message && <p className="notice" role="status">{message}</p>}
    <h4>規則庫</h4>
    <div className="combo-tools">{ruleKinds.map(({ kind, label }) => <button key={kind} type="button" disabled={busy} onClick={() => setEditing({ kind, name: '', rule: newRule(kind) })}>＋{label}規則</button>)}</div>
    <div className="combo-tools"><span className="small-note">從這個策略拆出規則：</span>{sets.map((s, i) => <button key={i} type="button" disabled={busy || !id || dirty} title={dirty || !id ? '請先保存草稿' : undefined} onClick={() => void takeApart(s, i)}>{setName(s, i)}</button>)}</div>
    {editing && <RuleEditor key={(editing.id || 'new') + editing.kind} draft={editing} d={d} fields={fields} riskFields={riskFields} onSave={save} onClose={() => setEditing(null)} />}
    {rules.length > 0 ? <ul className="rule-list">{rules.map(r => <li key={r.id}><span className={'rule-kind ' + r.kind}>{kindLabel(r.kind)}</span><div><b>{r.name}</b>{r.version > 1 && <em>第 {r.version} 版</em>}<small>{ruleText(r.kind, r.rule, riskFields)}</small></div>
      <span className="rule-tools"><small>{r.used ? `${r.used} 個組合使用` : '未使用'}</small><button type="button" className="link-button" disabled={busy} onClick={() => setEditing({ id: r.id, kind: r.kind, name: r.name, rule: r.rule })}>修改</button>
        <button type="button" className="link-button" disabled={busy} onClick={() => setEditing({ kind: r.kind, name: `${r.name}（複製）`.slice(0, 40), rule: r.rule })}>複製</button>
        <button type="button" className="link-button" disabled={busy || r.used > 0} title={r.used ? '還有組合使用這個規則' : undefined} onClick={() => void removeRule(r)}>刪除</button></span></li>)}</ul>
      : library.data && <p className="small-note">還沒有規則。可以按上面的按鈕新增，或直接從這個策略的進出場條件拆出來。</p>}

    {id && <><h4>組合{items.length > 0 && `（${items.length}）`}</h4>
      <div className="combo-tools"><button type="button" disabled={busy || !first || !last} title={!first || !last ? '需要至少一個進場規則和一個出場規則' : undefined}
        onClick={() => add([{ name: `組合 ${items.length + 1}`, rules: { entry: first!.version_id, exit: last!.version_id } }])}>＋新增組合</button>
        <button type="button" disabled={busy || !first || !last} aria-expanded={expanding} onClick={() => setExpanding(!expanding)}>展開全部搭配</button></div>
      {expanding && <Expand rules={rules} combos={items} room={(combos.data?.limit || 100) - items.length} busy={busy} onAdd={list => void add(list)} onClose={() => setExpanding(false)} />}
      {items.length > 0 && <div className="combo-board"><ul>{items.map(c => <ComboCard key={c.id} combo={c} rules={rules} fields={riskFields} active={c.id === active} busy={busy} onActive={() => setActive(c.id)} onChange={next => void changeCombo(c, next)} onDelete={() => void removeCombo(c)} />)}</ul>
        <ComboMap combos={items} active={active || items[0].id} onPick={setActive} /></div>}
      <h4>回測比較</h4>
      <div className="strategy-fields combo-run"><label>開始日期<input type="date" value={start} onChange={e => onSpan(e.target.value, end)} /></label><label>結束日期<input type="date" value={end} onChange={e => onSpan(start, e.target.value)} /></label>
        <button type="button" className="primary" disabled={busy || !!why} onClick={() => void run()}>回測啟用的 {fmt(on.length)} 個組合</button></div>
      {why && <p className="small-note">{why}</p>}
      {batches.length > 1 && <label className="combo-history">比較紀錄<select value={shown} onChange={e => setShown(Number(e.target.value))}>{batches.map((b, i) => <option key={b.id} value={i}>{b.start}～{b.end}（{b.items?.length || 0} 個組合）</option>)}</select></label>}
      {batch && <Batch key={batch.id} batch={batch} onOpen={onOpenRun} onStop={() => void act(async () => { await api(`/backtest-batches/${batch.id}`, { method: 'DELETE' }); return '已停止，後面的組合不會再執行。' })} />}
      <p className="small-note">勝率目標與報酬分布的門檻和「條件分析」用同一組設定。這是回測研究，不是個人化的投資建議，我也不是持牌的投資顧問。</p></>}
    {!id && <p className="small-note">{why}</p>}
    {dialog}{readyDialog}
  </div>
}
