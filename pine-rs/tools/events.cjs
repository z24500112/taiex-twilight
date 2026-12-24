// SPDX-License-Identifier: AGPL-3.0-only
//
// Made-up data for the requests of data (DESIGN-M3.md §M16): the answers to the
// `events` and `seed` reads, and the bars and symbols of `FUND:` and
// `ECONOMICS:` tickers, for market.cjs. Deterministic: what a dataset is like
// depends on its name alone, so both engines and every run get the same.
//
//   const {events} = require('./events.cjs')
//   const answer = answers(chart, others, events())
//
// The datasets are meant to be awkward: values that are missing, two on one
// day, dates without a session, dates outside the chart, datasets without a
// value, reads that fail with 404, 422 or 500. A part of the name asks for one
// of these: `E404`, `E422`, `E500`, `EMPTY`, `DENSE` (every session), `NULLS`,
// `OUTSIDE` (only before and after the chart), `FIRST` (only before it).
'use strict'

const DAY = 86400000, HOUR = 3600000, MIN = 60000
const FROM = Date.UTC(2025, 5, 2), TO = Date.UTC(2026, 3, 1), CHART = Date.UTC(2025, 10, 24), END = Date.UTC(2026, 1, 12)
const iso = t => new Date(t).toISOString().slice(0, 10)

const hash = text => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261)
function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const fail = (error, status) => ({error, status})
const failure = name => /E404/.test(name) ? fail('本站找不到指定交易所與商品', 404) : /E422/.test(name) ? fail('財報同一期有互相衝突的科目金額', 422)
  : /E500/.test(name) ? fail('請求失敗', 500) : undefined

/** Midnights of the days a dataset has values on. */
function dates(name, r, step) {
  const out = []
  if (/EMPTY/.test(name)) return out
  const dense = /DENSE/.test(name)
  for (let t = FROM; t < TO; t += dense ? DAY : DAY * (1 + Math.floor(r() * step))) {
    if (/OUTSIDE/.test(name) && t >= CHART - 7 * DAY && t < END) continue
    if (/FIRST/.test(name) && t >= CHART) break
    out.push(t)
    // Two on one day.
    if (r() < 0.12) out.push(t)
  }
  return out
}
const shuffled = (items, r) => {
  if (r() < 0.8) return items
  const out = items.slice()
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [out[i], out[j]] = [out[j], out[i]] }
  return out
}
const valueOf = (name, r, scale) => r() < (/NULLS/.test(name) ? 0.5 : 0.08) ? null : Math.round((r() - 0.2) * scale * 1e4) / 1e4

/** `openTime` and `closeTime` of a day in the exchange's session. */
const session = day => ({openTime: day + HOUR, closeTime: day + 5 * HOUR + 25 * MIN})
/** Of a day in New York, as the financial series carries it. */
const newYork = day => { const summer = day < Date.UTC(2025, 10, 2) || day >= Date.UTC(2026, 2, 8), open = day + (summer ? 4 : 5) * HOUR; return {openTime: open, closeTime: open + DAY} }

const financialUnit = field => /MARGIN|GROWTH/.test(field) ? 'percent' : /RATIO|TO_ASSET/.test(field) ? 'ratio' : /SHARES/.test(field) ? 'shares'
  : /PER_SHARE|EPS/.test(field) ? 'TWD/share' : /USD/.test(field) ? 'USD' : /ODD/.test(field) ? 'points' : /BARE/.test(field) ? '' : 'TWD'

function financial(key, field, period) {
  const name = [key, field, period].join('|')
  if (!['FQ', 'FH', 'FY', 'TTM', 'D'].includes(period)) return fail('無效的財報欄位或期間', 422)
  const bad = failure(field)
  if (bad) return bad
  const r = random(hash(name)), unit = financialUnit(field), clock = Math.floor(r() * 3)
  const scale = unit === 'percent' || unit === 'ratio' ? 1.7 : unit === 'TWD/share' ? 30 : 1e6
  const items = dates(field, r, period === 'D' ? 9 : 40).map(day => {
    let value = valueOf(field, r, scale)
    // More decimals than the bars of a week keep.
    if (value !== null && scale < 2) value += r() < 0.3 ? Math.floor(r() * 512) / 512 : r() * 1e-5
    // At the opening of the session, at midnight in New York, or both kinds.
    if (clock === 0 || clock === 2 && r() < 0.5) return {time: day + HOUR, value, ...(r() < 0.7 ? {openTime: day + HOUR} : {})}
    const at = newYork(day)
    return {time: at.openTime, value, ...at}
  })
  return {value: {items: shuffled(items, r), unit}}
}

