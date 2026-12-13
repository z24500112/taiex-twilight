import { useState } from 'react'
import { pct, type Row } from '../api'
import { ConditionEditor } from './ConditionEditor'
import { clean, conditionError, describe, fresh, groupRoot } from '../conditions'

/** The most entry and exit pairs a strategy may have (research.MaxConditionSets). */
export const maxSets = 5

/** A set's name, or its place when it has none. */
export const setName = (set: Row, i: number) => (set?.name || '').trim() || `第 ${i + 1} 套`

/** Why a set cannot be saved, if it cannot. */
export const setError = (set: Row, fields: Row[]) => conditionError(set.entry, fields as any) || conditionError(set.exit, fields as any)

/** A new set: closes above its 20-day average to enter, below it to leave. */
function newSet(): Row {
  const below = fresh()
  return { name: '', entry: groupRoot(fresh()), exit: groupRoot({ ...below, op: 'lt' }) }
}

/** A copy of a set with keys of its own, so its editor does not share the original's. */
const copySet = (set: Row): Row => ({ ...structuredClone(set), name: set.name ? `${set.name}（複製）` : '', entry: groupRoot(clean(set.entry)), exit: groupRoot(clean(set.exit)) })

/** The set's risk settings in a line: its own, or the strategy's it takes. */
export function riskText(set: Row, d: Row): string {
  const own = [
    d.type !== 'intraday' && set.hold_days != null && `持有 ${set.hold_days} 日`,
    set.stop_loss != null && (set.stop_loss ? `停損 ${pct(set.stop_loss)}` : '不停損'),
    set.take_profit != null && (set.take_profit ? `停利 ${pct(set.take_profit)}` : '不停利'),
  ].filter(Boolean)
  return own.length ? own.join(' · ') : '沿用共用設定'
}

/** A number field of a set's own: blank takes the strategy's value. */
function RiskField({ label, value, shared, percent, onChange }: { label: string; value: number | undefined; shared: number; percent?: boolean; onChange: (v: number | undefined) => void }) {
  const show = (v: number) => percent ? Number((v * 100).toPrecision(12)) : v
  return <label>{label}{percent ? '（%）' : ''}
    <input type="number" min="0" step={percent ? .01 : 1} value={value == null ? '' : show(value)}
      placeholder={`沿用 ${show(shared)}${percent ? '%' : ''}`}
      onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value) / (percent ? 100 : 1))} />
  </label>
}

/** The strategy's condition sets: a tab for each, the chosen one to edit. */
export function StrategySets({ d, change, fields }: { d: Row; change: (next: Row) => void; fields: Row[] }) {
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
        {setError(s, fields) && <i className="strategy-set-alert" aria-label="此套條件需修正" />}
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
