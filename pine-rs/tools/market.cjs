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
//
// A ticker with settings (`={"adjustment":"splits","symbol":…}`, `…;heikinashi`,
// a Renko chart, …) is answered from the same minutes by the site's own rules
// (web/src/pine-tickers.ts), in the order web/src/pine-feed.ts applies them:
// the session, the prices adjusted, the bars of the timeframe, the price chart
// of all of them up to the range's end, the range.
'use strict'
const {readFileSync} = require('node:fs')
const {stripTypeScriptTypes} = require('node:module')
const path = require('node:path')

/** A module of web/src without its types, as an object of what it exports. */
function sourceOf(name, imports = {}) {
  process.removeAllListeners('warning')
  const text = stripTypeScriptTypes(readFileSync(path.join(__dirname, '..', '..', 'web', 'src', name), 'utf8'))
  const names = [...text.matchAll(/^export (?:const|function) (\w+)/gm)].map(m => m[1])
  const body = text.replace(/^import .*$/gm, '').replace(/^export /gm, '')
  return new Function(...Object.keys(imports), body + '\nreturn {' + names.join(',') + '}')(...Object.values(imports))
}
const {derivePineChart, pineTickerContext} = sourceOf('pine-tickers.ts')
const {aggregateDaily, calendarPeriodSpans, parsePineTimeframe, periodEnd, tradingDaySpans} = sourceOf('pine-periods.ts', {pineTickerContext})

const DAY = 86400000, MIN = 60000, TZ = 8 * 3600000
const iso = t => new Date(t).toISOString().slice(0, 10)
const at = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00+08:00')

/**
 * noise: a seed for prices that jump about (0: the smooth wave of the probes);
 * missing: the share of minutes without a volume; since: the first day of the
 * calendar, `from` without it (a bar of several days is counted from the
 * year's first session: without its January the clock has no `2D`);
 * days: another kind of day now and then (DESIGN.md §1.16, for orders): one
 * price at the limit up or down, an opening gap, a wild day, a day without a
 * trade; its prices are multiples of `tick`; info: what the symbol says of
 * itself otherwise.
 * until: the market as it is at a time, `{time, share}`: the last minute has come as
 * far as `share` of its way, and the bars that are not over are `forming`.
 */
