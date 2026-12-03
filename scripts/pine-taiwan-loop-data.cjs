// node --experimental-strip-types scripts/pine-taiwan-loop-data.cjs <preview> <report> <API receipt>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { compareChartSeries, executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { dailyRefreshFromAPI, siteArchive } = require('./pine-taiwan-lower-timeframes.cjs')
const { feedFiles, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')

const manifest = 'pine-tv-taiwan-loop-data-20261126.json'
const minuteFixture = 'pine-tv-taiwan-lower-timeframes-20261124.json'
const calendarFile = 'pine-site-calendar-multiples-20261124.json'
const quoteFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const plotTitle = 'PLD Close'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFile(path.join(replayInputs, file))
const key = ([ticker, timeframe]) => ticker + '-' + timeframe
const logPattern = /^PLD[QV]~/

function number(text) {
  if (text === 'NaN') return null
  assert.match(text, /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  const value = Number(text)
  assert.ok(Number.isFinite(value), text)
  return value
}

function quote(cell) {
  const values = cell.split(',').map(number)
  assert.equal(values.length, quoteFields.length)
  assert.ok(values.slice(0, 6).every(Number.isFinite) && values[1] > values[0])
  return Object.fromEntries(quoteFields.map((field, i) => [field, values[i]]))
}

function parseMessages(messages, fixture) {
  const bars = new Map(), rows = new Map(), order = []
  for (const line of messages) {
    const values = line.split('~')
    if (values[0] === 'PLDQ') {
      assert.equal(values.length, 2, line)
      const candle = quote(values[1])
      assert.ok(!bars.has(candle.time), line)
      bars.set(candle.time, candle)
      order.push([candle.time, 'chart'])
    } else {
      assert.equal(values[0], 'PLDV', line)
      assert.equal(values.length, 4, line)
      const [, stamp, field, text] = values
      const time = number(stamp)
      assert.ok(Number.isSafeInteger(time) && text.startsWith('|') && text.endsWith('|'), line)
      const payload = text.slice(1, -1)
      const value = Object.hasOwn(fixture.sourcesOfQuotes, field)
        ? (payload === '' ? [] : payload.split(';').map(quote))
        : payload.split('/').map(number)
      const id = time + '/' + field
      assert.ok(!rows.has(id), line)
      rows.set(id, value)
      order.push([time, field])
    }
  }
  return { bars, rows, order }
}

async function readSamples(fixture) {
  return Promise.all(fixture.captures.map(async spec => {
    const program = fixture.sources[spec.source]
    const [packed, sourceBytes] = await Promise.all([read(spec.file), read(program.file)])
    const raw = gunzipSync(packed)
    assert.equal(sha(packed), spec.packed_sha256, spec.id)
    assert.equal(sha(raw), spec.csv_sha256, spec.id)
    assert.equal(sha(sourceBytes), program.sha256, spec.id)
    const source = sourceBytes.toString('utf8')
    assert.match(source, new RegExp('^//@version=' + spec.version + '\\n'))
    const messages = messagesFromCSV(raw.toString('utf8')), unique = [...new Set(messages)]
    assert.equal(messages.length, spec.logs, spec.id)
    assert.equal(unique.length, spec.unique, spec.id)
    const data = parseMessages(unique, fixture)
    const times = [...data.bars.keys()]
    assert.deepEqual([times.length, times[0], times.at(-1)], [spec.bars, spec.first, spec.last], spec.id)
    assert.deepEqual(data.order, times.flatMap(time => [ 'chart', ...spec.fields ].map(name => [time, name])), spec.id)
    return { spec, source, program, ...data }
  }))
}

function siteBar(bar) {
  if (!bar) return undefined
  return { ...bar, volume: Number.isNaN(bar.volume) ? null : bar.volume }
}

function compareQuotes(checks, label, time, expected, actual = []) {
  record(checks, label + '.count', time, expected.length, actual.length)
  for (const [i, candle] of expected.entries()) {
    for (const field of quoteFields) record(checks, label + '.' + field, time, candle[field], actual[i]?.[field])
  }
}

function compareSource(checks, label, parent, native, site, differences) {
  record(checks, label + '.count', parent, native.length, site.filter(Boolean).length)
  const byTime = new Map(site.filter(Boolean).map(bar => [bar.time, bar]))
  for (const expected of native) {
    const actual = byTime.get(expected.time)
    for (const field of quoteFields) record(checks, label + '.' + field, parent, expected[field], actual?.[field])
    const fields = quoteFields.filter(field => !sameNumericValue(actual?.[field], expected[field]))
    if (fields.length) differences.push({ parent, source: label, time: expected.time, fields, native: expected, site: actual ?? null })
    byTime.delete(expected.time)
  }
  for (const [time, actual] of byTime) {
    differences.push({ parent, source: label, time, fields: ['time'], native: null, site: actual })
  }
}

function quoteInputs(sample, fixture, site) {
  const { bars, rows, spec } = sample
  const host = fixture.symbol.split(':')[1]
  const lookup = new Map(Array.from(site.lookup, ([name, candles]) => [name, new Map(candles.map(bar => [bar.time, siteBar(bar)]))]))
  const archived = new Map()
  const inputChecks = {}, siteBars = [], differences = []
  const clauses = spec.fields.filter(field => Object.hasOwn(fixture.sourcesOfQuotes, field))
  for (const [time, parent] of bars) {
    const found = lookup.get(key([host, fixture.timeframe])).get(time)
    compareSource(inputChecks, 'chart', time, [parent], found ? [found] : [], differences)
    if (found) siteBars.push(found)
    for (const field of clauses) {
      const source = spec.quoteSources?.[field] ?? fixture.sourcesOfQuotes[field]
      const name = key(source)
      const expected = rows.get(time + '/' + field)
      const candles = lookup.get(name)
      const lower = source[1] === '60'
      const actual = lower
        ? [...candles.values()].filter(bar => bar.time >= time && bar.time < parent.closeTime)
        : expected.map(bar => candles.get(bar.time))
      compareSource(inputChecks, field, time, expected, actual, differences)
      const history = archived.get(name) ?? new Map()
      for (const bar of expected) {
        if (lower) assert.ok(bar.time >= time && bar.closeTime <= parent.closeTime, field)
        if (history.has(bar.time)) assert.deepEqual(history.get(bar.time), bar, field)
        history.set(bar.time, bar)
      }
      assert.ok(expected.every((bar, i) => !i || bar.time > expected[i - 1].time), field)
      archived.set(name, history)
    }
  }
  const data = [], captured = []
  for (const [name, history] of archived) {
    const [ticker, timeframe] = name.split('-')
    const symbol = symbolWithMode('TWSE:' + ticker, 'none')
    data.push(...site.feeds.filter(feed => feed.symbolInfo.ticker === ticker &&
      (feed.timeframe === timeframe || feed.timeframe === timeframe.replace(/^1(?=[DWM]$)/, ''))))
    const candles = [...history.values()].sort((a, b) => a.time - b.time)
    captured.push(...feedFiles(new Map([[symbol, candles]]), { timeframe }, fixture).map(feed => ({
      ...feed, symbolInfo: { ...site.info.get(ticker), prefix: 'TWSE', tickerid: feed.symbol },
    })))
  }
  const checks = Object.fromEntries(['chart', ...clauses].map(field => [field,
    totals(Object.entries(inputChecks).filter(([name]) => name.startsWith(field + '.')).map(([, value]) => value))]))
  return { inputChecks, checks, differences, siteBars, siteFeeds: data, nativeFeeds: captured }
}

function compareRun(sample, fixture, run, checks) {
  const { spec, bars, rows, order } = sample
  const output = pineMessages(run.logs, logPattern)
  let replay, parseError
  try {
    replay = parseMessages(output, fixture)
  } catch (error) {
    parseError = error.message
  }
  const values = {}, alignment = {}
  const matchedQuote = field => !checks || checks[field]?.differences === 0
  function verified(field) {
    if (!matchedQuote('chart')) return false
    if (!Object.hasOwn(checks ?? {}, 'peer-intrabar-input')) {
      return matchedQuote('daily-input') &&
        (['for-direct', 'for-call', 'while', 'descending', 'while-call'].includes(field) || matchedQuote('weekly-input'))
    }
    return matchedQuote('peer-intrabar-input') && (field !== 'across' || matchedQuote('host-intrabar-input'))
  }
  for (const [i, [time, field]] of order.entries()) {
    const actualOrder = replay?.order[i]
    record(alignment, 'order', time, true, actualOrder?.[0] === time && actualOrder[1] === field)
    if (field === 'chart') {
      const actual = replay?.bars.get(time)
      compareQuotes(alignment, 'chart', time, [bars.get(time)], actual ? [actual] : [])
      continue
    }
    const id = time + '/' + field, expected = rows.get(id), actual = replay?.rows.get(id)
    if (Object.hasOwn(fixture.sourcesOfQuotes, field)) {
      compareQuotes(alignment, field, time, expected, actual)
    } else {
      const value = values[field] ??= { compared: 0, differences: 0, missing: 0, firstValid: null, sameInput: verified(field) }
      value.compared++
      if (expected.includes(null)) value.missing++
      else value.firstValid ??= time
      if (expected.length === actual?.length && expected.every((item, i) => sameNumericValue(actual[i], item))) continue
      value.differences++
      value.examples ??= []
      if (value.examples.length < 6) value.examples.push({ time, expected, actual: actual ?? null })
    }
  }
  const plots = compareChartSeries(run.plots?.[plotTitle],
    [...bars.values()].map(bar => ({ bar, values: [bar.close] })), 0, sameNumericValue)
  return { status: run.status, prepared: run.prepared, rendered: run.rendered, reads: run.reads, ...(run.message && { message: run.message }),
    ...(parseError && { parseError }), logCount: output.length, values, alignment, plots,
    totals: totals(Object.values(values)), sameInput: totals(Object.values(values).filter(row => row.sameInput)) }
}

async function main() {
  const [dist, out, receipt] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass a Pine preview, report path and verified API receipt')
  const [manifestBytes, calendarBytes, minuteBytes] = await Promise.all([read(manifest), read(calendarFile), read(minuteFixture)])
  const fixture = JSON.parse(manifestBytes), calendar = JSON.parse(calendarBytes)
  const calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  const inputs = { fixture: sha(manifestBytes), calendar: sha(calendarBytes), minuteFixture: sha(minuteBytes) }
  const dailyRefresh = await dailyRefreshFromAPI(receipt, inputs)
  const site = await siteArchive(JSON.parse(minuteBytes), receipt, inputs, calendar,
    { fullDaily: true, higherTimeframes: ['1W'], dailyRefresh })
  const samples = await readSamples(fixture)
  const market = { symbol: fixture.symbol, timeframe: fixture.timeframe, session: fixture.session,
    symbolInfo: site.info.get(fixture.symbol.split(':')[1]) }
  const cases = []
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    for (const sample of samples) {
      const { spec, source, program, bars } = sample
      const data = quoteInputs(sample, fixture, site)
      const run = (chart, feeds) =>
        executeChart(page, source, chart, market, false, [plotTitle], feeds, [], 'static', {}, [],
          { calendars, fullDiagnostic: true, logs: true, reads: true, initialInputs: fixture.inputs })
      const native = compareRun(sample, fixture, await run([...bars.values()], data.nativeFeeds))
      const replay = compareRun(sample, fixture, await run(data.siteBars, data.siteFeeds), data.checks)
      const sources = totals(Object.values(data.checks))
      cases.push({ id: spec.id, version: spec.version, source_sha256: program.sha256, csv_sha256: spec.csv_sha256,
        bars: spec.bars, exportedLogs: spec.logs, nativeLogs: spec.unique, sources, sourceGroups: data.checks,
        sourceChecks: data.inputChecks, differentQuotes: data.differences, native, site: replay })
      console.log(JSON.stringify({ id: spec.id, sources, native: [native.status, native.totals, native.message],
        site: [replay.status, replay.sameInput, replay.message] }))
    }
    const summary = {
      bars: cases.reduce((sum, row) => sum + row.bars, 0),
      sources: totals(cases.map(row => row.sources)),
      native: totals(cases.map(row => row.native.totals)),
      site: totals(cases.map(row => row.site.totals)),
      sameInput: totals(cases.map(row => row.site.sameInput)),
      alignment: Object.fromEntries(['native', 'site'].map(lane => [lane,
        totals(cases.flatMap(row => Object.values(row[lane].alignment)))])),
      plots: Object.fromEntries(['native', 'site'].map(lane => [lane, totals(cases.map(row => row[lane].plots))])),
    }
    const passed = cases.every(row => ['native', 'site'].every(lane =>
      row[lane].status === 'model' && row[lane].logCount === row.nativeLogs && !row[lane].parseError)) &&
      [summary.sources, summary.native, summary.site, ...Object.values(summary.alignment), ...Object.values(summary.plots)]
        .every(total => total.differences === 0)
    const sources = Object.fromEntries(['2330-60', '3321-60'].map(name => [name, site.sources[name]]))
    await writeFile(out, JSON.stringify({ fixture: manifest, symbol: fixture.symbol, timeframe: fixture.timeframe,
      runtime_sha256, passed, inputs, summary, sources, cases }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
