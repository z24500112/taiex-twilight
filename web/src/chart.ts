import {tone} from './theme-colors.ts'
export function movingAverage(values: (number | null)[], period: number): (number | null)[] {
  if (!Number.isInteger(period) || period < 1) return values.map(() => null)
  const valid = (value: number | null): value is number => value != null && Number.isFinite(value)
  const result: (number | null)[] = []
  let sum = 0, missing = 0
  for (let index = 0; index < values.length; index++) {
    const value = values[index]
    if (valid(value)) sum += value
    else missing++
    if (index >= period) {
      const removed = values[index - period]
      if (valid(removed)) sum -= removed
      else missing--
    }
    result.push(index >= period - 1 && missing === 0 ? sum / period : null)
  }
  return result
}

// Each colour reads in the current theme (theme-colors.ts); the values are the dark theme's.
export const MOVING_AVERAGES = ([
  { period: 5, color: '#8fc8ff' },
  { period: 10, color: '#bba0ee' },
  { period: 20, color: '#dec18c' },
  { period: 60, color: '#79cfb0' },
  { period: 120, color: '#ed9db0' },
  { period: 240, color: '#eaa871' },
] as const).map(({period, color}) => ({period, get color() { return tone(color) }}))


export type NullableNumber = number | string | null | undefined
export interface CandleRow {
  date: string
  open: NullableNumber
  high: NullableNumber
  low: NullableNumber
  close: NullableNumber
  previous_average?: NullableNumber
  volume: NullableNumber
  non_block_volume?: NullableNumber
  volume_basis?: 'twse_non_block'|'tpex_non_block'|'source'|'provisional'|'unverified'
  change: NullableNumber
  market?: string
  foreign_net?: NullableNumber
  broker_net?: NullableNumber
  trust_net?: NullableNumber
  provisional?: boolean
  confirmed_no_trades?: boolean
  gap_before?: boolean
}
export interface PriceHistoryResponse {
  items: CandleRow[]
  basis: string
  history: 'all' | 'range'
  available_from: string | null
  available_to: string | null
  total: number
}
/** A day without a price: no trade at all, or only odd lots or a block. It has no candle and breaks no indicator, as on TradingView. */
export function untradedDay(row: Pick<CandleRow,'close'|'volume'|'confirmed_no_trades'>): boolean {
  return !!row.confirmed_no_trades || (finiteNumber(row.close) === 0 && (finiteNumber(row.volume) ?? 0) > 0)
}
export function candleAverages(rows: CandleRow[], period = 20): Map<string, number | null> {
  const result = new Map<string, number | null>()
  let window: number[] = []
  for (const row of rows) {
    if (row.gap_before) window = []
    const close = finiteNumber(row.close)
    if (untradedDay(row)) { result.set(row.date, null); continue }
    if (close == null || close <= 0) window = []
    else window.push(close)
    if (window.length > period) window.shift()
    result.set(row.date, period > 0 && window.length === period ? window.reduce((a,b)=>a+b,0)/period : null)
  }
  return result
}
export interface PlottableCandle extends CandleRow {
  high: number
  low: number
  close: number
}
export function finiteNumber(value: NullableNumber): number | null {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}
export function plottableCandles(rows: CandleRow[]): PlottableCandle[] {
  return rows.flatMap(row => {
    const high = finiteNumber(row.high), low = finiteNumber(row.low), close = finiteNumber(row.close)
    return row.confirmed_no_trades || high == null || low == null || close == null || close <= 0 || low <= 0 || high < low
      ? [] : [{ ...row, high, low, close }]
  })
}
/** Percentage points, using the reference implied by the source's daily change. */
export function changePercent(close: NullableNumber, change: NullableNumber): number | null {
  const c = finiteNumber(close), d = finiteNumber(change)
  if (c == null || d == null || c - d <= 0) return null
  const value = d / (c - d) * 100
  return Number.isFinite(value) ? value : null
}
function rounded(value: number, digits: number): number {
  const n = Number(value.toFixed(digits))
  return Object.is(n, -0) ? 0 : n
}
export function formatPrice(value: NullableNumber): string {
  const n = finiteNumber(value)
  return n == null ? '—' : rounded(n, 2).toLocaleString('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
export function formatSigned(value: NullableNumber): string {
  const n = finiteNumber(value)
  if (n == null) return '—'
  const v = rounded(n, 2)
  return (v > 0 ? '+' : v < 0 ? '−' : '') + formatPrice(Math.abs(v))
}
export function formatChangePercent(close: NullableNumber, change: NullableNumber): string {
  const value = changePercent(close, change)
  return value == null ? '—' : formatSigned(value) + '%'
}
export function formatLots(shares: NullableNumber): string {
  const n = finiteNumber(shares)
  return n == null || n < 0 ? '—' : (n / 1000).toLocaleString('zh-TW', { maximumFractionDigits: 3 })
}
export function formatNetLots(shares: NullableNumber): string {
  const n = finiteNumber(shares)
  if (n == null) return '—'
  return (n < 0 ? '−' : n > 0 ? '+' : '') + formatLots(Math.abs(n))
}
export function formatInstitutionLots(shares: NullableNumber): string {
  const value = finiteNumber(shares)
  if (value == null) return '—'
  const lots = Math.round(Math.abs(value) / 1000)
  return (lots === 0 ? '' : value < 0 ? '−' : '+') + lots.toLocaleString('zh-TW')
}
export function changeTone(value: NullableNumber): 'up' | 'down' | 'muted' {
  const n = finiteNumber(value)
  return n == null || n === 0 ? 'muted' : n > 0 ? 'up' : 'down'
}
export interface QuoteField { key: string; label: string; value: string; unit: string; tone?: string; note?: string; title?: string }
export function quoteFields(row: CandleRow): QuoteField[] {
  const percent = changePercent(row.close, row.change)
  const fields: QuoteField[] = [
    { key: 'open', label: '開盤', value: formatPrice(row.market === 'emerging' ? null : row.open), unit: '元' },
    { key: 'high', label: '最高', value: formatPrice(row.high), unit: '元' },
    { key: 'low', label: '最低', value: formatPrice(row.low), unit: '元' },
    { key: 'close', label: row.provisional ? '最新價' : '收盤', value: formatPrice(row.close), unit: '元' },
    { key: 'volume', label: '成交量', value: formatLots(row.volume), unit: '張' },
    { key: 'change', label: '漲跌金額', value: formatSigned(row.change), unit: '元', tone: changeTone(row.change) },
    { key: 'change_percent', label: '漲跌幅', value: formatSigned(percent), unit: '%', tone: changeTone(percent) },
  ]
  if (row.market === 'emerging') fields.push({ key: 'previous_average', label: '前日均價', value: formatPrice(row.previous_average), unit: '元' })
  if (row.provisional) fields.push({key:'source',label:'來源',value:'即時暫存／未校正',unit:''})
  return fields
}
/** A view-only candle. Official history always wins; this never enters SOP data. */
export function withLiveDay(rows: CandleRow[], quote: Record<string, any> | undefined, analysisDate: string, currentDate: string): CandleRow[] {
  if (!quote || analysisDate !== currentDate || quote.trading_date !== currentDate || rows.some(r => r.date.slice(0,10) === currentDate) || finiteNumber(quote.close) == null) return rows
  return [...rows,{date:currentDate,open:quote.open,high:quote.high,low:quote.low,close:quote.close,volume:quote.total_volume,change:quote.change,market:quote.market,provisional:true}]
}
export interface CandleSelection { hoverDate: string | null; pinnedDate: string | null }
export type SelectionAction =
  | { type: 'hover'; date: string | null }
  | { type: 'pin'; date: string }
  | { type: 'focus'; date: string }
  | { type: 'leave' | 'clear' }
  | { type: 'sync'; dates: string[] }
export const emptySelection: CandleSelection = { hoverDate: null, pinnedDate: null }
export function candleSelectionReducer(state: CandleSelection, action: SelectionAction): CandleSelection {
  switch (action.type) {
    case 'hover': return state.pinnedDate || state.hoverDate === action.date ? state : { ...state, hoverDate: action.date }
    case 'pin': return state.pinnedDate === action.date ? emptySelection : { hoverDate: null, pinnedDate: action.date }
    case 'focus': return { hoverDate: null, pinnedDate: action.date }
    case 'leave': return state.hoverDate == null ? state : { ...state, hoverDate: null }
    case 'clear': return emptySelection
    case 'sync': {
      const has = new Set(action.dates)
      const hoverDate = state.hoverDate && has.has(state.hoverDate) ? state.hoverDate : null
      const pinnedDate = state.pinnedDate && has.has(state.pinnedDate) ? state.pinnedDate : null
      return hoverDate === state.hoverDate && pinnedDate === state.pinnedDate ? state : { hoverDate, pinnedDate }
    }
  }
}
export function selectedCandleIndex(rows: { date: string }[], selection: CandleSelection): number {
  if (!rows.length) return -1
  const date = selection.pinnedDate ?? selection.hoverDate
  const found = date ? rows.findIndex(row => row.date === date) : -1
  return found < 0 ? rows.length - 1 : found
}
export interface PlotBounds { width: number; height: number; left: number; right: number; top: number; bottom: number }
export function candleAtPoint(px: number, py: number, plot: PlotBounds, count: number): number | null {
  const plotWidth = plot.width - plot.left - plot.right
  if (!count || plotWidth <= 0 || !Number.isFinite(px) || !Number.isFinite(py) ||
    px < plot.left || px > plot.width - plot.right || py < plot.top || py > plot.height - plot.bottom) return null
  return Math.min(count - 1, Math.floor((px - plot.left) / plotWidth * count))
}
export function placeTooltip(anchor: { x: number; y: number }, canvas: { width: number; height: number }, size: { width: number; height: number }) {
  const padding = 8, gap = 16
  function position(pointer: number, extent: number, length: number) {
    const end = Math.max(padding, extent - length - padding)
    if (pointer + gap <= end) return Math.max(padding, pointer + gap)
    if (pointer - length - gap >= padding) return Math.min(end, pointer - length - gap)
    // In a narrow panel neither side fits. Follow the cursor within the space available.
    const fraction = Math.max(0, Math.min(1, pointer / Math.max(1, extent)))
    return padding + fraction * (end - padding)
  }
  return { x: position(anchor.x, canvas.width, size.width), y: position(anchor.y, canvas.height, size.height) }
}

