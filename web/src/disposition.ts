// The 處置股 page's wording: what the next day's close would need, the
// disposition's measures, and each level's record. The server computes the
// figures (internal/disposition); NextDayText in internal/jobs words the
// evening mail the same way.

export type DispositionOption = {
  clause: number; up: boolean; window?: number; price: number; percent: number
  reachable: boolean; lots?: number; met?: boolean; counts: boolean; note?: string
}
export type DispositionThresholds = {
  reference?: number; limit_up?: number; limit_down?: number; five?: number; lots?: number
  options?: DispositionOption[]; easiest?: DispositionOption
}

const numerals: Record<number, string> = {1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七', 8: '八', 13: '十三'}
export const clauseName = (n: number) => `第${numerals[n] ?? n}款`

export const routeNames: Record<string, string> = {first3: '第一款連續三日', run5: '連續五日', ten6: '十日內六日', thirty12: '三十日內十二日'}

const price = (v: number) => v.toFixed(2)
const percent = (v: number) => Math.abs(v).toFixed(2) + '%'

// What the next day's close would need for the option's announcement.
export function nextDayText(o?: DispositionOption | null): string {
  if (!o) return '明天的漲跌停內沒有會計入的情形'
  const c = clauseName(o.clause)
  if (o.up && o.percent <= 0) return `收盤不低於 ${price(o.price)} 元（跌幅在 ${percent(o.percent)} 以內）就會再列${c}`
  if (o.up) return `收盤達 ${price(o.price)} 元以上（漲 ${percent(o.percent)}）就會再列${c}`
  if (o.percent >= 0) return `收盤不高於 ${price(o.price)} 元（漲幅在 ${percent(o.percent)} 以內）就會再列${c}`
  return `收盤在 ${price(o.price)} 元以下（跌 ${percent(o.percent)}）就會再列${c}`
}

// One option as a line of the details: its close, its other condition and
// whether it is within reach.
export function optionText(o: DispositionOption): string {
  const name = clauseName(o.clause) + (o.window ? `（${o.window} 日起迄）` : '')
  const move = o.up ? (o.percent <= 0 ? `收盤不低於 ${price(o.price)} 元` : `收盤達 ${price(o.price)} 元以上（漲 ${percent(o.percent)}）`)
    : (o.percent >= 0 ? `收盤不高於 ${price(o.price)} 元` : `收盤在 ${price(o.price)} 元以下（跌 ${percent(o.percent)}）`)
  const extra = o.lots ? `，且成交量 ${o.lots.toLocaleString('zh-TW')} 張以上` : o.met === undefined ? '' : o.met ? '，券資比條件已符合' : '，券資比條件不符合'
  const state = !o.counts ? '（這條路線只認第一款）' : !o.reachable ? '（超過漲跌停，明天不可能）' : o.met === false ? '（明天不可能）' : ''
  return `${name}：${move}${extra}${state}`
}

// The matching interval and the prepayment of a disposition.
export function measureText(minutes: number, prepay: string): string {
  const match = minutes > 0 ? `約每 ${minutes} 分鐘撮合` : '人工管制撮合'
  const pay = prepay === 'all' ? '全部預收款券' : prepay === 'partial' ? '單筆 10 張或當日累計 30 張以上預收款券' : ''
  return pay ? `${match}，${pay}` : match
}

// A level's record: how often a stock so graded was announced for
// disposition the next business day.
export function levelRecord(cases: number, hits: number): string {
  if (!cases) return '尚無歷史紀錄'
  return `過去 ${cases.toLocaleString('zh-TW')} 次，隔天處置 ${hits.toLocaleString('zh-TW')} 次（${Math.round(hits / cases * 100)}%）`
}

export const signed = (v: number | null | undefined, unit = '') =>
  v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toLocaleString('zh-TW', {maximumFractionDigits: 2}) + unit

export type LevelRecord = {level: string; cases: number; hits: number}

// A level's record of a list, or none.
export const levelOf = (list: LevelRecord[] | undefined, level: string) => list?.find(l => l.level === level)

// Hits over cases with the rate, e.g. 3／4（75%）.
export function rateText(r?: LevelRecord): string {
  if (!r || !r.cases) return '—'
  return `${r.hits.toLocaleString('zh-TW')}／${r.cases.toLocaleString('zh-TW')}（${Math.round(r.hits / r.cases * 100)}%）`
}