function corporate(kind, key, field) {
  const name = [kind, key, field].join('|')
  const bad = failure(key)
  if (bad) return bad
  const known = {dividends: ['gross', 'net'], earnings: ['actual', 'estimate', 'standardized'], splits: ['numerator', 'denominator']}[kind]
  if (!known.includes(field)) return fail('本站股利資料只能對應 dividends.gross 或 dividends.net', 422)
  const r = random(hash(name)), mode = Math.floor(random(hash(kind + key))() * 7)
  const items = dates(key, r, 24).map(day => {
    const value = valueOf(key, r, kind === 'splits' ? 5 : 20), at = session(day)
    switch (mode) {
      case 0: return {time: at.openTime, value, ...at}
      case 1: return {time: at.openTime, value, ...at, availableAt: at.openTime + Math.floor((r() - 0.5) * 30) * HOUR}
      case 2: return {time: day + 9 * HOUR + 30 * MIN, value}
      case 3: return {time: day + 6 * HOUR, value, ...at, historicalOpenTime: at.openTime + (r() < 0.3 ? DAY : 0)}
      case 4: return {time: day + 6 * HOUR, value, ...at, ...(r() < 0.5 ? {historicalOpenTime: at.openTime} : {}), ...(r() < 0.5 ? {historicalIntradayTime: at.openTime + Math.floor(r() * 270) * MIN} : {})}
      case 5: return {time: day + 6 * HOUR, value, ...at, historicalOpenTime: at.openTime, historicalIntradayTime: at.openTime + Math.floor(r() * 400) * MIN}
      default: return {time: at.openTime + (r() < 0.5 ? 0 : HOUR), value, ...(r() < 0.6 ? at : {}), ...(r() < 0.4 ? {availableAt: at.closeTime + (r() < 0.5 ? -1 : 1)} : {})}
    }
  })
  const unit = kind === 'splits' ? (r() < 0.5 ? 'ratio' : 'shares') : /USD/.test(key) ? 'USD' : /BARE/.test(key) ? '' : kind === 'earnings' && r() < 0.5 ? 'TWD/share' : 'TWD'
  return {value: {items: shuffled(items, r), unit}}
}

const REGIONS = ['TW', 'US']
function economic(region, field) {
  const bad = failure(field)
  if (bad) return bad
  if (!REGIONS.includes(region)) return fail('Invalid symbol: ECONOMICS:' + region + field, 404)
  const r = random(hash('economic|' + region + field)), released = r() < 0.6
  const items = dates(field, r, 34).map(day => ({time: day, value: valueOf(field, r, 10),
    ...(released && r() < 0.8 ? {availableAt: day + Math.floor(r() * 40 * 24) * HOUR} : {})}))
  return {value: {items: shuffled(items, r), unit: r() < 0.5 ? 'percent' : ''}}
}

const CURRENCIES = {TWD: 1, USD: 32, JPY: 0.21, EUR: 35, CNY: 4.5, KWD: 105}
function rates(from, to) {
  const bad = failure(from) ?? failure(to)
  if (bad) return bad
  // The host makes an empty dataset of a pair without data.
  if (!(from in CURRENCIES) || !(to in CURRENCIES)) return {value: {items: [], unit: ''}}
  const r = random(hash('rate|' + from + to)), items = []
  for (let day = CHART - 40 * DAY; day < END + 5 * DAY; day += DAY) {
    if (r() < 0.25) continue
    items.push({time: day + (r() < 0.5 ? 1 : 8) * HOUR, value: r() < 0.05 ? null : Math.round(CURRENCIES[from] / CURRENCIES[to] * (1 + (r() - 0.5) * 0.04) * 1e6) / 1e6})
  }
  return {value: {items: shuffled(items, r), unit: to}}
}

function forecast(key, kind) {
  const bad = failure(key)
  if (bad) return bad
  const r = random(hash('forecast|' + key + kind))
  if (key === 'TPEX:6488' && kind === 'dividends') return fail('本站尚無此商品的預告', 404)
  const all = kind === 'dividends' ? {amount: 4.5, ex_date: END + 9 * DAY + HOUR, pay_date: END + 40 * DAY} : {time: END + 20 * DAY, period_end_time: END - 40 * DAY, revenue: 1.25e11, eps: 12.34}
  const known = Object.fromEntries(Object.entries(all).filter(() => r() < 0.85))
  return {value: {items: [], unit: /USD/.test(key) ? 'USD' : 'TWD', forecast: known}}
}

