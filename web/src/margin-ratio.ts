// The margin ratio indicator (/indicators/{symbol}/margin-ratio): margin (融資)
// and short (融券) balances as a percentage of the exchanges' issued shares,
// graded by the levels an administrator sets for each capital tier, and the
// stock's average margin ratio on its latest twelve confirmed swing highs.
import type {TechnicalPoint} from './technical.ts'

type Value = number | null | undefined
const present = (v: Value): v is number => v != null && Number.isFinite(Number(v))

export type MarginLevels = {danger: number; extreme: number; floor: number}
// MarginChartLevels are the levels the chart draws, with the tier they are for.
export type MarginChartLevels = MarginLevels & {tierName: string; count: number}
export type MarginRatioItem = {
  date: string
  margin?: Value; short?: Value; issued?: Value; issued_date?: string
  margin_ratio?: Value; short_ratio?: Value; level?: string
  baseline_date?: string; baseline_ratio?: Value
  average_high?: Value; average_count?: number; average_from?: string
}
export type MarginHigh = {date: string; price: number; margin_ratio?: Value; short_ratio?: Value; confirmed_on: string; counted: boolean}

export const marginLevelNames: Record<string, {label: string; badge: string}> = {
  normal: {label: '正常', badge: 'hold'},
  danger: {label: '危險', badge: 'partial'},
  extreme: {label: '極度危險', badge: 'bearish'},
}

// ratioText shows a ratio already in percent with two decimals.
export function ratioText(v: Value): string {
  return present(v) ? Number(v).toFixed(2) + '%' : '—'
}

// highLabel is a swing high's label on the K-line: 資 7.49%｜券 0.22%.
export function highLabel(h: MarginHigh): string {
  return `資 ${ratioText(h.margin_ratio)}｜券 ${ratioText(h.short_ratio)}`
}

// hundredths is a percentage as shown, in hundredths of a percent.
const hundredths = (v: number) => Math.round(v * 100)

export type MarginTrend = {points: number; label: string; tone: string}

// marginTrend reads the ratio's move from the baseline day as the two shown
// ratios differ: a fall means retail investors' margin shrank, relatively
// safe.
export function marginTrend(item: Pick<MarginRatioItem, 'margin_ratio' | 'baseline_ratio'> | undefined): MarginTrend | null {
  if (!present(item?.margin_ratio) || !present(item?.baseline_ratio)) return null
  const diff = hundredths(Number(item.margin_ratio)) - hundredths(Number(item.baseline_ratio))
  if (diff < 0) return {points: diff / 100, label: '下降，相對安全', tone: 'down'}
  if (diff > 0) return {points: diff / 100, label: '上升，需留意', tone: 'up'}
  return {points: 0, label: '持平', tone: ''}
}

// signedPoints shows a change in percentage points with its sign.
export function signedPoints(v: number | null | undefined): string {
  if (v == null) return '—'
  return (v > 0 ? '+' : v < 0 ? '-' : '') + Math.abs(v).toFixed(2)
}

// attachMarginRatio adds each day's ratios and average high to the chart's
// points, for the 資券占股本比例 panel.
export function attachMarginRatio(points: Map<string, TechnicalPoint>, items: MarginRatioItem[]): Map<string, TechnicalPoint> {
  if (!items.length) return points
  const byDate = new Map(items.map(i => [i.date.slice(0, 10), i]))
  const out = new Map<string, TechnicalPoint>()
  for (const [key, p] of points) {
    const i = byDate.get(key.slice(0, 10))
    out.set(key, i ? {...p, marginRatio: present(i.margin_ratio) ? Number(i.margin_ratio) : null, shortRatio: present(i.short_ratio) ? Number(i.short_ratio) : null,
      marginAverageHigh: present(i.average_high) ? Number(i.average_high) : null, marginLevel: i.level || ''} : p)
  }
  return out
}

export type HighLabel = {key: string; x: number; y: number; width: number; text: string; high: MarginHigh}

export type Box = {x: number; y: number; width: number; height: number}

// layoutHighLabels places the counted highs' labels above their bars,
// moving a label one line up when it would cover the one before or a box
// already drawn (the visible high and low marks), then beside that box, and
// leaving it out when none of these is free.
export function layoutHighLabels(highs: MarginHigh[], xOf: (date: string) => number | null, yOf: (price: number) => number,
  plot: {left: number; right: number; top: number}, blocked: Box[] = [], charWidth = 6.2, line = 14): HighLabel[] {
  const placed: HighLabel[] = []
  const sorted = highs.filter(h => h.counted).map(h => ({h, x: xOf(h.date)})).filter((v): v is {h: MarginHigh; x: number} => v.x != null).sort((a, b) => a.x - b.x)
  for (const {h, x} of sorted) {
    const text = highLabel(h)
    const width = text.length * charWidth
    const left = Math.min(Math.max(x - width / 2, plot.left), plot.right - width)
    const base = Math.max(yOf(h.price) - 8, plot.top + line)
    // A label's text sits on y: it covers y - 11 to y + 3.
    const covers = (a: {x: number; y: number}, b: Box) => a.x < b.x + b.width && b.x < a.x + width && a.y - 11 < b.y + b.height && b.y < a.y + 3
    const free = (c: {x: number; y: number}) => c.x >= plot.left && c.x + width <= plot.right && c.y >= plot.top + 10
      && !placed.some(p => covers(c, {x: p.x, y: p.y - 11, width: p.width, height: 14})) && !blocked.some(b => covers(c, b))
    const beside = blocked.filter(b => covers({x: left, y: base}, b) || covers({x: left, y: base - line}, b))
      .flatMap(b => [{x: b.x + b.width + 6, y: b.y + b.height / 2 + 4}, {x: b.x - width - 6, y: b.y + b.height / 2 + 4}])
    const spot = [{x: left, y: base}, {x: left, y: base - line}, ...beside].find(free)
    if (!spot) continue
    placed.push({key: h.date, x: spot.x, y: spot.y, width, text, high: h})
  }
  return placed
}
