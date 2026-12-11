// The lines of the daily K's chip panels, as the 籌碼K線 app draws them: the
// 外資／投信／自營商 holdings (庫存), each on a scale of its own spanning the
// days on screen, and the 主力 running sum of net buying from the first day
// on screen, sharing the bars' zero (red above it, green below).

export type ChipLineMode = 'on' | 'off'
export const chipLineModes: [ChipLineMode, string][] = [['on', '顯示線'], ['off', '不顯示']]
export const chipLineKey = 'twstock:chip-trend-line'

// The choice is kept in the browser; the earlier 累計／5 日均 choices show it.
export function storedChipLine(): ChipLineMode {
  try { return localStorage.getItem(chipLineKey) === 'off' ? 'off' : 'on' } catch { return 'on' }
}

// runningSum gives the sum of each day on screen (start to end) from the
// first day on screen; a day without a figure has no point (the line
// breaks) and the sum goes on after it.
export function runningSum(values: (number | null | undefined)[], start: number, end: number): (number | null)[] {
  const out: (number | null)[] = []
  let sum = 0
  for (let i = start; i < end; i++) {
    const v = values[i]
    if (v == null || !Number.isFinite(v)) { out.push(null); continue }
    sum += v
    out.push(sum)
  }
  return out
}

// trendScale is the largest size the line reaches on screen; 1 when none.
export function trendScale(line: (number | null)[]): number {
  const max = Math.max(0, ...line.map(v => v == null ? 0 : Math.abs(v)))
  return max > 0 ? max : 1
}

// holdingRange is the span a holdings line is drawn over: the lowest and
// highest holdings on screen with a tenth more on each side; null without
// any.
export function holdingRange(line: (number | null)[]): {low: number; high: number} | null {
  const values = line.filter((v): v is number => v != null && Number.isFinite(v))
  if (!values.length) return null
  let low = Math.min(...values), high = Math.max(...values)
  if (high === low) { const pad = Math.max(Math.abs(high) * .01, 1); return {low: low - pad, high: high + pad} }
  const pad = (high - low) * .1
  return {low: low - pad, high: high + pad}
}

// trendPath draws a line, broken where a day has no point.
export function trendPath(line: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '', open = false
  line.forEach((v, i) => {
    if (v == null) { open = false; return }
    d += `${open ? 'L' : 'M'}${x(i).toFixed(2)},${y(v).toFixed(2)}`
    open = true
  })
  return d
}

// holdingLots writes holdings in lots to the share (three decimals), as the
// 籌碼K線 app does.
export const holdingLots = (lots: number | null | undefined) =>
  lots == null || !Number.isFinite(lots) ? '—' : lots.toLocaleString('zh-TW', {maximumFractionDigits: 3})

// holdingRatio is the holdings' share of the stock in percent: the exchange's
// published ratio for the foreign investors, the estimate over the share
// count otherwise (the holdings table's basis: the exchange's count, or the
// 籌碼K線 app's).
export function holdingRatio(lots: number | null | undefined, shares: number | null | undefined): number | null {
  if (lots == null || shares == null || !(shares > 0)) return null
  return lots * 1000 / shares * 100
}
