import { useEffect, useRef, useState } from 'react'
import { fmt, labels, post, type Row } from '../api'
import { applyShortcuts, clean, describe, fresh, freshText, keyed, conditionError, textRules, type Condition } from '../conditions'
import { QuickApplyDialog, appliedShortcutNames } from './QuickApplyDialog'
import { publicText } from '../display'
import { capitalTierNames } from './Capital'
import { ConditionEditor } from './ConditionEditor'
import { useReadiness } from './DataReadiness'

export type RefineSource = {
  run: number; date: string; matched: number; definition: Row; trigger: HTMLButtonElement
  /** A finished date-range run: its first and last day, its trading days and the sum of every day's matches. */
  range?: { start: string; end: string; days: number; matched: number }
  /** Open on the whole range instead of the day on screen. */
  scope?: 'day' | 'range'
}

// A refinement keeps the previous round's stock scope and condition and adds
// the new conditions to it. The server takes the candidates from the previous
// round's matched stocks and judges the whole condition again, with revised
// data where the data changed.
export function refinedDefinition(previous: Row, added: Condition): Row {
  return { ...previous, condition: clean({ op: 'and', children: [clean(previous.condition), clean(added)] }) }
}

// The previous round's condition and the conditions a refinement added, when
// a run's condition is that combination of its parent's.
export function splitRefinement(condition?: Condition, parent?: Condition): { inherited: Condition; added: Condition } | undefined {
  if (!condition || !parent || condition.op !== 'and' || condition.window || condition.children?.length !== 2) return
  const [inherited, added] = condition.children
  return JSON.stringify(clean(inherited)) === JSON.stringify(clean(parent)) ? { inherited, added } : undefined
}

export function scopeText(definition: Row): string {
  const parts: string[] = []
  if (definition.symbols?.length) parts.push('指定 ' + definition.symbols.join('、'))
  else parts.push((definition.markets || []).map((m: string) => labels[m] || m).join('、') || '—')
  if (definition.include_etf) parts.push('含 ETF')
  if (definition.watch_only) parts.push(definition.watch_group_ids ? '指定自選群組' : '僅自選股')
  if (definition.capital_tiers?.length) parts.push(definition.capital_tiers.map((t: string) => capitalTierNames[t] || t).join('、'))
  return parts.join(' · ')
}

