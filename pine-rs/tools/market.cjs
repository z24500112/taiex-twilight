// SPDX-License-Identifier: AGPL-3.0-only
//
// A synthetic Taiwan market for the scripts with request.* (DESIGN-M3.md §M9):
// one-minute bars per open day, aggregated with the site's rules
// (web/src/pine-periods.ts), so every timeframe agrees with every other.
// Deterministic. `answers` gives both engines the same answer to the same
// `read`.
//
//   const {market, answers} = require('./market.cjs')
//   const m = market({from: '2026-01-05', to: '2026-02-11', holidays: [...], suspended: [...]})
//   m.bars('60')                                   // every bar of a timeframe
//   m.chart('1D', 30)                              // the last 30 finished ones, as a chart gets them
//   const {answer, reads} = answers(m, {'TWSE:2317': other})
'use strict'
const DAY = 86400000, MIN = 60000, TZ = 8 * 3600000
const iso = t => new Date(t).toISOString().slice(0, 10)
const at = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00+08:00')

/**
 * noise: a seed for prices that jump about (0: the smooth wave of the probes);
 * missing: the share of minutes without a volume.
 */
function market({from = '2026-01-05', to = '2026-02-27', holidays = [], suspended = [], step = 1, cutoff, future = 40, price = 100,
  symbol = 'TWSE:2330', noise = 0, missing = 0} = {}) {
  const closed = new Set(holidays), halted = new Set(suspended)
  const calendar = [], open = []
  for (let t = Date.parse(from); t <= Date.parse(to) + future * DAY; t += DAY) {
    const d = iso(t), wd = new Date(t).getUTCDay(), o = wd >= 1 && wd <= 5 && !closed.has(d)
    calendar.push({date: d, open: o}); if (o && t <= Date.parse(to)) open.push(d)
  }
  let state = noise >>> 0
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const round = x => Math.round(x * 100) / 100
  const minutes = []
  let k = 0, last = price
  for (const d of open) {
    if (halted.has(d)) continue
    const t0 = at(d, '09:00')
    for (let m = 0; m < 265; m += step) {
      k++
      const times = {date: d, time: t0 + m * MIN, closeTime: t0 + Math.min(m + step, 265) * MIN}
      if (noise) {
        const o = round(last * (1 + (random() - 0.5) * 0.002)), c = round(Math.max(1, o * (1 + (random() - 0.5) * 0.004)))
        last = c
        minutes.push({...times, open: o, close: c, high: round(Math.max(o, c) * (1 + random() * 0.001)),
          low: round(Math.min(o, c) * (1 - random() * 0.001)), volume: random() < missing ? null : Math.floor(random() * 900)})
        continue
      }
      const o = price + Math.round(Math.sin(k / 37) * 500) / 100, c = price + Math.round(Math.sin((k + 1) / 37) * 500) / 100
      minutes.push({...times, open: o, close: c, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, volume: 100 + k % 7})
    }
  }
  const base = {forming: false, missing: false, gapBefore: false}
  const merge = (rows, open, close, extra = {}) => ({time: open, closeTime: close, ...base, ...extra, open: rows[0].open,
    high: Math.max(...rows.map(r => r.high)), low: Math.min(...rows.map(r => r.low)), close: rows.at(-1).close,
    volume: rows.some(r => r.volume === null) ? null : rows.reduce((a, r) => a + r.volume, 0)})
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r) } return [...m.values()] }
  const minuteBars = n => group(minutes, r => r.date + Math.floor((r.time - at(r.date, '09:00')) / (n * MIN))).map(rs => {
    const s = at(rs[0].date, '09:00'), i = Math.floor((rs[0].time - s) / (n * MIN))
    return merge(rs, s + i * n * MIN, Math.min(s + (i + 1) * n * MIN, at(rs[0].date, '13:25')))
  })
  const daily = () => group(minutes, r => r.date).map(rs => merge(rs, at(rs[0].date, '09:00'), at(rs[0].date, '13:25'),
    {auctionCloseTime: Date.parse(rs[0].date + 'T13:33:59.999+08:00')}))
  const weekEnd = d => { const t = Date.parse(d); return iso(t + (7 - (new Date(t).getUTCDay() || 7)) * DAY) }
  const monthEnd = d => { const x = new Date(Date.parse(d)); return iso(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)) }
  const calendarBars = end => {
    const spans = new Map()
    for (const c of calendar) if (c.open) { const k = end(c.date); const p = spans.get(k); if (p) p.end = c.date; else spans.set(k, {start: c.date, end: c.date}) }
    const cut = cutoff ?? to
    return group(minutes, r => end(r.date)).map(rs => {
      const s = spans.get(end(rs[0].date))
      return merge(rs, at(s.start, '09:00'), at(s.end, '13:25'), {forming: s.end > cut, auctionCloseTime: Date.parse(s.end + 'T13:33:59.999+08:00')})
    })
  }
  const cache = new Map()
  const bars = tf => {
    if (!cache.has(tf)) cache.set(tf, tf === 'D' || tf === '1D' ? daily() : tf === 'W' || tf === '1W' ? calendarBars(weekEnd) : tf === 'M' || tf === '1M' ? calendarBars(monthEnd)
      : /^\d+$/.test(tf) ? minuteBars(+tf) : undefined)
    return cache.get(tf)
  }
  const window = (rows, {from, to, limit} = {}) => {
    let out = rows.filter(b => (from == null || b.time >= from) && (to == null || b.time <= to))
    if (limit != null) out = limit < 1 ? [] : out.slice(-Math.trunc(limit))
    return out
  }
  // A missing value is NaN, as the host's feed gives it (web/src/pine-feed.ts).
  const bare = ({date, ...b}) => ({...b, volume: b.volume ?? NaN})
  const chart = (tf, count) => {
    let rows = bars(tf)
    while (rows.at(-1)?.forming) rows = rows.slice(0, -1)
    return (count ? rows.slice(-count) : rows).map(({date, forming, missing, gapBefore, auctionCloseTime, ...b}) => ({...b, volume: b.volume ?? NaN}))
  }
  const symbolInfo = {ticker: symbol.split(':')[1], tickerid: symbol, prefix: symbol.split(':')[0], root: symbol.split(':')[1], description: 'probe', type: 'stock',
    currency: 'TWD', timezone: 'Asia/Taipei', session: '0900-1325', session_extended: '0900-1431', pricescale: 1, minmove: 1, mintick: 1,
    pointvalue: 1, mincontract: 1, country: 'TW', volumetype: 'n/a', timeframes: {finest: '1S', default: '1D'}}
  return {calendar, bars, window, symbolInfo, symbol, open, bare, chart,
    /** `request.market` of a chart of this symbol. */
    at: timeframe => ({symbol, timeframe, symbolInfo})}
}

/**
 * The host's side of the reads: `answer(resource, args)` gives `{value}` or
 * `{error, status}`. The same window of the same dataset is the same array, so
 * it is converted once however often it is asked for.
 */
function answers(chart, others = {}) {
  const windows = new Map()
  const of = ticker => ticker === chart.symbol ? chart : others[ticker]
  return function answer(resource, args) {
    const [a, b, c] = args
    if (resource === 'calendar') return {value: chart.calendar.filter(d => d.date.startsWith(String(a)))}
    const who = of(a)
    if (resource === 'symbol') return who ? {value: who.symbolInfo} : {error: '找不到商品', status: 404}
    if (resource === 'bars') {
      if (!who) return {error: '找不到商品', status: 404}
      const rows = who.bars(b)
      if (!rows) return {error: '不支援的週期 ' + b, status: 422}
      const key = JSON.stringify([a, b, c?.from ?? null, c?.to ?? null, c?.limit ?? null])
      if (!windows.has(key)) windows.set(key, who.window(rows, c).map(who.bare))
      return {value: windows.get(key)}
    }
    return {error: '測試行情未提供此外部資源 (' + resource + ')'}
  }
}

module.exports = {market, answers, iso, TZ}
