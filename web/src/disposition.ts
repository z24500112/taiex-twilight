// The 處置股 page's wording: what the next day's close would need, the
// disposition's measures, and each level's record. The server computes the
// figures (internal/disposition); NextDayText in internal/jobs words the
// evening mail the same way.

// Its own date wording, as api's dateText: the tests load this file alone.
const dateText = (v: string) => v ? v.slice(0, 10).replaceAll('-', '/') : ''

export type DispositionOption = {
  clause: number; up: boolean; window?: number; price: number; percent: number
  reachable: boolean; lots?: number; met?: boolean; counts: boolean; note?: string
}
export type DispositionThresholds = {
  reference?: number; limit_up?: number; limit_down?: number; five?: number; lots?: number
  options?: DispositionOption[]; easiest?: DispositionOption
}

// A stock's disposition before the one in view, or its latest by the day:
// gap is the business days from its announcement to the one in view; state
// whether it is yet to start, running or over by the day, ended the business
// days since it ended, repeat_until the last day a new one
// would be a repeat (the 29th business day after its announcement) and
// repeat_next whether the next business day's would be.
export type PriorDisposition = {
  announced_on: string; start: string; end: string; condition: string; repeat: boolean
  gap?: number; ended?: number; repeat_until?: string | null; repeat_next?: boolean
  state?: 'upcoming' | 'active' | 'ended'
}

// A period as 2026/12/01～12/05, the year once when both days share it.
export function periodText(start: string, end: string): string {
  const s = dateText(start), e = dateText(end)
  return s.slice(0, 4) === e.slice(0, 4) ? `${s}～${e.slice(5)}` : `${s}～${e}`
}

// Whether a disposition announced next would be a repeat, in words.
export const nextKindText = (p?: PriorDisposition | null) =>
  p?.repeat_next ? `若處置為再次處置：全部預收款券${p.repeat_until ? `（${dateText(p.repeat_until)} 前公告都算）` : ''}` : '若處置為第一次處置'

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

// A candidate's quote on the business day its options are for, as
// /realtime/quotes gives it: the last trade and the volume so far in shares.
export type LiveQuote = {close?: number | null; total_volume?: number | null; change_rate?: number | null; source_time?: string}

// What the live quote says of a candidate: the options a close at the last
// trade would meet with the volume so far (met), and otherwise the one
// nearest to it (near): gap is the move from the last trade to its close in
// percent, 0 when the price is there and only volume is short (short lots).
export type LiveCheck = {price: number; lots: number; met: DispositionOption[]; near?: DispositionOption; gap?: number; short?: number}

// Whether a close at price with lots traded meets the option: the close on
// its side and, for 第三、四款, the volume; an option that cannot count never.
export function meets(o: DispositionOption, price: number, lots: number): boolean {
  if (!o.counts || o.met === false || (o.lots && lots < o.lots)) return false
  return o.up ? price >= o.price - 1e-9 : price <= o.price + 1e-9
}

export function liveCheck(th: DispositionThresholds | null | undefined, q: LiveQuote | null | undefined): LiveCheck | null {
  const price = Number(q?.close)
  if (!q || !(price > 0)) return null
  const lots = Math.floor((Number(q.total_volume) || 0) / 1000)
  const usable = (th?.options ?? []).filter(o => o.counts && o.reachable && o.met !== false)
  const check: LiveCheck = {price, lots, met: usable.filter(o => meets(o, price, lots))}
  if (check.met.length) return check
  for (const o of usable) {
    const there = o.up ? price >= o.price - 1e-9 : price <= o.price + 1e-9
    const gap = there ? 0 : Math.round((o.price / price - 1) * 10000) / 100
    if (check.near && Math.abs(gap) >= Math.abs(check.gap!)) continue
    check.near = o; check.gap = gap; check.short = there && o.lots ? o.lots - lots : undefined
  }
  return check
}

// The clauses of the options, once each: 第一款、第二款（90 日起迄）.
export const clausesText = (options: DispositionOption[]) =>
  [...new Set(options.map(o => clauseName(o.clause) + (o.window ? `（${o.window} 日起迄）` : '')))].join('、')

// A live check in words.
export function liveText(c: LiveCheck): string {
  if (c.met.length) return `已達${clausesText(c.met)}：以現價收盤會再列入注意，達處置條件`
  if (!c.near) return '漲跌停內沒有會計入的情形'
  const name = clausesText([c.near])
  if (c.short) return `價格已達${name}，成交量還差 ${c.short.toLocaleString('zh-TW')} 張`
  return `距${name}還要${c.near.up ? '漲' : '跌'}到 ${price(c.near.price)} 元（${c.gap! > 0 ? '+' : '−'}${Math.abs(c.gap!).toFixed(2)}%）`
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

// A stock's 融資融券 status by a day (creditSQL): the exchange's notes of
// its latest margin record, which state the next business day's status, the
// record's date, whether the stock is a margin-trading security, and its
// short-sale stops (停券) not over.
export type CreditStop = {start: string; end: string; reason: string}
export type Credit = {date?: string | null; note?: string; known?: boolean; eligible?: boolean; stops?: CreditStop[]}
export type CreditItem = {text: string; tone: 'stop' | 'limit'}

// TPEx's letters after a lowered margin ratio: why it was lowered.
const creditReasons: Record<string, string> = {A: '股價波動過度劇烈', B: '股權過度集中', C: '成交量過度異常', D: '監視第二次處置'}

// What the notes say, as badges (停止 in red, limits in gold), the plain
// words when there are none, and the stops ahead. next is the business day
// the status is for: a stop running then stops 融券 too.
export function creditStatus(c: Credit | null | undefined, next?: string | null): {items: CreditItem[]; plain: string; ahead: string[]} {
  if (!c?.known) return {items: [], plain: '沒有融資融券資料', ahead: []}
  if (!c.eligible) return {items: [], plain: '非融資融券標的', ahead: []}
  const note = c.note ?? '', items: CreditItem[] = []
  if (note.includes('!')) items.push({text: '停止買賣', tone: 'stop'})
  if (note.includes('O')) items.push({text: '停止融資', tone: 'stop'})
  const stopping = (c.stops ?? []).find(s => next && s.start <= next && next <= s.end)
  if (note.includes('X')) items.push({text: '停止融券', tone: 'stop'})
  else if (stopping) items.push({text: `停止融券（${stopping.reason}）`, tone: 'stop'})
  if (note.includes('@')) items.push({text: '融資分配', tone: 'limit'})
  if (note.includes('%')) items.push({text: '融券分配', tone: 'limit'})
  if (note.includes('*')) items.push({text: '融券達融資六成', tone: 'limit'})
  const reasons = [...note].filter(ch => creditReasons[ch]).map(ch => creditReasons[ch])
  if (/\d/.test(note) || reasons.length) items.push({text: '調降融資比率、提高融券保證金' + (reasons.length ? `（${reasons.join('、')}）` : ''), tone: 'limit'})
  const ahead = (c.stops ?? []).filter(s => s !== stopping && (!next || s.start > next))
    .map(s => `${periodText(s.start, s.end)} 停止融券（${s.reason}），${dateText(s.start)} 為最後回補日`)
  return {items, plain: items.length ? '' : '可融資、可融券', ahead}
}
