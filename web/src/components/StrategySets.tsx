import { useState } from 'react'
import { pct, type Row } from '../api'
import { ConditionEditor } from './ConditionEditor'
import { clean, conditionError, describe, fresh, groupRoot, strategyIntradayError } from '../conditions'

/** The most entry and exit pairs a strategy may have (research.MaxConditionSets). */
export const maxSets = 5

/** A set's name, or its place when it has none. */
export const setName = (set: Row, i: number) => (set?.name || '').trim() || `第 ${i + 1} 套`

/** A set's take-profit and stop-loss conditions: label, key, and the condition a new one starts as. */
export const riskConditions: [string, string, () => Row][] = [
  ['停利條件', 'take_profit_if', () => ({ op: 'gte', left: { field: 'position_return' }, right: { value: .1 } })],
  ['停損條件', 'stop_loss_if', () => ({ op: 'gte', left: { field: 'position_drawdown' }, right: { value: .05 } })],
  ['續抱條件', 'hold_if', () => ({ op: 'gt', left: { field: 'close' }, right: { field: 'sma', period: 20 } })],
  ['加碼條件', 'add_if', () => ({ op: 'gte', left: { field: 'position_return' }, right: { value: .05 } })],
]
/** What each condition does, beside its title. */
const riskNotes: Record<string, string> = {
  take_profit_if: '成立就在下一個交易日開盤賣出。',
  stop_loss_if: '成立就在下一個交易日開盤賣出。',
  hold_if: '持有天數到期那天若成立就繼續持有，之後每天再判斷，不成立的那天才賣出；停損、停利與出場條件照常會賣出。',
  add_if: '沒有要賣出的日子若成立，就在下一個交易日開盤加碼；持有天數從第一次買進算起，停損、停利以平均成本計算。',
}
/** The defaults of a set's adds (research.defaultAddRatio, defaultMaxAdds). */
const addDefaults = { ratio: .5, times: 2 }
export const riskConditionKeys = riskConditions.map(([, key]) => key)

/** Why a set cannot be saved, if it cannot. Its take-profit and stop-loss
 * conditions are checked against riskFields, which hold the position's. */
export const setError = (set: Row, fields: Row[], riskFields: Row[] = fields) => conditionError(set.entry, fields as any) || conditionError(set.exit, fields as any)
  || strategyIntradayError(set.entry, fields) || strategyIntradayError(set.exit, fields)
  || riskConditions.map(([label, key]) => set[key] && (conditionError(set[key], riskFields as any) || strategyIntradayError(set[key], riskFields)) && `${label}：${conditionError(set[key], riskFields as any) || strategyIntradayError(set[key], riskFields)}`).find(Boolean) || ''

/** A new set: closes above its 20-day average to enter, below it to leave. */
function newSet(): Row {
  const below = fresh()
  return { name: '', entry: groupRoot(fresh()), exit: groupRoot({ ...below, op: 'lt' }) }
}

/** A copy of a set with keys of its own, so its editor does not share the original's. */
const copySet = (set: Row): Row => {
  const copy: Row = { ...structuredClone(set), name: set.name ? `${set.name}（複製）` : '', entry: groupRoot(clean(set.entry)), exit: groupRoot(clean(set.exit)) }
  for (const key of riskConditionKeys) if (set[key]) copy[key] = groupRoot(clean(set[key]))
  return copy
}

/** The set's risk settings in a line: its own, or the strategy's it takes. */
export function riskText(set: Row, d: Row): string {
  const own = [
    d.type !== 'intraday' && set.hold_days != null && `持有 ${set.hold_days} 日`,
    set.stop_loss != null && (set.stop_loss ? `停損 ${pct(set.stop_loss)}` : '不停損'),
    set.take_profit != null && (set.take_profit ? `停利 ${pct(set.take_profit)}` : '不停利'),
    set.hold_if && '可續抱',
    set.add_if && `加碼最多 ${set.max_adds ?? addDefaults.times} 次、每次 ${pct(set.add_ratio ?? addDefaults.ratio)}`,
  ].filter(Boolean)
  return own.length ? own.join(' · ') : '沿用共用設定'
}

