import { useCallback, useEffect, useState } from 'react'
import { api, csrfToken } from '../api'
import { publicText } from '../display'
import { ColumnPicker, useColumnLayout, type ColumnStore } from './MarketColumns'
import { visibleMarketColumns } from '../market-columns'
import { defaultTripColumns, isTradeValue, normalizeTripColumns, shownValue, tradeValue, tripColumnLabels, type TradeValueKey, type TradeValues, type TripColumnKey } from '../backtest-columns'

const store: ColumnStore<TripColumnKey> = { storageKey: 'twstock:backtest-trip-columns', path: '/preferences/table-columns/backtest-trips', normalize: normalizeTripColumns }
export const useTripColumns = () => useColumnLayout(true, store)

export type TradeValueState = { state: 'off' | 'running' | 'working' | 'ready' | 'failed'; done: number; total: number; values: TradeValues | null; error: string; retry: () => void }
type Answer = { state: 'running' | 'working' | 'ready' | 'failed'; done?: number; total?: number; values?: TradeValues; error?: string }

/** A backtest's values for the columns turned on: asked for once one is, and again until they have been worked out. mark changes when the backtest has gone on. */
export function useTradeValues(run: number, wanted: boolean, mark: string): TradeValueState {
  const [answer, setAnswer] = useState<Answer | null>(null), [round, setRound] = useState(0)
  const retry = useCallback(() => { setAnswer(null); setRound(n => n + 1) }, [])
  useEffect(() => { setAnswer(null) }, [run, mark])
  useEffect(() => {
    if (!wanted) return
    let active = true, timer = 0
    const ask = async () => {
      try {
        const next = await api<Answer>(`/backtests/${run}/trade-values`)
        if (!active) return
        setAnswer(next)
        if (next.state === 'working') timer = window.setTimeout(ask, 1000)
      } catch (e) { if (active) setAnswer({ state: 'failed', error: (e as Error).message }) }
    }
    void ask()
    return () => { active = false; window.clearTimeout(timer) }
  }, [run, wanted, mark, round])
  return { state: wanted ? answer?.state ?? 'working' : 'off', done: answer?.done ?? 0, total: answer?.total ?? 0, values: wanted ? answer?.values ?? null : null, error: answer?.error ?? '', retry }
}

/** 欄位設定, what the values' state is, and 匯出 Excel: the columns shown, in their order, of the trips listed in theirs. */
export function TripColumnBar({ run, layout, values, trips }: { run: number; layout: ReturnType<typeof useTripColumns>; values: TradeValueState; trips: () => number[] }) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const shown = visibleMarketColumns(layout.columns), waiting = shown.some(isTradeValue) && values.state !== 'ready'
  async function download() {
    setBusy(true); setError('')
    try {
      const response = await fetch(`/api/v1/backtests/${run}/trips-export`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() }, body: JSON.stringify({ columns: shown, trips: trips() }) })
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('session-expired'))
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error || '匯出失敗，請再試一次')
      }
      const file = URL.createObjectURL(await response.blob()), link = document.createElement('a'), name = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1]
      link.href = file; link.download = name ? decodeURIComponent(name) : `backtest-${run}-trips.xlsx`
      link.click(); window.setTimeout(() => URL.revokeObjectURL(file), 1000)
    } catch (e) { setError(publicText((e as Error).message)) }
    finally { setBusy(false) }
  }
  return <div className="market-column-bar trip-column-bar">
    <button type="button" className="market-column-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>欄位設定</button>
    <span className="small-note">顯示 {shown.length + 1}／{layout.columns.length + 1} 欄</span>
    <button type="button" className="market-column-button" disabled={busy || waiting} title={waiting ? '打開的欄位算完後才能匯出' : '照目前的欄位、篩選與排序匯出，期末持倉在第二個工作表'} onClick={() => void download()}>{busy ? '匯出中…' : '匯出 Excel'}</button>
    {values.state === 'working' && <span className="small-note trip-values-state" role="status"><progress max={values.total || 1} value={values.total ? values.done : undefined} aria-hidden="true" />計算欄位數值{values.total > 0 && ` ${values.done}／${values.total} 檔`}…第一次打開要算，之後就直接顯示</span>}
    {values.state === 'running' && <span className="small-note" role="status">回測跑完後才有這些欄位的數值</span>}
    {values.state === 'failed' && <span className="small-note market-column-error" role="alert">{publicText(values.error)} <button type="button" className="link-button" onClick={values.retry}>再試一次</button></span>}
    {layout.error && <span className="small-note market-column-error" role="alert">{layout.error}</span>}
    {error && <span className="small-note market-column-error" role="alert">{error}</span>}
    {open && <ColumnPicker columns={layout.columns} onChange={layout.save} onClose={() => setOpen(false)} labels={tripColumnLabels} defaults={defaultTripColumns} fixed={['股票']}
      description="勾選要顯示的欄位；拖曳左側握把或按上移、下移調整順序。設定存在你的帳號，每一筆回測共用。布林位階以後的欄位會寫「進場 → 出場」，都是訊號當天收盤的數值，算法和快速選股相同；期末持倉寫「進場 → 最後一天」。" />}
  </div>
}

function One({ field, value }: { field: TradeValueKey; value: number | null }) {
  const v = shownValue(field, value)
  return <span className={v.level?.className ?? v.tone} title={v.note}>{v.text}</span>
}

/** A value's cell: at the entry → at the exit. */
export function TripValue({ field, all, symbol, from, to }: { field: TradeValueKey; all: TradeValues | null; symbol: string; from: string; to: string }) {
  if (!all) return <td className="trip-value muted">…</td>
  const [first, last] = [tradeValue(all, field, symbol, from), tradeValue(all, field, symbol, to)]
  if (first == null && last == null) return <td className="trip-value">—</td>
  return <td className="trip-value"><One field={field} value={first} /> → <One field={field} value={last} /></td>
}