/** The answers to the reads market.cjs does not know. */
function events() {
  const made = new Map()
  const once = (name, make) => { if (!made.has(name)) made.set(name, make()); return made.get(name) }
  function read([kind, symbol, field, period]) {
    if (kind === 'currency_rate') return rates(symbol, field)
    if (kind === 'economic') return economic(symbol, field)
    if (kind === 'quandl') return symbol.startsWith('TEST/') ? economic('US', 'QUANDL' + field) : fail('本站尚未登錄此資料集、欄序或 Pine Seeds 商品', 404)
    // `loadPineEventDataset`.
    const key = symbol.toUpperCase()
    if (!/^[A-Z0-9_]{1,32}:[A-Z0-9_.!^-]{1,96}$/.test(key)) return fail('Pine 資料請求需要交易所代碼，例如 TWSE:2330', 404)
    if (kind === 'forecast') return forecast(key, field)
    if (kind === 'financial') return financial(key, field, period)
    if (['dividends', 'earnings', 'splits'].includes(kind)) return corporate(kind, key, field)
    return fail('本站尚未提供此 Pine 資料請求', 422)
  }
  function seed([source, symbol]) {
    if (source !== 'seed_test') return fail('本站尚未登錄此資料集、欄序或 Pine Seeds 商品', 404)
    const bad = failure(symbol)
    if (bad) return bad
    const r = random(hash('seed|' + symbol)), rows = []
    const days = new Set(dates(symbol, r, 4))
    for (const day of days) {
      const open = 50 + Math.round(r() * 1000) / 100, close = open + Math.round((r() - 0.5) * 300) / 100
      rows.push({openTime: day, closeTime: day + DAY, availableAt: day + DAY + Math.floor(r() * 60) * HOUR, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: Math.floor(r() * 1000)})
    }
    return {value: rows}
  }
  const fund = /^FUND:(TWSE|TPEX);([0-9A-Z]+);([A-Z][A-Z0-9_]*)_(FQ|FH|FY|TTM|D)$/i, series = /^ECONOMICS:(TW|US)([A-Z]+)$/i
  /** `instrument`, `bars` of a ticker of data, `undefined` for any other. */
  function special(ticker) {
    const f = fund.exec(ticker.toUpperCase()), e = series.exec(ticker.toUpperCase())
    if (f) {
      const found = financial(f[1] + ':' + f[2], f[3], f[4])
      if (found.error) return found
      const unit = found.value.unit, scale = unit === 'TWD/share' ? 10000 : unit === 'ratio' ? 100 : 1, id = f[0]
      const none = unit === 'ratio' || unit === 'shares' ? 'NONE' : 'TWD'
      return {points: found.value.items, zone: 'America/New_York', info: {ticker: id.slice(5), tickerid: id, prefix: 'FUND', root: id.slice(5), description: f[3] + ' ' + f[2], type: 'index', currency: none,
        timezone: 'America/New_York', session: '24x7', session_extended: '24x7', volumetype: 'n/a', pricescale: scale, minmove: 1, mintick: 1 / scale, mincontract: 1, pointvalue: 1, timeframes: {finest: '1D', default: '1D'}}}
    }
    if (e) {
      const found = economic(e[1], e[2])
      if (found.error) return found
      return {points: found.value.items, zone: 'UTC', info: {ticker: e[1] + e[2], tickerid: 'ECONOMICS:' + e[1] + e[2], prefix: 'ECONOMICS', description: 'a series', type: 'economic', currency: '', timezone: 'Etc/UTC',
        session: '24x7', session_extended: '24x7', timeframes: {finest: '1D', default: '1D'}}}
    }
  }
  /** Bars of one value: days, or of weeks and months the values put together. */
  function bars({points, zone}, timeframe) {
    const name = /^1?([DWM])$/.exec(timeframe)?.[1]
    if (!name || zone === 'UTC' && name !== 'D') return zone === 'UTC' || /^\d+[DWM]$/.test(timeframe) ? fail('本站目前只提供此經濟序列未調整的日線', 422) : {value: []}
    const first = day => name === 'D' ? day : name === 'W' ? day - ((new Date(day).getUTCDay() + 6) % 7) * DAY : Date.UTC(new Date(day).getUTCFullYear(), new Date(day).getUTCMonth(), 1)
    const next = day => name === 'D' ? day + DAY : name === 'W' ? day + 7 * DAY : Date.UTC(new Date(day).getUTCFullYear(), new Date(day).getUTCMonth() + 1, 1)
    const at = day => zone === 'UTC' ? day : newYork(day).openTime
    const out = []
    for (const p of points.slice().sort((a, b) => a.time - b.time)) {
      const day = Math.floor(p.time / DAY) * DAY, start = first(day), value = p.value ?? NaN, last = out.at(-1)
      if (iso(day) > '2026-02-11') continue
      if (last?.start === start) {
        if (!Number.isNaN(value)) Object.assign(last, {open: Number.isNaN(last.open) ? value : last.open, high: Number.isNaN(last.high) ? value : Math.max(last.high, value), low: Number.isNaN(last.low) ? value : Math.min(last.low, value), close: value, missing: false})
        continue
      }
      out.push({start, time: at(start), closeTime: at(next(start)), forming: false, missing: p.value === null, gapBefore: false, open: value, high: value, low: value, close: value, volume: NaN})
    }
    return {value: out.map(({start, ...b}) => b)}
  }
  return {
    events: args => once(JSON.stringify(args), () => read(args)),
    seed: args => once('seed' + JSON.stringify(args), () => seed(args)),
    special: ticker => once('ticker' + ticker, () => special(ticker)),
    bars: (ticker, timeframe) => once('bars' + timeframe + ' ' + ticker, () => { const s = special(ticker); return s.error ? s : bars(s, timeframe) }),
  }
}

module.exports = {events}