/** A number field of a set's own: blank takes the strategy's value. */
export function RiskField({ label, value, shared, percent, onChange }: { label: string; value: number | undefined; shared: number; percent?: boolean; onChange: (v: number | undefined) => void }) {
  const show = (v: number) => percent ? Number((v * 100).toPrecision(12)) : v
  return <label>{label}{percent ? '（%）' : ''}
    <input type="number" min="0" step={percent ? .01 : 1} value={value == null ? '' : show(value)}
      placeholder={`沿用 ${show(shared)}${percent ? '%' : ''}`}
      onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value) / (percent ? 100 : 1))} />
  </label>
}

/** A take-profit or stop-loss condition of a set: added when wanted, checked each day a stock is held. */
function RiskCondition({ label, field, start, set, update, fields }: { label: string; field: string; start: () => Row; set: Row; update: (next: Row) => void; fields: Row[] }) {
  const condition = set[field]
  if (!condition) return <button type="button" className="strategy-risk-add" onClick={() => update({ ...set, [field]: groupRoot(start() as any) })}>＋加上{label}</button>
  const drop = () => {
    const next = { ...set }
    delete next[field]
    if (field === 'add_if') { delete next.add_ratio; delete next.max_adds }
    update(next)
  }
  const number = (key: string, v: number | undefined) => { const next = { ...set }; if (v == null) delete next[key]; else next[key] = v; update(next) }
  return <div className="strategy-risk-condition">
    <div className="strategy-risk-head"><h4>{label}</h4><button type="button" className="link-button" onClick={drop}>移除{label}</button></div>
    <p className="small-note">{riskNotes[field]}</p>
    {field === 'add_if' && <><div className="strategy-fields strategy-add-settings">
      <RiskField label="每次加碼比例" percent value={set.add_ratio} shared={addDefaults.ratio} onChange={v => number('add_ratio', v)} />
      <RiskField label="每檔最多加碼次數" value={set.max_adds} shared={addDefaults.times} onChange={v => number('max_adds', v)} />
    </div>
    <p className="small-note">每次加碼金額 = 當下淨值 × 每檔資金比例 × 加碼比例；整張買進，資金不足時先買新進場的股票。</p></>}
    <ConditionEditor value={condition} onChange={v => update({ ...set, [field]: v })} fields={fields} />
    <p className="small-note strategy-condition-summary">{describe(condition, fields as any)}</p>
  </div>
}

/** The strategy's condition sets: a tab for each, the chosen one to edit.
 * riskFields add a held position's fields for the take-profit and stop-loss conditions. */