function market({from = '2026-01-05', to = '2026-02-27', holidays = [], suspended = [], step = 1, cutoff, future = 40, price = 100,
  symbol = 'TWSE:2330', noise = 0, missing = 0, since = from, days = false, tick = 0.01, info = {}, until} = {}) {
  const closed = new Set(holidays), halted = new Set(suspended)
  const calendar = [], open = []
  for (let t = Date.parse(since); t <= Date.parse(to) + future * DAY; t += DAY) {
    const d = iso(t), wd = new Date(t).getUTCDay(), o = wd >= 1 && wd <= 5 && !closed.has(d)
    calendar.push({date: d, open: o}); if (o && d >= from && t <= Date.parse(to)) open.push(d)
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
  const onTick = x => Math.max(tick, Math.round(Math.round(x / tick) * tick * 1e6) / 1e6)
  for (const d of open) {
    if (halted.has(d)) continue
    const t0 = at(d, '09:00')
    if (days) {
      const kind = random(), turn = random() < 0.5 ? 1 : -1, still = kind < 0.12 || kind >= 0.32 && kind < 0.38
      if (kind < 0.12) last = onTick(last * (1 + turn * 0.1))
      else if (kind < 0.32) last = onTick(last * (1 + turn * (0.02 + random() * 0.05)))
      const swing = kind >= 0.38 && kind < 0.5 ? 0.02 : 0.004
      for (let m = 0; m < 265; m += step) {
        const times = {date: d, time: t0 + m * MIN, closeTime: t0 + Math.min(m + step, 265) * MIN}
        const o = last, c = still ? o : onTick(o * (1 + (random() - 0.5) * swing))
        last = c
        minutes.push({...times, open: o, close: c, high: still ? o : onTick(Math.max(o, c) * (1 + random() * swing / 4)), low: still ? o : onTick(Math.min(o, c) * (1 - random() * swing / 4)),
          volume: still && kind >= 0.32 ? 0 : random() < missing ? null : Math.floor(random() * 900)})
      }
      continue
    }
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
  if (until) {
    while (minutes.at(-1)?.time >= until.time) minutes.pop()
    const b = minutes.at(-1), part = until.share
    if (b?.closeTime > until.time) {
      const close = round(b.open + (b.close - b.open) * part + (part - 0.5) * 0.4)
      Object.assign(b, {close, high: Math.max(b.open, close, round(b.open + (b.high - b.open) * part)),
        low: Math.min(b.open, close, round(b.open - (b.open - b.low) * part)), volume: b.volume === null ? null : Math.round(b.volume * part)})
    }
  }
  const base = {forming: false, missing: false, gapBefore: false}
  const merge = (rows, open, close, extra = {}) => ({time: open, closeTime: close, ...base, ...extra, open: rows[0].open,
    high: Math.max(...rows.map(r => r.high)), low: Math.min(...rows.map(r => r.low)), close: rows.at(-1).close,
    volume: rows.some(r => r.volume === null) ? null : rows.reduce((a, r) => a + r.volume, 0)})
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r) } return [...m.values()] }
  // The prices of an adjusted ticker, to eight decimals (web/src/pine-data.ts):
  // two for one from 2026-02-03, a dividend on 2025-12-30 and one on 2026-02-06.
  const adjusted = (rows, mode) => mode !== 'splits' && mode !== 'dividends' ? rows : rows.map(r => {
    const split = r.date < '2026-02-03' ? 2 : 1
    const cash = mode === 'splits' ? 1 : (r.date < '2025-12-30' ? 0.97 : 1) * (r.date < '2026-02-06' ? 0.985 : 1)
    const scaled = x => Math.round(x / split * cash * 1e8) / 1e8
    return split * cash === 1 ? r : {...r, open: scaled(r.open), high: scaled(r.high), low: scaled(r.low), close: scaled(r.close), volume: r.volume === null ? null : r.volume * split}
  })
  // The one bar of the after-hours session, 14:30-14:31 at the day's close.
  const extended = rows => group(rows, r => r.date).flatMap((rs, i) => [...rs, {date: rs[0].date, time: at(rs[0].date, '14:30'), closeTime: at(rs[0].date, '14:31'),
    open: rs.at(-1).close, high: rs.at(-1).close, low: rs.at(-1).close, close: rs.at(-1).close, volume: 10 + i % 5, late: true}])
  const minuteBars = (minutes, n) => group(minutes, r => r.date + (r.late ? 'late' : Math.floor((r.time - at(r.date, '09:00')) / (n * MIN)))).map(rs => {
    if (rs[0].late) return merge(rs, rs[0].time, Math.min(rs[0].time + n * MIN, at(rs[0].date, '14:31')))
    const s = at(rs[0].date, '09:00'), i = Math.floor((rs[0].time - s) / (n * MIN))
    return merge(rs, s + i * n * MIN, Math.min(s + (i + 1) * n * MIN, at(rs[0].date, '13:25')))
  })
  const late = symbol.startsWith('TWSE') ? '15:00' : '13:25'
  const daily = (minutes, session) => group(minutes, r => r.date).map(rs => ({date: rs[0].date, ...merge(rs, at(rs[0].date, '09:00'), at(rs[0].date, session === 'extended' ? late : '13:25'),
    {auctionCloseTime: Date.parse(rs[0].date + 'T13:33:59.999+08:00')})}))
  const weekEnd = d => { const t = Date.parse(d); return iso(t + (7 - (new Date(t).getUTCDay() || 7)) * DAY) }
  const monthEnd = d => { const x = new Date(Date.parse(d)); return iso(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)) }
  const cut = cutoff ?? to
  const calendarBars = (minutes, end) => {
    const spans = new Map()
    for (const c of calendar) if (c.open) { const k = end(c.date); const p = spans.get(k); if (p) p.end = c.date; else spans.set(k, {start: c.date, end: c.date}) }
    return group(minutes, r => end(r.date)).map(rs => {
      const s = spans.get(end(rs[0].date))
      return merge(rs, at(s.start, '09:00'), at(s.end, '13:25'), {forming: s.end > cut, auctionCloseTime: Date.parse(s.end + 'T13:33:59.999+08:00')})
    })
  }
  // Several days, weeks or months, and these of an extended session: the
  // site's own aggregation (`loadPineDataset`).
  const periodBars = (minutes, {unit, multiplier}, session) => {
    const venue = symbol.startsWith('TWSE') ? 'twse' : 'tpex'
    const close = date => at(date, session === 'extended' ? late : '13:25')
    const rows = daily(minutes, session).map(({time, auctionCloseTime, ...b}) => ({...b, openTime: time}))
    if (!rows.length) return []
    const span = unit === 'D' ? tradingDaySpans(calendar, rows, multiplier, cut) : undefined
    const endOf = span ? date => span(date).end : date => periodEnd(date, unit, multiplier)
    const bars = aggregateDaily(rows, endOf, cut, calendar, venue, session)
    const spans = span ? undefined : calendarPeriodSpans(calendar, endOf)
    for (const bar of bars) {
      const {start, end} = span ? span(bar.date) : spans.get(endOf(bar.date))
      bar.openTime = span ? at(start, '09:00') : Math.min(bar.openTime, at(start, '09:00'))
      bar.closeTime = span ? close(end) : Math.max(bar.closeTime, close(end))
    }
    return bars.map(({openTime, date, ...b}) => ({...b, time: openTime}))
  }
  const cache = new Map()
  const compute = (tf, {session, adjustment}) => {
    const rows = adjusted(minutes, adjustment)
    if (/^\d+$/.test(tf)) return minuteBars(session === 'extended' ? extended(rows) : rows, +tf)
    let frame
    try { frame = parsePineTimeframe(tf) } catch { return undefined }
    if (!['D', 'W', 'M'].includes(frame.unit)) return undefined
    if (frame.unit === 'D' && frame.multiplier === 1) return daily(rows, session).map(({date, ...b}) => b)
    if (frame.multiplier === 1 && session !== 'extended') return calendarBars(rows, frame.unit === 'W' ? weekEnd : monthEnd)
    return periodBars(rows, frame, session)
  }
  /** Every bar of a timeframe, of the regular session as traded unless `ticker` (pineTickerContext) says otherwise. */
  const bars = (tf, {session, adjustment} = {}) => {
    const key = [tf, session === 'extended', adjustment === 'splits' || adjustment === 'dividends' ? adjustment : ''].join(' ')
    if (!cache.has(key)) {
      const rows = compute(tf, {session, adjustment}), last = rows?.at(-1)
      if (until && last) last.forming = last.closeTime > until.time
      cache.set(key, rows)
    }
    return cache.get(key)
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
    pointvalue: 1, mincontract: 1, country: 'TW', volumetype: 'n/a', timeframes: {finest: '1S', default: '1D'}, ...info}
  return {calendar, bars, window, symbolInfo, symbol, open, bare, chart,
    /** `request.market` of a chart of this symbol. */
    at: timeframe => ({symbol, timeframe, symbolInfo})}
}

