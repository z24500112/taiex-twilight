// The Pine Screener's table and filters, as measured on TradingView's Pine
// Screener (web/pine-screener.md): which outputs are columns and filters,
// how values read, and when a filter holds. The server stores each stock's
// last two bars of every output (internal/pinescreen); the page applies these
// rules to them.

type Value = number | null
export type ScreenCandle = {time: number; open: Value; high: Value; low: Value; close: Value; volume: Value}
export type ScreenPlot = {id: string; title: string; screener: boolean; precision?: number; format?: string; value: Value; previous: Value}
export type ScreenAlert = {title: string; value: boolean; previous: boolean | null}
export type ScreenRow = {symbol: string; name: string; market: string; status: string; error?: string
  ticker?: string; time?: number; bar?: ScreenCandle; previous_bar?: ScreenCandle; plots?: ScreenPlot[]; alerts?: ScreenAlert[]}
export type ScreenColumn = {id: string; title: string; screener: boolean; precision?: number; format?: string}

/** TradingView's Pine Screener timeframes, with the site's labels. */
export const screenTimeframes: [string, string][] = [['1','1 分'],['5','5 分'],['15','15 分'],['30','30 分'],
  ['60','1 小時'],['120','2 小時'],['240','4 小時'],['1D','日'],['1W','週'],['1M','月']]

/** Every output of the script, in source order, from the first stock it ran on. */
export function screenColumns(rows: ScreenRow[]): {columns: ScreenColumn[]; alerts: string[]} {
  const sample = rows.find(row => row.plots)
  return {columns: (sample?.plots ?? []).map(({id,title,screener,precision,format}) => ({id,title,screener,precision,format})),
    alerts: (sample?.alerts ?? []).map(alert => alert.title)}
}

/** The default columns: the first 10 outputs whose display includes display.pine_screener. */
export const defaultColumns = (columns: ScreenColumn[]) => columns.filter(column => column.screener).slice(0, 10).map(column => column.id)

/** The filter templates: the first 10 outputs, whatever their display, then the first 2 alertcondition() calls. */
export function filterTemplates(columns: ScreenColumn[], alerts: string[]) {
  return {plots: columns.slice(0, 10).map(column => column.id), alerts: alerts.slice(0, 2)}
}

const grouped = (value: number, digits: number, least = digits) => value.toLocaleString('en-US', {minimumFractionDigits: least, maximumFractionDigits: digits})
const sign = (text: string) => text.replace(/^-/, '−')

/** A cell as the Pine Screener writes it: two decimals with grouping, a
 *  declared precision, K and M for format.volume (up to two decimals, then a
 *  space), and — for na. */
export function formatScreenValue(value: Value | undefined, column: Pick<ScreenColumn,'precision'|'format'>) {
  if (value == null || !Number.isFinite(value)) return '—'
  if (column.format === 'volume') {
    const size = Math.abs(value)
    for (const [unit, scale] of [['B', 1e9], ['M', 1e6], ['K', 1e3]] as const)
      if (size >= scale) return sign(grouped(value / scale, 2, 0)) + ' ' + unit
  }
  if (column.format === 'percent') return sign(grouped(value, column.precision ?? 2)) + '%'
  return sign(grouped(value, column.precision ?? 2))
}

export const screenOperators = [
  ['above','大於'],['above_or_equal','大於等於'],['below','小於'],['below_or_equal','小於等於'],
  ['above_pct','高於 %'],['below_pct','低於 %'],['crosses','穿越'],['crosses_up','向上穿越'],['crosses_down','向下穿越'],
  ['between','介於'],['outside','介於外'],['equal','等於'],
] as const
export type ScreenOperator = typeof screenOperators[number][0]
/** The percentage ranges TradingView offers for Above % and Below %. */
export const percentRanges: [number, number | null][] = [[0,3],[0,5],[0,10],[0,20],[0,30],
  ...[3,5,10,15,20,30,40,50,60,70,80,90,100,120,150,200,300,500].map(n => [n, null] as [number, null])]
export const percentRangeLabel = ([low, high]: [number, number | null]) => high === null ? low + '% 以上' : low + '% 到 ' + high + '%'

export type ScreenOperand = {kind: 'value'; value: number} | {kind: 'open' | 'high' | 'low' | 'close'} | {kind: 'plot'; id: string}
export type ScreenFilter =
  | {kind: 'plot'; plot: string; operator: ScreenOperator; operand: ScreenOperand; upper?: number; range?: [number, number | null]}
  | {kind: 'alert'; alert: string}

function operandValues(row: ScreenRow, operand: ScreenOperand): [Value, Value] {
  if (operand.kind === 'value') return [operand.value, operand.value]
  if (operand.kind === 'plot') {
    const plot = row.plots?.find(p => p.id === operand.id)
    return [plot?.value ?? null, plot?.previous ?? null]
  }
  return [row.bar?.[operand.kind] ?? null, row.previous_bar?.[operand.kind] ?? null]
}

// Values that agree to about 1e-9 of their size compare equal: a ratio
// three percent above a price reads as three percent, not a hair above.
const tolerance = (a: number, b: number) => 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
const atLeast = (a: number, b: number) => a > b - tolerance(a, b)
const atMost = (a: number, b: number) => a < b + tolerance(a, b)

