// The stock page's 公司基本資料, 估值 and 估值圖表 (user, 2026-12-22): the
// answer of /instruments/{symbol}/company and what the page derives from it.
export type Case = {low: number; mid: number; high: number}
export type Method = {prices: Case | null; multiples: Case | null; base: number | null; current: number | null; weeks: number; weight: number; source?: string; reason?: string}
export type SurveyYear = {year: number; high: number | null; low: number | null; mean: number | null; median: number | null; prior?: number | null}
export type Survey = {id: number; date: string; kind: 'eps' | 'target'; analysts: number; target: number | null
  detail: {target_prior: number | null; target_high: number | null; target_low: number | null; ratings: number[] | null; eps: SurveyYear[] | null; revenue: SurveyYear[] | null}}
export type PeriodLine = {end: string; months: number; eps: number | null; growth: number | null; gross_margin: number | null; operating_margin: number | null; net_margin: number | null; return_on_equity: number | null}
export type YearLine = {year: number; eps: number | null; cash_dividend: number | null; stock_dividend: number | null; payout: number | null; complete: boolean}
export type Earnings = {eps: number | null; eps_growth: number | null; return_on_equity: number | null; gross_margin: number | null; operating_margin: number | null; net_margin: number | null
  other_income_share: number | null; cash_conversion: number | null; debt_ratio: number | null; revenue_growth_3m: number | null; payout_ratio: number | null; dividend_years: number
  periods: PeriodLine[]; years: YearLine[]; notes: string[]; through: string}
export type Estimate = {method: 'revenue' | 'unchanged'; reason?: string; eps: number; net: number; growth?: number; margin?: number; other?: number; tax_rate?: number; known_months: number; periods: {end: string; eps: number}[]; after: string}
export type Forward = {eps: number; source: 'consensus' | 'site'; date?: string; analysts?: number; consensus: number | null; surveyed_weeks: number}
export type BandPoint = {date: string; close: number; eps: number | null; book: number | null}
export type Report = {date: string; price_date: string; close: number; earnings: Earnings | null; revenue: {month: string; revenue: number; growth: number | null}[]
  estimate: Estimate | null; trials: {date: string; after: string; estimate: number; actual: number; error: number}[]; trial_error: number | null
  forward: Forward | null; surveys: Survey[]; surveys_stale: boolean; character: {id: string; name: string; why: string} | null
  pe: Method; pb: Method; yield: Method; range: Case | null; position?: Position; bands: BandPoint[]; pe_bands: number[] | null; pb_bands: number[] | null; version: string}
export type Profile = {name: string; market: string; data_date: string; founded_on: string | null; listed_on: string | null; par_value: string; issued_shares: number | null; details: Record<string, string>; business: string; business_at: string | null}
export type Company = {symbol: string; kind: string; industry: string; date: string; applicable: boolean; note: string; chains: string[]; profile: Profile | null; report: Report | null}

export type Position = 'below' | 'low' | 'high' | 'above'
export const positionText: Record<Position, string> = {below: '低於保守價', low: '在保守價與中性價之間', high: '在中性價與樂觀價之間', above: '高於樂觀價'}
export function position(close: number, range: Case | null): Position | undefined {
  if (!range || !(close > 0)) return undefined
  return close < range.low ? 'below' : close < range.mid ? 'low' : close <= range.high ? 'high' : 'above'
}