/**
 * The host's side of the reads: `answer(resource, args)` gives `{value}` or
 * `{error, status}`. The same window of the same dataset is the same array, so
 * it is converted once however often it is asked for. `data`: the requests of
 * data (events.cjs).
 */
function answers(chart, others = {}, data) {
  const windows = new Map()
  const of = ticker => ticker === chart.symbol ? chart : others[ticker]
  /** The market of a ticker with settings, and the settings; `error` as the site's feed fails. */
  const find = ticker => {
    if (typeof ticker !== 'string' || !ticker.startsWith('={') && !ticker.includes(';')) return {who: of(ticker), context: {chart: 'standard'}}
    try { const context = pineTickerContext(ticker); return {who: of(context.symbol), context} } catch (e) { return {error: e.message} }
  }
  return function answer(resource, args) {
    const [a, b, c] = args
    if (data && resource === 'events') return data.events(args)
    if (data && resource === 'seed') return data.seed(args)
    const special = data && (resource === 'symbol' || resource === 'bars') ? data.special(String(a)) : undefined
    if (special?.error) return special
    if (special && resource === 'symbol') return {value: special.info}
    if (special) {
      const {value, error: failed, status} = data.bars(a, b), key = JSON.stringify([a, b, c?.from ?? null, c?.to ?? null, c?.limit ?? null])
      if (failed) return {error: failed, status}
      if (!windows.has(key)) windows.set(key, chart.window(value, c))
      return {value: windows.get(key)}
    }
    if (resource === 'footprints') {
      const {who, context, error} = find(a), key = JSON.stringify([resource, ...args])
      if (error) return {error}
      const known = data?.special(String(a)) ? data.bars(a, b).value : who?.bars(b, context)
      if (!known) return {error: '找不到商品', status: 404}
      const {from, to, limit, ticksPerRow} = c, info = data?.special(String(a))?.info ?? who.symbolInfo
      if (!windows.has(key)) windows.set(key, footprints(chart.window(known, {from, to: to == null ? undefined : to - 1, limit}), ticksPerRow * info.mintick))
      return {value: windows.get(key)}
    }
    if (resource === 'calendar') return {value: chart.calendar.filter(d => d.date.startsWith(String(a)))}
    const {who, context, error} = resource === 'symbol' || resource === 'bars' ? find(a) : {}
    if (error) return {error}
    if (resource === 'symbol') return !who ? {error: '找不到商品', status: 404}
      : {value: a === who.symbol ? who.symbolInfo : {...who.symbolInfo, tickerid: a}}
    if (resource === 'bars') {
      if (!who) return {error: '找不到商品', status: 404}
      const rows = who.bars(b, context)
      if (!rows) return {error: '不支援的週期 ' + b, status: 422}
      const key = JSON.stringify([a, b, c?.from ?? null, c?.to ?? null, c?.limit ?? null])
      if (!windows.has(key)) {
        const all = context.chart === 'standard' ? rows : priceChart(who.window(rows, {to: c?.to}), context, who.symbolInfo.mintick)
        windows.set(key, who.window(all, c).map(who.bare))
      }
      return {value: windows.get(key)}
    }
    return {error: '測試行情未提供此外部資源 (' + resource + ')'}
  }
}

