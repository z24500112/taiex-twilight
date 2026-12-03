// The Overview and Properties tabs of TradingView's Strategy Tester: the
// equity curve over the closed trades, and the strategy's inputs and
// declaration properties as the run used them.
import type { InputSchema, InputValue, StrategyTrade } from '@luxalgo/vela'

export type EquityPoint = { trade: number; time: number; equity: number; drawdown: number }

/** The account after each closed trade, in ledger order, starting from the
 *  initial capital; `drawdown` is the drop from the highest equity so far
 *  (zero or negative), as TradingView's equity and drawdown plots. */
export function equityCurve(trades: readonly StrategyTrade[], initialCapital: number): EquityPoint[] {
  const closed = trades.filter(trade => trade.exit && trade.pnl != null && Number.isFinite(trade.pnl))
  let equity = initialCapital, peak = initialCapital
  const points: EquityPoint[] = [{ trade: 0, time: closed[0]?.entry.time ?? 0, equity, drawdown: 0 }]
  closed.forEach((trade, index) => {
    equity += trade.pnl!
    peak = Math.max(peak, equity)
    points.push({ trade: index + 1, time: trade.exit!.time, equity, drawdown: equity - peak })
  })
  return points
}

// The option values Pine declares, as TradingView's Chinese interface names them.
const optionLabels: Record<string, string> = {
  fixed: '合約', 'strategy.fixed': '合約', cash_per_order: '現金', cash: '現金', 'strategy.cash': '現金',
  percent_of_equity: '權益百分比', 'strategy.percent_of_equity': '權益百分比',
  percent: '百分比', 'strategy.commission.percent': '百分比', 'commission.percent': '百分比',
  cash_per_contract: '每份合約現金', 'strategy.commission.cash_per_contract': '每份合約現金', 'commission.cash_per_contract': '每份合約現金',
  'strategy.commission.cash_per_order': '每筆訂單現金', 'commission.cash_per_order': '每筆訂單現金',
  FIFO: '先進先出', ANY: '任一',
}

/** One setting's value as the Properties tab shows it. */
export function settingText(input: Pick<InputSchema, 'type'>, value: InputValue | undefined): string {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'boolean') return value ? '開啟' : '關閉'
  if (typeof value === 'number') return Number.isFinite(value) ? value.toLocaleString('zh-TW', { maximumFractionDigits: 10 }) : '—'
  if (Array.isArray(value)) return value.map(item => optionLabels[String(item)] ?? String(item)).join('、')
  if (typeof value === 'object') return JSON.stringify(value)
  const text = String(value)
  return optionLabels[text] ?? text
}

// The strategy() properties the Strategy Tester's Properties tab lists, in
// its order; the display properties (lines kept, scale, …) stay in the
// indicator's settings.
export const strategyPropertyKeys = ['initial_capital', 'currency', 'default_qty_type', 'default_qty_value', 'pyramiding', 'commission_type',
  'commission_value', 'slippage', 'margin_long', 'margin_short', 'backtest_fill_limits_assumption', 'close_entries_rule', 'risk_free_rate',
  'process_orders_on_close', 'calc_on_order_fills', 'calc_on_every_tick', 'use_bar_magnifier', 'fill_orders_on_standard_ohlc']

/** The strategy properties of a declaration-props schema, in Properties-tab order. */
export function strategyProperties(schema: readonly InputSchema[]): InputSchema[] {
  return strategyPropertyKeys.flatMap(key => schema.filter(input => input.key === key))
}

/** The rows of one Properties section: each setting's title and the value the
 *  run used, an override where there is one, else its declared default. */
export function settingRows(schema: readonly InputSchema[], values: Record<string, InputValue>, skip: (key: string) => boolean = () => false): [string, string][] {
  return schema.filter(input => !skip(input.key))
    .map(input => [input.title, settingText(input, input.key in values ? values[input.key] : input.defval)])
}
