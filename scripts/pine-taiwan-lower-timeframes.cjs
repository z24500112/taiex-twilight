// Usage: node --experimental-strip-types scripts/pine-taiwan-lower-timeframes.cjs <preview> <report> [API receipt] [baseline report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { gunzipSync } = require('node:zlib')
const path = require('node:path')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { captureFiles, marketOf, record, totals } = require('./pine-taiwan-earnings.cjs')
const { feedFiles, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')

const manifest = 'pine-tv-taiwan-lower-timeframes-20261124.json'
const siteFile = 'pine-site-taiwan-lower-timeframes-20261124.json.gz'
const dailyFile = 'pine-site-taiwan-self-actions-20261124.json.gz'
const calendarFile = 'pine-site-calendar-multiples-20261124.json'
const columns = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume', 'previous', 'sma3']
const inputs = columns.slice(0, 7)
const prefix = /^TW(?:MIN(?:META)?|ARR|CHUNK)~/
const localDay = stamp => new Date(stamp + 28_800_000).toISOString().slice(0, 10)
const sha = value => createHash('sha256').update(value).digest('hex')
const read = name => readFile(path.join(replayInputs, name))
const sum = checks => totals(Object.values(checks))
const key = (symbol, frame) => `${symbol}-${frame}`
const active = (fixture, time) => fixture.windows.some(([from, until]) => localDay(time) >= from && localDay(time) < until)

function quote(raw) {
  const cells = raw.split(',').map(cell => cell === 'NaN' ? null : Number(cell))
  assert.equal(cells.length, columns.length)
  assert.ok(cells.every(cell => cell === null || Number.isFinite(cell)), raw)
  return cells[0] === null ? null : Object.fromEntries(columns.map((field, i) => [field, cells[i]]))
}

function parseLogs(logs) {
  const chart = new Map(), series = new Map(), seen = new Set()
  let duplicateLines = 0
  let metadata
  for (const line of logs) {
    // A dynamic request can repeat identical early log entries while the
    // source context is being initialized. Preserve them in the raw exports.
    if (seen.has(line)) { duplicateLines++; continue }
    seen.add(line)
    const [tag, ...parts] = line.split('~')
    if (tag === 'TWMINMETA') {
      assert.equal(metadata, undefined)
      metadata = parts
    } else if (tag === 'TWMIN') {
      const [bar, raw] = parts.map(quote)
      assert.ok(bar && !chart.has(bar.time))
      chart.set(bar.time, { bar, raw })
    } else if (tag === 'TWARR' || tag === 'TWCHUNK') {
      const [parent, symbol, frame, countText, ...body] = parts
      const time = Number(parent), count = Number(countText)
      assert.ok(Number.isSafeInteger(time) && Number.isInteger(count) && count >= 0 && count <= 3600)
      const id = `${time}/${symbol}/${frame}`
      const begin = tag === 'TWARR' ? 0 : Number(body.shift())
      const payload = body[0]
      assert.equal(body.length, 1)
      const rows = payload ? payload.split(';').map(quote) : []
      assert.ok(Number.isInteger(begin) && begin >= 0 && begin + rows.length <= count)
      if (!series.has(id)) series.set(id, { time, symbol, frame, count, values: Array(count).fill(undefined) })
      const saved = series.get(id)
      assert.equal(saved.values.length, count)
      for (const [i, row] of rows.entries()) {
        assert.equal(saved.values[begin + i], undefined)
        assert.ok(row)
        saved.values[begin + i] = row
      }
    } else {
      throw Error('Unexpected Pine Logs line: ' + line.slice(0, 160))
    }
  }
  assert.ok(metadata && chart.size)
  for (const item of series.values()) {
    assert.ok(chart.has(item.time))
    assert.ok(item.values.every((value, i) => value && (!i || value.time > item.values[i - 1].time)))
  }
  return { chart, series, metadata, duplicateLines }
}

function priceEqual(a, b) {
  const numeric = (value, field) => Number.isFinite(value[field]) ? value[field] : null
  return a != null && b != null && inputs.every(field => sameNumericValue(numeric(a, field), numeric(b, field)))
}

function compareQuote(checks, label, time, expected, actual, fields = columns) {
  record(checks, `${label}.present`, time, !!expected, !!actual)
  if (!expected) return
  for (const name of fields) record(checks, `${label}.${name}`, time, expected[name], actual && Number.isNaN(actual[name]) ? null : actual?.[name])
}

function compareGroup(checks, label, expected, actual, fields) {
  record(checks, `${label}.count`, expected.time, expected.count, actual?.count)
  for (const [i, bar] of expected.values.entries()) compareQuote(checks, label, expected.time, bar, actual?.values[i], fields?.[i])
}

async function readSamples(fixture) {
  return Promise.all(fixture.captures.map(async spec => {
    const { raw, source } = await captureFiles({ ...spec, program: fixture.sources[spec.version] })
    const parsed = parseLogs(messagesFromCSV(raw.toString()))
    const expectedPeriod = spec.version === 5 && spec.frame === '1D' ? 'D' : spec.frame
    assert.deepEqual(parsed.metadata, [`TWSE_DLY:${spec.symbol}`, expectedPeriod, fixture.timezone, fixture.session, 'true', String(spec.last)])
    const times = [...parsed.chart.keys()]
    const outputCount = Array.from(parsed.series.values()).reduce((n, group) => n + group.count, 0)
    assert.deepEqual([times[0], times.at(-1), times.length, parsed.series.size, outputCount],
      [spec.first, spec.last, spec.bars, spec.groups, spec.elements], spec.id)
    return { ...parsed, spec, source }
  }))
}

function feedArchive(samples, fixture) {
  const lookup = new Map(), feeds = []
  for (const { spec, chart } of samples.filter(row => row.spec.version === 6)) {
    const bars = [...chart.values()].map(row => row.raw)
    assert.ok(bars.every(row => row && Number.isSafeInteger(row.time)), spec.id)
    const ticker = symbolWithMode(`TWSE:${spec.symbol}`, 'none')
    feeds.push(...feedFiles(new Map([[ticker, bars]]), { timeframe: spec.frame }, fixture))
    lookup.set(key(spec.symbol, spec.frame), bars)
  }
  return { feeds, lookup }
}

// Both feeds must span the same parent interval. A rolling calculation is
// comparable only when its preceding raw inputs also appear in the records.
function independentInputs(sample, lookup, parentMatches = () => true) {
  const checks = {}, matched = new Map(), continuity = new Map()
  for (const [id, expected] of sample.series) {
    const label = key(expected.symbol, expected.frame)
    const store = lookup.get(label)
    assert.ok(store, id)
    const parent = sample.chart.get(expected.time).bar
    const rows = store.filter(row => row.closeTime > parent.time && row.closeTime <= parent.closeTime)
    record(checks, `${label}.count`, expected.time, expected.count, rows.length)
    for (const [i, native] of expected.values.entries()) {
      compareQuote(checks, label, expected.time, native, rows[i], inputs)
    }
    if (!parentMatches(parent) || expected.count !== rows.length || !expected.values.every((row, i) => priceEqual(row, rows[i]))) {
      continuity.delete(label)
      continue
    }
    const prior = continuity.get(label)
    const verifiedBars = prior?.parentClose === parent.time ? prior.bars : 0
    matched.set(id, rows.map((_, i) => columns.slice(0, inputs.length + Math.min(2, verifiedBars + i))))
    continuity.set(label, { parentClose: parent.closeTime, bars: Math.min(2, verifiedBars + rows.length) })
  }
  return { matched, totals: sum(checks), checks }
}

async function replay(page, sample, fixture, calendars, bars, feeds, symbolInfo) {
  const { spec } = sample
  const market = marketOf({ ...fixture, symbol: `TWSE_DLY:${spec.symbol}`, timeframe: spec.frame, currency: 'TWD', mintick: 0.05 })
  if (symbolInfo) market.symbolInfo = symbolInfo
  const outcome = await executeChart(page, sample.source, bars, market, false, [], feeds, [], 'static', {}, [], { calendars, logs: true })
  if (outcome.status !== 'model') return { status: outcome.status, message: outcome.message }
  return { status: 'model', ...parseLogs(pineMessages(outcome.logs, prefix)) }
}

function compareNative(sample, replayed, independent, fixture) {
  if (replayed.status !== 'model') return replayed
  const checks = {}, verifiedInputs = {}, coverage = {}
  record(checks, 'metadata', sample.spec.last, sample.metadata.join('~'), replayed.metadata.join('~'))
  record(checks, 'parent.rows', sample.spec.last, sample.chart.size, replayed.chart.size)
  record(checks, 'array.groups', sample.spec.last, sample.series.size, replayed.series.size)
  for (const [time, expected] of sample.chart) {
    const actual = replayed.chart.get(time)
    const fields = active(fixture, time) ? columns : inputs
    compareQuote(checks, 'chart', time, expected.bar, actual?.bar, fields)
    compareQuote(checks, 'unadjusted', time, expected.raw, actual?.raw, fields)
  }
  for (const [id, expected] of sample.series) {
    const group = replayed.series.get(id), label = key(expected.symbol, expected.frame)
    const counts = coverage[label] ??= { groups: 0, sameInput: 0, empty: 0, elements: 0, zeroVolume: 0, shortened: 0 }
    counts.groups++
    counts.empty += Number(!expected.count)
    counts.elements += expected.count
    counts.zeroVolume += expected.values.filter(row => row.volume === 0).length
    counts.shortened += expected.values.filter(row => row.closeTime - row.time < Number(expected.frame) * 60_000).length
    compareGroup(checks, label, expected, group)
    const fields = independent.matched.get(id)
    if (fields) {
      counts.sameInput++
      compareGroup(verifiedInputs, label, expected, group, fields)
    }
  }
  return { status: replayed.status, totals: sum(checks), sameInput: sum(verifiedInputs), checks, verifiedInputs, coverage }
}

async function dailyRefreshFromAPI(receiptFile, inputs) {
  const [bytes, receipt] = await Promise.all([
    read('pine-site-taiwan-period-volume-20261125.json'), readFile(receiptFile, 'utf8'),
  ])
  inputs.periodDaily = sha(bytes)
  assert.equal(receipt.match(/PINE_PERIOD_DAILY_INPUT ([a-f0-9]{64})/)?.[1], inputs.periodDaily)
  assert.match(receipt, /--- PASS: TestPineTaiwanPeriodDailyInputs\b/)
  const spec = JSON.parse(bytes)
  const [,symbol,json] = receipt.match(/PINE_PERIOD_DAILY_API (\w+) (\[[^\r\n]+\])/) ?? []
  assert.equal(symbol,spec.symbol)
  const rows = JSON.parse(json)
  assert.equal(rows.length,spec.prices.length)
  for (const [i,row] of rows.entries()) {
    const price = spec.prices[i]
    for (const field of ['date','open','high','low','close','volume','market','source','revision']) assert.equal(row[field],price[field],row.date+'/'+field)
    assert.ok(Number.isSafeInteger(row.non_block_volume)&&row.volume_basis==='twse_non_block')
  }
  inputs.period_daily_api = sha(JSON.stringify(rows))
  return rows.map(row=>({...row,symbol}))
}

function applyDailyRefresh(daily, dailyRefresh){
  for (const { symbol, ...row } of dailyRefresh) {
    const index = daily[symbol]?.findIndex(previous => previous.date === row.date) ?? -1
    assert.ok(index >= 0, `${symbol}/${row.date} has no prior daily capture`)
    const previous = daily[symbol][index]
    for (const field of ['open', 'high', 'low', 'close', 'market']) assert.equal(row[field], previous[field], `${symbol}/${row.date}/${field}`)
    if (previous.non_block_volume !== null) assert.equal(row.non_block_volume, previous.non_block_volume)
    daily[symbol][index] = { ...previous, non_block_volume: row.non_block_volume }
  }
}

async function siteArchive(fixture, siteReceipt, evidence, calendar, { fullDaily = false, higherTimeframes = [], dailyRefresh = [] } = {}) {
  const [siteBytes, dailyBytes, receipt, { createPineFeed }] = await Promise.all([
    read(siteFile), read(dailyFile), readFile(siteReceipt, 'utf8'), import('../web/src/pine-feed.ts'),
  ])
  const snapshot = JSON.parse(gunzipSync(siteBytes)), daily = JSON.parse(gunzipSync(dailyBytes)).daily
  applyDailyRefresh(daily, dailyRefresh)
  assert.equal(snapshot.from, fixture.sourceWindow[0])
  assert.equal(snapshot.cutoff, '2026-11-24')
  evidence.site = sha(siteBytes)
  evidence.daily = sha(dailyBytes)
  assert.equal(receipt.match(/PINE_LOWER_TIMEFRAME_INPUT ([a-f0-9]{64})/)?.[1], evidence.site)
  assert.match(receipt, /--- PASS: TestPineTaiwanLowerTimeframeInputs\b/)
  const api = new Map()
  for (const [, symbol, frame, json] of receipt.matchAll(/PINE_LOWER_TIMEFRAME_API (\w+) (\d+) (\[[^\r\n]+\])/g)) {
    const name = key(symbol, frame)
    assert.ok(!api.has(name), name)
    api.set(name, JSON.parse(json))
  }
  assert.equal(api.size, snapshot.references.length * fixture.frames.length)
  evidence.minute_api = sha(JSON.stringify([...api].sort(([a], [b]) => a.localeCompare(b))))
  const feed = createPineFeed(snapshot.cutoff, async url => {
    const { pathname, searchParams: query } = new URL(url, 'http://localhost')
    const id = decodeURIComponent(pathname.split('/').at(-1))
    if (pathname.startsWith('/instruments/')) {
      const instrument = snapshot.references.find(row => row.symbol === id)
      assert.ok(instrument, url)
      const lastPrice = daily[id]?.findLast(row => row.date < snapshot.cutoff)?.close
      return { ...instrument, pine_reference_price: lastPrice }
    }
    if (pathname.startsWith('/prices/')) return { items: (daily[id] ?? []).filter(row => row.date <= query.get('end')) }
    if (pathname === '/pine-calendar') return { items: calendar.filter(row => row.date >= query.get('from') && row.date <= query.get('to')) }
    if (pathname === '/realtime/quotes') return { items: [] }
    if (pathname.endsWith('/date')) {
      const symbol = pathname.split('/').at(-2)
      return { date: api.get(key(symbol, '1'))?.findLast(row => row.date <= query.get('date'))?.date ?? null }
    }
    if (pathname.startsWith('/realtime/candles/')) {
      assert.equal(query.get('include_closing_auction'), 'false')
      const rows = api.get(key(id, query.get('interval')))
      assert.ok(rows, url)
      return { items: rows.filter(row => row.date <= query.get('date')), volume_unit: 'shares' }
    }
    throw Error('Missing recorded resource ' + url)
  })
  const lookup = new Map(), feeds = [], sources = {}
  const range = { from: Date.parse(snapshot.from + 'T00:00:00+08:00'), to: Date.parse(snapshot.cutoff + 'T23:59:59.999+08:00') }
  try {
    for (const { symbol } of snapshot.references) {
      const raw = symbolWithMode(`TWSE:${symbol}`, 'none')
      const info = await feed.lookupSymbolInfo(`TWSE_DLY:${symbol}`)
      const frames = daily[symbol] ? [...fixture.frames, '1D', ...higherTimeframes] : fixture.frames
      for (const timeframe of frames) {
        const allDays = (fullDaily && timeframe === '1D') || higherTimeframes.includes(timeframe)
        const rows = await feed.loadRange({ symbol: raw, timeframe }, allDays ? { to: range.to } : range)
        const name = key(symbol, timeframe)
        lookup.set(name, rows)
        feeds.push(...feedFiles(new Map([[raw, rows]]), { timeframe }, fixture).map(entry => ({
          ...entry, symbolInfo: { ...info, prefix: 'TWSE', tickerid: entry.symbol },
        })))
        const kinds = Object.groupBy(api.get(name)?.filter(row => row.session === 'regular') ?? [], row => row.source)
        sources[name] = { rows: rows.length, official: kinds.official?.length ?? 0, sampled: kinds.sampled?.length ?? 0 }
      }
    }
    const info = new Map(await Promise.all(snapshot.references.map(async ({ symbol }) => [symbol, await feed.lookupSymbolInfo(`TWSE_DLY:${symbol}`)])))
    return { lookup, feeds, info, sources, officialDays: snapshot.official_days.length }
  } finally {
    feed.destroy()
  }
}

async function replaySite(page, sample, fixture, calendars, site) {
  const { symbol, frame } = sample.spec
  const bars = site.lookup.get(key(symbol, frame))
  assert.ok(bars?.length, sample.spec.id)
  const byTime = new Map(bars.map(bar => [bar.time, bar]))
  const parentMatches = parent => priceEqual(parent, byTime.get(parent.time))
  const inputComparison = independentInputs(sample, site.lookup, parentMatches)
  const outcome = await replay(page, sample, fixture, calendars, bars, site.feeds, site.info.get(symbol))
  if (outcome.status !== 'model') return outcome
  const checks = {}, parentInputs = {}
  let matchingParents = 0
  for (const [time, { bar, raw }] of sample.chart) {
    compareQuote(parentInputs, 'parent', time, bar, byTime.get(time), inputs)
    if (!parentMatches(bar)) continue
    matchingParents++
    compareQuote(checks, 'parent', time, bar, outcome.chart.get(time)?.bar, inputs)
    if (priceEqual(bar, raw)) compareQuote(checks, 'rawParent', time, raw, outcome.chart.get(time)?.raw, inputs)
  }
  for (const [id, fields] of inputComparison.matched) {
    const expected = sample.series.get(id)
    compareGroup(checks, key(expected.symbol, expected.frame), expected, outcome.series.get(id), fields)
  }
  return { status: 'model', matchingParents, totalParents: sample.chart.size,
    matchingGroups: inputComparison.matched.size, totalGroups: sample.series.size, totals: sum(checks), checks,
    parentInputs, requestedInputs: inputComparison.totals, requestedInputChecks: inputComparison.checks }
}

function missingSourceCandles(samples, native, site) {
  const index = lookup => new Map([...lookup].map(([name, bars]) => [name, new Map(bars.map(bar => [bar.time, bar]))]))
  const nativeBars = index(native.lookup), siteBars = site && index(site.lookup), results = new Map()
  const quote = bar => bar ? Object.fromEntries(inputs.map(field => [field, bar[field]])) : null
  for (const { spec, series } of samples) {
    for (const { symbol, frame, values } of series.values()) {
      const name = key(symbol, frame)
      for (const bar of values) {
        const id = `${name}/${bar.time}`
        if (nativeBars.get(name).has(bar.time) || results.has(id)) continue
        const actual = siteBars?.get(name)?.get(bar.time)
        results.set(id, { symbol, frame, capture: spec.id, nativeRequest: quote(bar), site: quote(actual), sameSiteQuote: priceEqual(bar, actual) })
      }
    }
  }
  return [...results.values()]
}

async function main() {
  const [dist, out, siteReceipt, baselinePath] = process.argv.slice(2)
  assert.ok(dist && out, 'Pass preview and report paths')
  const [manifestBytes, calendarBytes] = await Promise.all([read(manifest), read(calendarFile)])
  const fixture = JSON.parse(manifestBytes), calendar = JSON.parse(calendarBytes)
  const calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  const samples = await readSamples(fixture)
  const archive = feedArchive(samples, fixture)
  const inputs = { native: sha(manifestBytes), calendar: sha(calendarBytes) }
  const site = siteReceipt && await siteArchive(fixture, siteReceipt, inputs, calendar)
  const cases = []
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    for (const sample of samples.filter(row => row.series.size)) {
      const independent = independentInputs(sample, archive.lookup)
      const replayed = await replay(page, sample, fixture, calendars, [...sample.chart.values()].map(row => row.bar), archive.feeds)
      const native = compareNative(sample, replayed, independent, fixture)
      const actualSite = site && await replaySite(page, sample, fixture, calendars, site)
      cases.push({ id: sample.spec.id, native, sourceInputs: independent.totals, sourceChecks: independent.checks, site: actualSite })
      console.log(JSON.stringify({ id: sample.spec.id, native: native.totals ?? native, sameInput: native.sameInput, inputs: independent.totals, site: actualSite?.totals }))
    }
    const summary = {
      native: totals(cases.flatMap(item => item.native.totals ? [item.native.totals] : [])),
      sameInput: totals(cases.flatMap(item => item.native.sameInput ? [item.native.sameInput] : [])),
      sourceInputs: totals(cases.map(item => item.sourceInputs)),
      site: site && totals(cases.flatMap(item => item.site?.totals ? [item.site.totals] : [])),
    }
    assert.ok(cases.every(item => item.native.status === 'model' && (!site || item.site.status === 'model')), 'A stock or timeframe could not replay')
    let baseline
    if (baselinePath) {
      const before = JSON.parse(await readFile(baselinePath, 'utf8'))
      assert.equal(before.inputs.native, inputs.native)
      assert.equal(before.inputs.calendar, inputs.calendar)
      assert.equal(before.summary.sameInput.compared, summary.sameInput.compared)
      assert.ok(before.summary.sameInput.differences > 0 && summary.sameInput.differences === 0)
      baseline = { runtime_sha256: before.runtime_sha256, native: before.summary.native, sameInput: before.summary.sameInput }
    }
    const source = { officialDays: site?.officialDays, frames: site?.sources, missingCandles: missingSourceCandles(samples, archive, site) }
    await writeFile(out, JSON.stringify({ runtime_sha256, inputs, cases, summary, baseline, source }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
  })
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
module.exports = { applyDailyRefresh, dailyRefreshFromAPI, parseLogs, siteArchive }
