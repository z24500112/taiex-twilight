import {themed} from './theme-colors.ts'
import { finiteNumber, formatPrice, type NullableNumber } from './chart.ts'

export interface ExtremaCandle {
  date?: string
  start?: string
  high: NullableNumber
  low: NullableNumber
  close: NullableNumber
  confirmed_no_trades?: boolean
}
export interface CandleExtremum {
  kind: 'high' | 'low'
  key: string
  index: number
  price: number
}

/** Half-open visible window; retain original indices, including timeline gaps. */
export function visibleExtrema(rows: readonly (ExtremaCandle | null)[], start = 0, end = rows.length): CandleExtremum[] {
  let high: CandleExtremum | undefined, low: CandleExtremum | undefined
  for (let index = Math.max(0, Math.ceil(start)); index < Math.min(rows.length, end); index++) {
    const row = rows[index]
    if (!row || row.confirmed_no_trades) continue
    const h = finiteNumber(row.high), l = finiteNumber(row.low), c = finiteNumber(row.close)
    if (h == null || l == null || c == null || c <= 0 || l <= 0 || h < l) continue
    const key = row.start ?? row.date ?? ''
    // Equal extrema belong to the latest (rightmost) visible candle.
    if (!high || h >= high.price) high = { kind: 'high', key, index, price: h }
    if (!low || l <= low.price) low = { kind: 'low', key, index, price: l }
  }
  return high && low ? [high, low] : []
}

export const EXTREMA_FONT = 'Consolas, "SFMono-Regular", monospace'
// Read in the current colour theme (theme-colors.ts); the values are the dark theme's.
export const EXTREMA_STYLE = themed({ high: '#ee7f87', low: '#62c7aa', background: '#0b1521', text: '#eef3fa' })
export interface ExtremaAnchor extends CandleExtremum { x: number; y: number }
export interface ExtremaRect { x: number; y: number; width: number; height: number }
export interface ExtremaLabel extends ExtremaAnchor {
  text: string
  box: ExtremaRect
  leader: number[][]
}
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
function overlaps(a: ExtremaRect, b: ExtremaRect) {
  return a.x < b.x + b.width + 4 && a.x + a.width + 4 > b.x && a.y < b.y + b.height + 4 && a.y + a.height + 4 > b.y
}

/** Shared pixel layout for SVG and ECharts. Labels stay inside the price plot. */
export function layoutExtrema(anchors: ExtremaAnchor[], plot: ExtremaRect): ExtremaLabel[] {
  if (plot.width < 1 || plot.height < 1) return []
  const inset = 3, height = 24, gap = 12
  const left = plot.x + inset, top = plot.y + inset
  const right = plot.x + plot.width - inset, bottom = plot.y + plot.height - inset
  const placed: ExtremaLabel[] = []
  for (const anchor of anchors) {
    if (!Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue
    const text = `${anchor.kind === 'high' ? '高' : '低'} ${formatPrice(anchor.price)}`
    // Chinese prefix is full width; the remaining characters use a 12px monospace font.
    const width = Math.ceil(12 + (text.length - 1) * 7.4 + 16)
    const preferredY = anchor.kind === 'high' ? anchor.y - gap - height : anchor.y + gap
    const alternateY = anchor.kind === 'high' ? anchor.y + gap : anchor.y - gap - height
    const xs = anchor.x + gap + width <= right
      ? [anchor.x + gap, anchor.x - gap - width]
      : [anchor.x - gap - width, anchor.x + gap]
    const ys = [preferredY, alternateY,
      ...placed.flatMap(p => [p.box.y + p.box.height + 5, p.box.y - height - 5]), top, bottom - height]
    const candidates = ys.flatMap(y => xs.map(x => ({
      x: clamp(x, left, right - width), y: clamp(y, top, bottom - height), width, height,
    })))
    const box = candidates.find(candidate => placed.every(p => !overlaps(candidate, p.box))) ?? candidates[0]
    const edgeX = anchor.x < box.x ? box.x : anchor.x > box.x + width ? box.x + width : clamp(anchor.x, box.x + 6, box.x + width - 6)
    const edgeY = anchor.y < box.y ? box.y : anchor.y > box.y + height ? box.y + height : clamp(anchor.y, box.y + 5, box.y + height - 5)
    placed.push({ ...anchor, text, box, leader: [[anchor.x, anchor.y], [(anchor.x + edgeX) / 2, edgeY], [edgeX, edgeY]] })
  }
  return placed
}