// Refines a finished screening: the user sees what the previous round already
// applied, adds only the new conditions, and gets a new result list while the
// previous one stays available.
export function ScreeningRefineDialog({ source, fields, onClose, onStarted }: {
  source: RefineSource; fields: Row[]; onClose: () => void; onStarted: (run: number, job: number) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  // No condition to start with: a prefilled one looks like the previous
  // round's (the default is the same close above SMA 20).
  const [added, setAdded] = useState<Condition>(() => keyed({ op: 'and', children: [] }))
  const empty = !added.children?.length
  const [quickApply, setQuickApply] = useState<HTMLElement | null>(null), quickNames = appliedShortcutNames(added)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [ready, readyDialog] = useReadiness()
  const { run, date, definition, trigger, range } = source
  // The whole range refines every trading day from that day's own matches.
  const [scope, setScope] = useState<'day' | 'range'>(range && (source.scope === 'range' || !source.matched) ? 'range' : 'day')
  const whole = scope === 'range' && !!range
  const matched = whole ? range.matched : source.matched
  const candidates = whole ? `${fmt(matched)} 筆候選` : `${fmt(matched)} 檔候選`

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => {
      el.close()
      if (trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [trigger])

  const problem = conditionError(added, fields as any) || (whole && (textRules(added).length || textRules(definition.condition).length) ? '腳本文字條件一次計算一個分析日期，請改選目前查看的那一天' : '')
  const submit = async () => {
    setBusy(true); setError('')
    try {
      const request = { ...(whole ? { scope: 'range' } : { date }), parent_run_id: run, definition: refinedDefinition(definition, added) }
      // The day is the earlier round's: it can be run or left, not moved.
      if (!await ready('/screening-check', request, { ranged: whole, fixed: true, effect: '缺少的資料會當成未知，用到它的條件不會成立，符合的股票可能比實際少。' })) return
      const r = await post('/screening-runs', request)
      onStarted(r.id, r.job_id)
    } catch (e) { setError(publicText((e as Error).message)) }
    finally { setBusy(false) }
  }

  return <dialog ref={dialog} className="screening-detail screening-refine" aria-labelledby="screening-refine-title"
    onCancel={e => { e.preventDefault(); if (!busy) onClose() }}>
    <header>
      <div><h2 id="screening-refine-title">二次篩選</h2>
        <small>{whole ? `在選股 #${run} 整個區間（${range.start} ～ ${range.end}，${range.days} 個交易日）每天符合的股票中，再加條件找出更少的股票`
          : `在選股 #${run}（分析日 ${date}）符合的 ${fmt(matched)} 檔中，再加條件找出更少的股票`}</small></div>
      <button type="button" disabled={busy} onClick={onClose}>取消</button>
    </header>
    <div className="screening-detail-body">
      <ol className="refine-steps" aria-label="二次篩選步驟">
        <li className="done"><b>上一輪結果</b><span>{whole ? `#${run} · ${range.days} 個交易日合計符合 ${fmt(matched)} 筆` : `#${run} · 符合 ${fmt(matched)} 檔`}</span></li>
        <li aria-current="step"><b>加上新條件</b><span>{whole ? '每個交易日只在當天符合的股票中判斷' : `只在這 ${fmt(matched)} 檔中判斷`}</span></li>
        <li><b>產生新清單</b><span>{whole ? '每個交易日各有一份新清單；原清單保留' : '原清單保留，可隨時返回'}</span></li>
      </ol>
      {range && <fieldset className="screening-watch-scope" disabled={busy}>
        <legend>篩選哪幾天的結果</legend>
        <label><input type="radio" name="screening-refine-scope" checked={!whole} disabled={!source.matched} onChange={() => setScope('day')} />目前查看的 {date}（{fmt(source.matched)} 檔）</label>
        <label><input type="radio" name="screening-refine-scope" checked={whole} onChange={() => setScope('range')} />整個區間 {range.start} ～ {range.end}（{range.days} 個交易日，每天各自從當天符合的股票再篩）</label>
      </fieldset>}
      <section className="refine-section refine-inherited" aria-labelledby="refine-inherited-title">
        <h3 id="refine-inherited-title">沿用上一輪（自動套用，不需重設）</h3>
        <p className="condition-summary">{describe(definition.condition, fields as any)}</p>
        <p className="small-note">股票範圍：{scopeText(definition)} · {whole ? `區間 ${range.start} ～ ${range.end}` : `分析日 ${date}`}</p>
      </section>
      <section className="refine-section refine-added" aria-labelledby="refine-added-title">
        <h3 id="refine-added-title">本輪新增條件</h3>
        <p className="small-note">新清單只保留同時符合上一輪條件與以下條件的股票。</p>
        <div className="horn-shortcuts quick-apply-row">
          <button type="button" aria-haspopup="dialog" disabled={busy} onClick={e => setQuickApply(e.currentTarget)}>快速套用</button>
          <span className="quick-apply-applied">{quickNames.length ? `已套用：${quickNames.join('、')}` : '布林喇叭、外投本比前 15 名等常用條件，在這裡一次勾選'}</span>
        </div>
        {empty ? <div className="refine-empty">
          <p>尚未新增條件。可用上方的「快速套用」，或自行新增比較條件。</p>
          <button type="button" disabled={busy} onClick={() => setAdded({ ...added, children: [fresh()] })}>＋新增條件</button>
          {!whole && <button type="button" disabled={busy} onClick={() => setAdded({ ...added, children: [freshText()] })}>＋Pine 腳本文字</button>}
        </div> : <ConditionEditor value={added} onChange={setAdded} fields={fields} scripts={!whole} />}
        {!problem && <p className="condition-summary">{describe(added, fields as any)}</p>}
      </section>
      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
    {quickApply && <QuickApplyDialog condition={added} fields={fields} trigger={quickApply}
      lookback={{ value: definition.horn_lookback ?? 60, editable: false, note: definition.horn_lookback ? `P2 喇叭回看 ${definition.horn_lookback} 根（沿用上一輪）` : undefined }}
      onClose={() => setQuickApply(null)} onApply={wanted => { setAdded(applyShortcuts(added, wanted, false).condition); setQuickApply(null) }} />}
    <footer>
      {empty && <span className="small-note">請先新增至少一條條件</span>}
      <button type="button" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="primary" disabled={busy || !!problem} onClick={() => void submit()}>
        {busy ? '建立中…' : `執行二次篩選（${candidates}）`}</button>
    </footer>
    {readyDialog}
  </dialog>
}
