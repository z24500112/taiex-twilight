// The stock page's side tables of a day's holders and margin purchases.

type Value = number | null | undefined

const present = (v: Value): v is number => v != null && Number.isFinite(Number(v))

// lots shows a count of lots as a whole number.
export function lots(v: Value): string {
  return present(v) ? Math.round(Number(v)).toLocaleString('zh-TW') : '—'
}

// signedLots shows a change in lots with its sign; zero has none.
export function signedLots(v: Value): string {
  if (!present(v)) return '—'
  const n = Math.round(Number(v))
  return (n > 0 ? '+' : n < 0 ? '-' : '') + Math.abs(n).toLocaleString('zh-TW')
}

// percent shows a ratio (0.0496) as a percentage with two decimals.
export function percent(v: Value): string {
  return present(v) ? (Number(v) * 100).toFixed(2) + '%' : '—'
}

export function tone(v: Value): string {
  if (!present(v)) return ''
  const n = Math.round(Number(v))
  return n > 0 ? 'up' : n < 0 ? 'down' : ''
}

export type MarginDay = {
  margin?: Value
  margin_buy?: Value
  margin_sell?: Value
  margin_cash_repayment?: Value
  margin_yesterday?: Value
  margin_limit?: Value
  issued?: Value
}

export type MarginSummary = {
  balance: Value
  // ratio is the balance's share of the issued lots; usage its share of the
  // margin limit.
  ratio: Value
  usage: Value
  buy: Value
  repayment: Value
  sell: Value
  yesterday: Value
  // flow is buy - cash repayment - sell; difference the balance's change
  // from the previous day. They differ when the exchange adjusts a balance.
  flow: Value
  difference: Value
  consistent: boolean
}

export function marginSummary(d: MarginDay | undefined): MarginSummary {
  const balance = d?.margin, buy = d?.margin_buy, sell = d?.margin_sell, repayment = d?.margin_cash_repayment
  const yesterday = d?.margin_yesterday, limit = d?.margin_limit, issued = d?.issued
  const flow = present(buy) && present(sell) && present(repayment) ? Number(buy) - Number(repayment) - Number(sell) : null
  const difference = present(balance) && present(yesterday) ? Number(balance) - Number(yesterday) : null
  return {
    balance, buy, sell, repayment, yesterday, flow, difference,
    ratio: present(balance) && present(issued) && Number(issued) > 0 ? Number(balance) * 1000 / Number(issued) : null,
    usage: present(balance) && present(limit) && Number(limit) > 0 ? Number(balance) / Number(limit) : null,
    consistent: flow == null || difference == null || Math.abs(flow - difference) < 1e-9,
  }
}

// marginFormula writes the day's change as the user reads it:
// 融資買進 − 融資現金償還 − 融資賣出 = 融資變動.
export function marginFormula(m: MarginSummary): string {
  if (m.flow == null) return '—'
  return `${lots(m.buy)} − ${lots(m.repayment)} − ${lots(m.sell)} ＝ ${signedLots(m.flow)}`
}

// The holder table can be read against two share counts: the site's (the
// latest TDCC holder table's total) or the 籌碼K線 app's (the week before,
// rounded to 100 lots), which the API sends in app.
export type HolderBasis = 'app' | 'site'

export type HolderView = {issued: Value; shares_date: string; categories: any[]}

export function holderView(point: any, basis: HolderBasis): HolderView {
  const app = point?.app
  if (basis === 'app' && app?.categories) return {issued: app.issued, shares_date: app.shares_date || '', categories: app.categories}
  return {issued: point?.issued, shares_date: point?.shares_date || '', categories: point?.categories || []}
}
