import { useEffect, useRef } from 'react'
import { labels, type Row } from '../api'
import { intervalLots } from './DirectionMetrics'
import './DirectionDialog.css'

export type DirectionColumn = '短線方向' | '%短線方向'
export type SelectedDirection = { column: DirectionColumn; stock: Row; date: string; ruleID: number; trigger: HTMLButtonElement }

export function directionLabel(value: string) {
  return value === 'bearish' ? '偏空' : labels[value] || '未判定'
}

const periods = [1, 5, 10, 20]
const numbers = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 3 })
const signed = (text: string) => text.replace('-', '−')
const numberText = (value: number | undefined) => value == null ? '—' : signed(numbers.format(value))

// Increase precision only when rounding would hide a distinction used by the formula.
function percentageValues(values: (number | undefined)[]) {
  const distinct = [...new Set([0, ...values.filter((v): v is number => v != null)])]
  const display = (f: Intl.NumberFormat) => values.map(v => v == null ? '—' : signed(f.format(v)))
  for (const digits of [4, 8, 12, 16, 20]) {
    const f = new Intl.NumberFormat('zh-TW', { style: 'percent', maximumFractionDigits: digits })
    if (distinct.every(v => v === 0 || f.format(Math.abs(v)) !== f.format(0)) &&
        new Set(distinct.map(v => f.format(v))).size === distinct.length) return display(f)
  }
  return display(new Intl.NumberFormat('zh-TW', { style: 'percent', notation: 'scientific', maximumSignificantDigits: 17 }))
}

function directionFormulas(stock: Row, percent: boolean) {
  const m = stock.metrics || {}
  const lots = !percent && stock.direction_basis === intervalLots
  const broker = periods.map(n => m[lots ? 'broker_lots_' + n : 'm' + n])
  const values = lots ? broker.map(numberText) : percentageValues(broker)
  const [trust, minimum] = percentageValues([m.trust_ratio, stock.direction_trust_min])
  const [m1, m5, m10, m20] = values
  return [
    {key:'A', name:'主力同步買進', note:percent ? '主1、主5、主10、主20（期間主力淨買超股數 ÷ 同期成交股數）' : '主1、主5、主10、主20',
      formula:values.join(' ＞ ') + (lots ? ' 張' : '')},
    {key:'B', name:'主力投信買進', formula:`主買天 ${numberText(m.broker_days)} > 0 或投買天 ${numberText(m.trust_days)} > 0`},
    {key:'C', name:'投信%0-2', formula:`投信比例 ${trust} ≥ ${minimum} 或 ${trust} = 0%`},
    {key:'D', name:'主力同步賣出', note:'=AND([@主1]<[@主5], [@主5]<[@主10], [@主10]<[@主20])',
      formula:`AND(${m1} < ${m5}, ${m5} < ${m10}, ${m10} < ${m20})` + (lots ? '（張）' : '')},
  ]
}

export function DirectionDialog({ selection, onClose }: { selection: SelectedDirection; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const { column, stock, date, ruleID, trigger } = selection
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger.isConnected) trigger.focus({preventScroll:true})
    }
  }, [trigger])

  const percent = column === '%短線方向'
  const direction = percent ? stock.percent_direction?.direction ?? 'insufficient' : stock.direction
  const conditions = percent ? stock.percent_direction?.conditions : stock.direction_conditions
  const missing = percent ? stock.percent_direction?.missing || [] :
    (stock.missing || []).filter((name: string) => /^(主(1|5|10|20)(區間淨張數)?|主買天|投買天|當日投信比例)$/.test(name))
  const conclusion: Record<string, string> = {
    bullish: 'A=TRUE、B=TRUE、C=TRUE',
    bearish: 'A=FALSE、B=FALSE、C=FALSE、D=TRUE',
    neutral: '偏多、偏空條件皆未成立',
    insufficient: missing.length ? '缺少' + missing.join('、') : '此日期與規則尚無完整的方向判定。',
  }
  const unavailable = direction === 'not_applicable'
  return <dialog ref={ref} className="direction-dialog" aria-labelledby="direction-dialog-title"
    onCancel={e => { e.preventDefault(); onClose() }}
    onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="direction-surface">
      <header><div>
        <h2 id="direction-dialog-title">{stock.name}（{stock.symbol}）{column}</h2>
        <p>{date || '日期未定'} · 規則 #{ruleID || '—'} · <strong>{directionLabel(direction)}</strong></p>
      </div><button type="button" className="icon-button" aria-label={'關閉' + column + '明細'} onClick={onClose}>✕</button></header>
      {unavailable ? <p className="direction-unavailable">{stock.kind === 'etf' ? 'ETF' : '此標的'}不適用短線方向判定。</p> : <>
        <dl className="direction-conditions">{directionFormulas(stock, percent).map(({key, name, note, formula}) => {
          const result = conditions?.[key]
          return <div key={key} className="direction-condition"><dt>{key}．{name}</dt>
            <dd className="direction-result" data-result={result}>{result === true ? 'TRUE' : result === false ? 'FALSE' : '未判定'}</dd>
            <dd className="direction-formula">{note && <small>{note}</small>}{formula}</dd>
          </div>
        })}</dl>
        <footer><strong>{direction === 'insufficient' ? '未判定' : '判定為' + directionLabel(direction)}</strong>
          <span>{conclusion[direction]}</span></footer>
      </>}
    </div>
  </dialog>
}