/**
 * Made-up volumes at the prices of bars (`FootprintBar`, web/src/pine-footprints.ts): by the time of a bar and
 * the size of a row alone. Bars without one, rows without volume between others, two levels in a row, levels
 * outside the bar or without a price, in any order.
 */
function footprints(rows, size) {
  const out = []
  for (const bar of rows) {
    let a = (bar.time / MIN + Math.round(size * 1e4)) >>> 0
    const random = () => { a = Math.imul(a ^ (a >>> 15), 0x2C1B3C6D) + 0x9E3779B9 >>> 0; a = Math.imul(a ^ (a >>> 12), 0x297A2D39) >>> 0; return ((a ^ (a >>> 15)) >>> 0) / 4294967296 }
    const kind = random()
    if (kind < 0.1) continue
    const levels = [], first = Math.floor(bar.low / size + 1e-9), last = Math.max(first, Math.ceil(bar.high / size - 1e-9) - 1)
    const step = Math.max(1, Math.ceil((last - first + 1) / 40)), even = random() < 0.2
    for (let i = first; i <= last; i += step) {
      if (random() < 0.15) continue
      const amount = () => even ? 100 : random() < 0.15 ? 0 : Math.floor(random() * 900)
      levels.push({price: Math.round(i * size * 1e8) / 1e8, buyVolume: amount(), sellVolume: amount()})
      if (random() < 0.05) levels.push({price: Math.round(i * size * 1e8) / 1e8, buyVolume: 7, sellVolume: random() < 0.5 ? null : 3})
    }
    if (kind < 0.15) levels.push({price: null, buyVolume: 5, sellVolume: 5})
    if (kind < 0.2) levels.push({price: Math.round((last + 3) * size * 1e8) / 1e8, buyVolume: 11, sellVolume: 0})
    if (kind < 0.3) levels.reverse()
    out.push({openTime: bar.time, levels: kind > 0.97 ? [] : levels})
  }
  return out
}

/** The bars of a price chart (Heikin Ashi, Renko, …) of all the bars before the end of a range. */
function priceChart(rows, context, mintick) {
  return derivePineChart(rows.map(({time, ...b}) => ({...b, openTime: time})), context, mintick)
    .map(({openTime, ...b}) => ({...b, time: openTime, open: b.open ?? NaN, high: b.high ?? NaN, low: b.low ?? NaN, close: b.close ?? NaN}))
}

module.exports = {market, answers, iso, TZ}
