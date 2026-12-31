// The columns of 回測結果's round trips after the stock, which stays first
// (條件值 stays last): which of them show and in which order, as each member
// arranges them (user, 2026-12-31: 「可以做像市場篩選欄位設定那樣」). The
// report's own columns show until hidden; the values of the days a trade was
// decided on (internal/research/trade_values.go) wait to be turned on, and
// are worked out only then.
import { normalizeColumns, type ColumnSetting } from './market-columns.ts'
import { bandwidthLevel, bandwidthText, type BandwidthLevel } from './bandwidth.ts'

export const tripOwnKeys = ['entry', 'exit', 'held_days', 'prices', 'shares', 'return', 'profit', 'reason', 'set'] as const
export const tradeValueKeys = [
  'boll_position', 'ma20_slope', 'bandwidth_lower', 'bandwidth', 'k', 'd', 'rsi', 'osc', 'bias', 'change_rate', 'volume_ratio',
  'foreign_capital5', 'trust_capital5', 'broker_capital5', 'foreign_trust_capital5', 'trust_days',
  'revenue_yoy', 'per', 'market_value', 'amount',
  'large_holder_change400', 'large_holder_change1000', 'margin_change',
] as const
export type TripOwnKey = typeof tripOwnKeys[number]
export type TradeValueKey = typeof tradeValueKeys[number]
export type TripColumnKey = TripOwnKey | TradeValueKey
export type TripColumnSetting = ColumnSetting<TripColumnKey>

export const tripColumnLabels: Record<TripColumnKey, string> = {
  entry: '進場', exit: '出場', held_days: '持有', prices: '進出價', shares: '張數', return: '報酬率', profit: '損益', reason: '出場原因', set: '套別（多套條件時）',
  boll_position: '布林位階', ma20_slope: '月線斜率', bandwidth_lower: '布林帶寬（下軌）', bandwidth: '布林帶寬（國際）', k: 'K 值', d: 'D 值', rsi: 'RSI（14 日）', osc: 'MACD 柱狀差值',
  bias: '20 日乖離率', change_rate: '當日漲跌幅', volume_ratio: '量比（對前 20 日均量）',
  foreign_capital5: '外資 5 日／股本', trust_capital5: '投信 5 日／股本', broker_capital5: '主力 5 日／股本', foreign_trust_capital5: '外投 5 日／股本', trust_days: '投信連續買賣超天數',
  revenue_yoy: '月營收年增率', per: '本益比', market_value: '市值', amount: '成交金額',
  large_holder_change400: '400 張大戶週增減（僅供參考）', large_holder_change1000: '1000 張大戶週增減（僅供參考）', margin_change: '融資增減',
}
/** A column's heading in the table: shorter than its line in 欄位設定. */
export const tripHeading = (key: TripColumnKey): string => key === 'set' ? '套別' : tripColumnLabels[key].replace('（僅供參考）', '').replace('（對前 20 日均量）', '').replace('（14 日）', '')

const values = new Set<string>(tradeValueKeys)
export const isTradeValue = (key: string): key is TradeValueKey => values.has(key)

export const defaultTripColumns: TripColumnSetting[] = [...tripOwnKeys, ...tradeValueKeys].map(key => ({ key, visible: !isTradeValue(key) }))
export const normalizeTripColumns = (saved: unknown): TripColumnSetting[] => normalizeColumns(saved, defaultTripColumns)

/** What GET /backtests/{id}/trade-values has when it is ready. */
export type TradeValues = { fields: string[]; last: string; values: Record<string, (number | null)[]> }

/** A stock's value on the day of a signal (or the backtest's last day); null where there is none. */
export function tradeValue(all: TradeValues | null | undefined, key: TradeValueKey, symbol: string, signal: string): number | null {
  if (!all) return null
  const at = all.fields.indexOf(key)
  return at < 0 ? null : all.values[`${symbol}|${signal}`]?.[at] ?? null
}

/** Two rows' order by a value: those without one come last either way. */
export function compareValues(a: unknown, b: unknown, desc: boolean): number {
  if (a == null || b == null) return a == null && b == null ? 0 : a == null ? 1 : -1
  const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
  return desc ? -c : c
}

const plain = (v: number, digits: number) => v.toLocaleString('zh-TW', { maximumFractionDigits: digits, minimumFractionDigits: digits })
/** What a value is shown as, the color of a rise or a fall it takes, and its color level. */
export type ShownValue = { text: string; tone?: 'up' | 'down'; level?: BandwidthLevel | null; note?: string }
// Signed, and colored by what is shown: one that rounds to zero is neither a rise nor a fall.
const plus = (v: number, digits: number, unit = ''): ShownValue => {
  const text = plain(v, digits), shown = Number(text.replaceAll(',', ''))
  return shown > 0 ? { text: '+' + text + unit, tone: 'up' } : shown < 0 ? { text: text + unit, tone: 'down' } : { text: plain(0, digits) + unit }
}
export function shownValue(key: TradeValueKey, v: number | null): ShownValue {
  if (v == null) return { text: '—' }
  switch (key) {
    // 布林位階: the middle band is 0, the bands ±10; past them the close is outside the channel.
    case 'boll_position': return { ...plus(v, 2), note: v > 10 ? '收盤在上軌之上' : v < -10 ? '收盤在下軌之下' : undefined }
    case 'bandwidth_lower': { const level = bandwidthLevel(v * 100); return { text: bandwidthText(v * 100) + '%', level, note: level?.title } }
    case 'bandwidth': return { text: bandwidthText(v * 100) + '%' }
    case 'k': case 'd': case 'rsi': return { text: plain(v, 1) }
    case 'per': return { text: plain(v, 2) }
    case 'osc': return plus(v, 2)
    case 'large_holder_change400': case 'large_holder_change1000': return { ...plus(v, 2), note: '百分點；公布時間未驗證，僅供參考' }
    case 'volume_ratio': return { text: plain(v, 2) + ' 倍' }
    case 'trust_days': return v === 0 ? { text: '0 天' } : { text: (v > 0 ? '買 ' : '賣 ') + plain(Math.abs(v), 0) + ' 天', tone: v > 0 ? 'up' : 'down' }
    case 'market_value': return { text: plain(v / 1e8, v < 1e10 ? 1 : 0) + ' 億' }
    case 'amount': return { text: plain(v / 1e8, 2) + ' 億' }
    case 'margin_change': return plus(v, 0, ' 張')
    case 'ma20_slope': case 'foreign_capital5': case 'trust_capital5': case 'broker_capital5': case 'foreign_trust_capital5': return plus(v * 100, 3, '%')
    default: return plus(v * 100, 2, '%')
  }
}