/** Whether a stock passes a filter. A missing value fails every comparison;
 *  a stock the script failed on stays in every result, as on TradingView. */
export function passes(row: ScreenRow, filter: ScreenFilter): boolean {
  if (row.status !== 'matched') return true
  if (filter.kind === 'alert') return row.alerts?.find(alert => alert.title === filter.alert)?.value === true
  const plot = row.plots?.find(p => p.id === filter.plot)
  const value = plot?.value ?? null, previous = plot?.previous ?? null
  const [other, before] = operandValues(row, filter.operand)
  if (value === null || other === null) return false
  switch (filter.operator) {
    case 'above': return value > other
    case 'above_or_equal': return atLeast(value, other)
    case 'below': return value < other
    case 'below_or_equal': return atMost(value, other)
    case 'equal': return Math.abs(value - other) <= tolerance(value, other)
    case 'between': case 'outside': {
      const upper = filter.upper ?? other, low = Math.min(other, upper), high = Math.max(other, upper)
      const inside = atLeast(value, low) && atMost(value, high)
      return filter.operator === 'between' ? inside : !inside
    }
    case 'above_pct': case 'below_pct': {
      if (other === 0) return false
      const change = (filter.operator === 'above_pct' ? value - other : other - value) / Math.abs(other) * 100
      const [low, high] = filter.range ?? [0, 3]
      return atLeast(change, low) && (high === null || atMost(change, high))
    }
    case 'crosses': case 'crosses_up': case 'crosses_down': {
      if (previous === null || before === null) return false
      const up = value > other && previous <= before, down = value < other && previous >= before
      return filter.operator === 'crosses_up' ? up : filter.operator === 'crosses_down' ? down : up || down
    }
  }
}

/** The stocks that pass every filter (all must hold). */
export const screenRows = (rows: ScreenRow[], filters: ScreenFilter[]) => rows.filter(row => filters.every(filter => passes(row, filter)))

/** Sorting by a column keeps stocks without a value, and failed ones, last. */
export function sortScreenRows(rows: ScreenRow[], column: string | null, descending: boolean) {
  if (!column) return rows
  const key = (row: ScreenRow) => column === 'symbol' ? null : row.plots?.find(p => p.id === column)?.value ?? null
  return [...rows].sort((a, b) => {
    if (column === 'symbol') return descending ? b.symbol.localeCompare(a.symbol) : a.symbol.localeCompare(b.symbol)
    const x = key(a), y = key(b)
    if (x === null || y === null) return x === y ? a.symbol.localeCompare(b.symbol) : x === null ? 1 : -1
    return descending ? y - x : x - y
  })
}

/** A filter's label on its pill, as TradingView shortens it. */
export function filterLabel(filter: ScreenFilter, columns: ScreenColumn[]) {
  if (filter.kind === 'alert') return filter.alert + '：成立'
  const title = (id: string) => columns.find(column => column.id === id)?.title ?? id
  const operand = filter.operand.kind === 'value' ? String(filter.operand.value)
    : filter.operand.kind === 'plot' ? title(filter.operand.id) : priceNames[filter.operand.kind]
  const operator = screenOperators.find(([id]) => id === filter.operator)?.[1] ?? filter.operator
  if (filter.operator === 'between' || filter.operator === 'outside') return `${title(filter.plot)} ${operator} ${operand}–${filter.upper ?? operand}`
  if (filter.operator === 'above_pct' || filter.operator === 'below_pct')
    return `${title(filter.plot)} ${operator.replace(' %','')} ${operand} ${percentRangeLabel(filter.range ?? [0,3])}`
  return `${title(filter.plot)} ${operator} ${operand}`
}
export const priceNames = {open: '開盤價', high: '最高價', low: '最低價', close: '收盤價'} as const

/** A CSV of the shown rows and columns, with a byte-order mark for Excel. */
export function screenCSV(rows: ScreenRow[], columns: ScreenColumn[]) {
  // Text that a spreadsheet would read as a formula starts with a quote mark.
  const cell = (text: string) => {
    const safe = /^[=+@]/.test(text) || /^-(?![\d.])/.test(text) ? "'" + text : text
    return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe
  }
  const lines = [['代號', '名稱', ...columns.map(column => column.title), '錯誤'].map(cell).join(',')]
  for (const row of rows) lines.push([row.symbol, row.name, ...columns.map(column => {
    const value = row.plots?.find(p => p.id === column.id)?.value
    return value == null ? '' : String(value)
  }), row.error ?? ''].map(cell).join(','))
  return '﻿' + lines.join('\r\n') + '\r\n'
}

/** FTSE TWSE Taiwan 50 as TradingView's TW50 list showed it on 2026-12-06. */
export const taiwan50 = {asOf: '2026-12-06', symbols: ['1101','1216','1301','1303','1326','1402','1590','1605','2002','2207','2303','2308',
  '2317','2327','2330','2357','2379','2382','2395','2408','2412','2454','2603','2609','2615','2801','2880','2881','2882','2883','2884',
  '2885','2886','2887','2890','2891','2892','2912','3008','3034','3037','3045','3711','4904','4938','5871','5876','5880','6505','9910']}