export function StrategySets({ d, change, fields, riskFields }: { d: Row; change: (next: Row) => void; fields: Row[]; riskFields: Row[] }) {
  const [active, setActive] = useState(0), [removed, setRemoved] = useState<{ set: Row; at: number } | null>(null)
  const sets: Row[] = d.sets
  const k = Math.min(active, sets.length - 1), set = sets[k]
  const put = (next: Row[], select = k) => { change({ ...d, sets: next }); setActive(select) }
  const update = (next: Row) => put(sets.map((s, i) => i === k ? next : s))
  const move = (to: number) => { const next = [...sets]; [next[k], next[to]] = [next[to], next[k]]; put(next, to) }
  const remove = () => { setRemoved({ set, at: k }); put(sets.filter((_, i) => i !== k), Math.max(0, k - 1)) }
  const restore = () => { if (!removed) return; const next = [...sets]; next.splice(removed.at, 0, removed.set); put(next, removed.at); setRemoved(null) }
  const risk = (key: string, v: number | undefined) => { const next = { ...set }; if (v == null) delete next[key]; else next[key] = v; update(next) }
  return <div className="strategy-sets">
    <div className="strategy-set-tabs" role="tablist" aria-label="進出場條件套別">
      {sets.map((s, i) => <button key={i} type="button" role="tab" aria-selected={i === k} className={i === k ? 'selected' : ''}
        onClick={() => setActive(i)}>
        <span>第 {i + 1} 套</span>{(s.name || '').trim() && <small>{s.name}</small>}
        {setError(s, fields, riskFields) && <i className="strategy-set-alert" aria-label="此套條件需修正" />}
      </button>)}
      {sets.length < maxSets && <button type="button" className="strategy-set-add" onClick={() => { setRemoved(null); put([...sets, newSet()], sets.length) }}>＋新增一套</button>}
    </div>
    {sets.length > 1 && <p className="small-note">依第 1 套、第 2 套……的順序判斷進場，第一個符合的套別負責這檔股票的進出場與風控；名額不足時先買前面套別的股票。</p>}
    {removed && <p className="strategy-set-removed" role="status">已刪除「{setName(removed.set, removed.at)}」<button type="button" onClick={restore}>復原</button></p>}
    <div className="strategy-set-panel" role="tabpanel" aria-label={setName(set, k)}>
      <div className="strategy-set-tools">
        <label>這一套的名稱<input value={set.name || ''} maxLength={40} placeholder={`第 ${k + 1} 套`} onChange={e => update({ ...set, name: e.target.value })} /></label>
        <div className="strategy-set-actions">
          <button type="button" disabled={k === 0} onClick={() => move(k - 1)}>往前</button>
          <button type="button" disabled={k === sets.length - 1} onClick={() => move(k + 1)}>往後</button>
          <button type="button" disabled={sets.length >= maxSets} onClick={() => { setRemoved(null); const next = [...sets]; next.splice(k + 1, 0, copySet(set)); put(next, k + 1) }}>複製這一套</button>
          <button type="button" className="danger" disabled={sets.length < 2} onClick={remove}>刪除這一套</button>
        </div>
      </div>
      <h4>進場條件</h4>
      <ConditionEditor value={set.entry} onChange={entry => update({ ...set, entry })} fields={fields} />
      <p className="small-note strategy-condition-summary">{describe(set.entry, fields as any)}</p>
      <h4>出場條件</h4>
      <ConditionEditor value={set.exit} onChange={exit => update({ ...set, exit })} fields={fields} />
      <p className="small-note strategy-condition-summary">{describe(set.exit, fields as any)}</p>
      {d.type !== 'intraday' ? <div className="strategy-risk-conditions">
        <h4>停利、停損、續抱、加碼條件（選填）</h4>
        <p className="small-note">持有中的股票每天收盤後判斷。除了一般欄位，還可以用「持有報酬率」「持有天數」「進場後最高收盤回落」，例如「持有報酬率 ≥ 10% 且收盤跌破 5 日線」。</p>
        {riskConditions.map(([label, key, start]) => <RiskCondition key={key} label={label} field={key} start={start} set={set} update={update} fields={riskFields} />)}
      </div> : <p className="small-note">停利、停損、續抱、加碼條件只支援短線與波段策略。</p>}
      <details className="strategy-set-risk">
        <summary>這一套的風控：{riskText(set, d)}</summary>
        <p className="small-note">留白就沿用「排序與資金風控」裡的共用設定；填 0 表示這一套不停損或不停利。</p>
        <div className="strategy-fields">
          {d.type !== 'intraday' && <RiskField label="持有幾個交易日後出場" value={set.hold_days} shared={d.hold_days} onChange={v => risk('hold_days', v)} />}
          <RiskField label="收盤確認停損" percent value={set.stop_loss} shared={d.stop_loss} onChange={v => risk('stop_loss', v)} />
          <RiskField label="收盤確認停利" percent value={set.take_profit} shared={d.take_profit} onChange={v => risk('take_profit', v)} />
        </div>
      </details>
    </div>
  </div>
}