const number = (v: number | null | undefined): v is number => v != null && Number.isFinite(v)
/** A price as the exchange's tick shows it: no decimals from 1,000, one from 100. */
export const priceText = (v: number | null | undefined) => {
  if (!number(v)) return '—'
  const digits = Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 100 ? 1 : 2
  return v.toLocaleString('zh-TW', {minimumFractionDigits: digits, maximumFractionDigits: digits})
}
export const epsText = (v: number | null | undefined) => number(v) ? v.toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2}) : '—'
/** A share of one, as a percentage: 0.123 is 12.3%. */
export const shareText = (v: number | null | undefined, digits = 1) => number(v) ? (v * 100).toLocaleString('zh-TW', {minimumFractionDigits: digits, maximumFractionDigits: digits}) + '%' : '—'
export const signedShare = (v: number | null | undefined, digits = 1) => number(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + shareText(Math.abs(v), digits) : '—'
export const timesText = (v: number | null | undefined) => number(v) ? v.toLocaleString('zh-TW', {minimumFractionDigits: v < 10 ? 2 : 1, maximumFractionDigits: v < 10 ? 2 : 1}) + ' 倍' : '—'

/** A report's period: 2026 第 3 季, 2026 下半年. */
export function periodText(end: string, months: number) {
  const year = end.slice(0, 4), month = Number(end.slice(5, 7))
  if (months === 3) return `${year} 第 ${month / 3} 季`
  if (months === 6) return `${year} ${month <= 6 ? '上' : '下'}半年`
  return months === 12 ? `${year} 全年` : `${year}/${month} 止 ${months} 個月`
}
/** The same for a chart's axis: 26Q3, 26H1. */
export function periodShort(end: string, months: number) {
  const year = end.slice(2, 4), month = Number(end.slice(5, 7))
  return months === 3 ? `${year}Q${month / 3}` : months === 6 ? `${year}H${month <= 6 ? 1 : 2}` : `${year}/${month}`
}
/** The months each coming period of the estimate covers. */
export const estimateMonths = (estimate: Estimate) => 12 / Math.max(1, estimate.periods.length)

// What a reader may change (kept in the browser only): the coming twelve
// months' earnings per share, the price/earnings multiples and the weights.
export type Assumptions = {eps: string; low: string; mid: string; high: string; pe: string; pb: string; yield: string}
const fixed = (v: number | null | undefined, digits: number) => number(v) ? String(Number(v.toFixed(digits))) : ''
export function assumptionsOf(report: Report): Assumptions {
  const m = report.pe.multiples
  return {eps: fixed(report.forward?.eps, 2), low: fixed(m?.low, 2), mid: fixed(m?.mid, 2), high: fixed(m?.high, 2),
    pe: fixed(report.pe.weight * 100, 0), pb: fixed(report.pb.weight * 100, 0), yield: fixed(report.yield.weight * 100, 0)}
}

export type Valued = {pe: Method; pb: Method; yield: Method; range: Case | null; position?: Position; error: string}
/** The report with the reader's assumptions: the earnings also move the
 *  dividend, which is a share of them. A field left as it was keeps the
 *  report's own unrounded value. */
export function revalue(report: Report, input: Assumptions): Valued {
  const own = assumptionsOf(report)
  const out: Valued = {pe: {...report.pe}, pb: {...report.pb}, yield: {...report.yield}, range: null, error: ''}
  const read = (key: keyof Assumptions, exact: number | null | undefined) => input[key].trim() === own[key] ? exact : input[key].trim() === '' ? null : Number(input[key])
  const eps = read('eps', report.forward?.eps), m = report.pe.multiples
  const multiples = [read('low', m?.low), read('mid', m?.mid), read('high', m?.high)]
  const weights = [read('pe', report.pe.weight * 100), read('pb', report.pb.weight * 100), read('yield', report.yield.weight * 100)]
  if ([eps, ...multiples, ...weights].some(v => v != null && !Number.isFinite(v))) return {...out, range: report.range, position: report.position, error: '請輸入數字'}
  const [low, mid, high] = multiples
  if (number(low) && number(mid) && number(high) && (low <= 0 || low > mid || mid > high)) return {...out, range: report.range, position: report.position, error: '本益比倍數要由小到大，而且大於 0'}
  if (weights.some(w => number(w) && w < 0)) return {...out, range: report.range, position: report.position, error: '權重不能小於 0'}
  if (number(eps)) {
    out.pe.base = eps
    out.pe.current = eps > 0 ? report.close / eps : null
    if (!(eps > 0)) Object.assign(out.pe, {prices: null, reason: '預估沒有獲利，本益比沒有意義'})
    else if (number(low) && number(mid) && number(high)) Object.assign(out.pe, {multiples: {low, mid, high}, prices: {low: low * eps, mid: mid * eps, high: high * eps}, reason: undefined})
    const before = report.forward?.eps
    if (report.yield.prices && number(before) && before > 0) {
      const scale = eps / before
      if (scale > 0) {
        const p = report.yield.prices
        out.yield.base = number(report.yield.base) ? report.yield.base * scale : null
        out.yield.current = number(report.yield.current) ? report.yield.current * scale : null
        out.yield.prices = {low: p.low * scale, mid: p.mid * scale, high: p.high * scale}
      } else Object.assign(out.yield, {prices: null, reason: '預估沒有股利可以計算'})
    }
  }
  const methods = [out.pe, out.pb, out.yield]
  const total = methods.reduce((sum, x, i) => sum + (x.prices ? weights[i] ?? 0 : 0), 0)
  methods.forEach((x, i) => { x.weight = x.prices && total > 0 ? (weights[i] ?? 0) / total : 0 })
  if (total <= 0) return {...out, error: methods.some(x => x.prices) ? '至少一種方法的權重要大於 0' : ''}
  const sum = (key: keyof Case) => methods.reduce((v, x) => v + (x.prices ? x.prices[key] * x.weight : 0), 0)
  out.range = {low: sum('low'), mid: sum('mid'), high: sum('high')}
  out.position = position(report.close, out.range)
  return out
}

export const surveyLink = (id: number) => `https://news.cnyes.com/news/id/${id}`
/** The latest survey of each kind. */
export const latestSurvey = (report: Report, kind: Survey['kind']) => report.surveys.find(s => s.kind === kind)
/** The latest target: a target survey's or the one an earnings survey states. */
export function latestTarget(report: Report) {
  return report.surveys.find(s => s.target != null)
}
/** Each surveyed year's medians in time, and the targets, oldest first. */
export function surveyHistory(report: Report) {
  const surveys = [...report.surveys].reverse(), years = new Map<number, {date: string; value: number}[]>()
  for (const s of surveys) for (const e of s.detail.eps ?? []) if (number(e.median)) years.set(e.year, [...years.get(e.year) ?? [], {date: s.date, value: e.median}])
  const targets = surveys.filter(s => number(s.target)).map(s => ({date: s.date, value: s.target!, high: s.detail.target_high, low: s.detail.target_low}))
  return {years: [...years].sort((a, b) => a[0] - b[0]).map(([year, points]) => ({year, points})), targets}
}

/** The river chart's lines: each multiple times the week's earnings or book
 *  value; a week without (or with a loss) breaks them. */
export function riverLines(report: Report, kind: 'pe' | 'pb') {
  const levels = (kind === 'pe' ? report.pe_bands : report.pb_bands) ?? []
  const base = report.bands.map(b => kind === 'pe' ? b.eps : b.book)
  return {levels, dates: report.bands.map(b => b.date), close: report.bands.map(b => b.close), base,
    lines: levels.map(level => base.map(v => number(v) && v > 0 ? v * level : null))}
}

const marketNames: Record<string, string> = {twse: '上市', tpex: '上櫃', emerging: '興櫃'}
/** 公司基本資料's rows, without the ones the company does not state. */
export function profileRows(company: Company, stock: {listed_on?: string | null; paid_capital?: number | null} = {}): [string, string][] {
  const p = company.profile
  if (!p) return []
  const d = p.details, day = (v?: string | null) => v ? v.replaceAll('-', '/') : ''
  const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('、')
  const rows: [string, string][] = [
    ['公司名稱', p.name], ['英文簡稱', d.english_name], ['市場', marketNames[p.market] ?? p.market], ['產業', company.industry],
    ['董事長', d.chairman], ['總經理', d.manager], ['發言人', d.spokesman ? d.spokesman + (d.spokesman_title ? `（${d.spokesman_title}）` : '') : ''], ['代理發言人', d.deputy],
    ['成立日期', day(p.founded_on)], [p.market === 'twse' ? '上市日期' : p.market === 'tpex' ? '上櫃日期' : '登錄日期', day(p.listed_on || stock.listed_on)],
    ['實收資本額', stock.paid_capital ? `${(stock.paid_capital / 1e8).toLocaleString('zh-TW', {maximumFractionDigits: 2})} 億元` : ''],
    ['已發行股數', p.issued_shares ? `${(p.issued_shares / 1000).toLocaleString('zh-TW', {maximumFractionDigits: 0})} 張` : ''], ['每股面額', p.par_value],
    ['私募股數', d.private_shares ? `${Number(d.private_shares.replaceAll(',', '')).toLocaleString('zh-TW')} 股` : ''],
    ['註冊地', d.country], ['統一編號', d.tax_id], ['簽證會計師', d.auditor ? d.auditor + (d.auditor_1 ? `（${join(d.auditor_1, d.auditor_2)}）` : '') : ''],
    ['股票過戶機構', d.transfer_agent], ['電話', d.phone], ['地址', d.address],
  ]
  return rows.filter(([, v]) => v)
}
/** The industry chain's names (電腦及週邊設備：主機板) by industry. */
export function chainGroups(chains: string[]): [string, string[]][] {
  const groups = new Map<string, string[]>()
  for (const chain of chains) {
    const at = chain.indexOf('：'), industry = at < 0 ? chain : chain.slice(0, at), part = at < 0 ? '' : chain.slice(at + 1)
    groups.set(industry, [...groups.get(industry) ?? [], ...part ? [part] : []])
  }
  return [...groups]
}
/** The company's site when it is a plain web address. */
export function websiteOf(profile: Profile | null) {
  const raw = profile?.details.website?.trim()
  if (!raw) return ''
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)
    return /^https?:$/.test(url.protocol) && url.hostname.includes('.') && !url.username ? url.href : ''
  } catch { return '' }
}
