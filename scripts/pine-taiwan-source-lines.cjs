// node --experimental-strip-types scripts/pine-taiwan-source-lines.cjs <preview> <report> <API receipt> [before-report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { capture, sourceFile } = require('./pine-taiwan-arrays.cjs')
const { record, sameBar, totals } = require('./pine-taiwan-earnings.cjs')
const { compilerEntries } = require('./pine-taiwan-format-types.cjs')
const { feedFiles, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const filename = 'pine-tv-taiwan-source-lines-20261126.json'
const barFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const weeklyFields = ['weeklyTime', 'weeklyEnd', 'weeklyOpen', 'weeklyHigh', 'weeklyLow', 'weeklyClose', 'weeklyVolume']
const read = filename => readFile(path.join(replayInputs, filename))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function numbers(text, separator, count) {
  const cells = text.split(separator)
  assert.equal(cells.length, count, text)
  return cells.map(cell => {
    if (cell === 'NaN') return null
    const value = Number(cell)
    assert.ok(cell !== '' && Number.isFinite(value), text)
    return value
  })
}

function logRows(messages, { tag, fields }) {
  const rows = new Map()
  assert.equal(messages.length % 2, 0)
  for (let i = 0; i < messages.length; i += 2) {
    assert.match(messages[i], /^SLQ~\d+,/)
    const cells = numbers(messages[i].slice(4), ',', barFields.length)
    const candle = Object.fromEntries(barFields.map((field, index) => [field, cells[index]]))
    const prefix = tag + '~' + candle.time + '~|', message = messages[i + 1]
    assert.ok(!rows.has(candle.time) && message.startsWith(prefix) && message.endsWith('|'), message)
    const values = numbers(message.slice(prefix.length, -1), '/', fields.length)
    rows.set(candle.time, { candle, values })
  }
  return rows
}

async function sample(fixture, spec) {
  const [source, packed] = await Promise.all([sourceFile(fixture, spec), read(spec.file)])
  const raw = gunzipSync(packed)
  assert.equal(sha(packed), spec.packed_sha256, spec.id)
  assert.equal(sha(raw), spec.csv_sha256, spec.id)
  const messages = messagesFromCSV(raw.toString('utf8'))
  const rows = logRows(messages, spec), times = [...rows.keys()]
  assert.deepEqual([times.length, times[0], times.at(-1), messages.length], [spec.bars, spec.first, spec.last, spec.logs])
  return { spec, source, rows }
}

async function matchingSources(fixture, inputs, site, bars, samples) {
  const bytes = await read(fixture.weekly.fixture), reference = JSON.parse(bytes)
  inputs.reference = sha(bytes)
  const baseline = await capture(reference, reference.captures.find(spec => spec.id === fixture.weekly.capture))
  const ticker = fixture.weekly.symbol.split(':')[1]
  const weekly = site.lookup.get(ticker + '-' + fixture.weekly.timeframe)
  const weeks = new Map(weekly.map(bar => [bar.time, bar]))
  const dates = new Set(samples.flatMap(({ rows }) => [...rows.keys()]))
  const published = new Map()
  for (const bar of bars) {
    const prior = baseline.rows.get(bar.time)
    assert.ok(prior && sameBar(prior.bar, bar), 'Different host/warmup input ' + bar.time)
    if (!dates.has(bar.time)) continue
    const secondary = Object.fromEntries(barFields.map((field, i) => [field, prior.fields[weeklyFields[i]]]))
    const actual = weeks.get(secondary.time)
    assert.ok(sameBar(secondary, actual), 'Different secondary input ' + secondary.time)
    published.set(secondary.time, secondary)
  }
  const symbol = symbolWithMode(fixture.weekly.symbol, fixture.weekly.adjustment)
  const feeds = feedFiles(new Map([[symbol, weekly]]), fixture.weekly, fixture).map(feed => ({
    ...feed, symbolInfo: { ...site.info.get(ticker), tickerid: feed.symbol, prefix: 'TWSE' },
  }))
  return { feeds, secondary: [...published.values()] }
}

async function matchingHours(fixture, inputs, site, sample) {
  const { symbol, timeframe, fixture: filename, capture } = fixture.hour
  const manifest = await read(filename), reference = JSON.parse(manifest)
  const spec = reference.captures.find(row => row.id === capture)
  const raw = gunzipSync(await read(spec.file))
  assert.equal(sha(raw), spec.csv_sha256)
  inputs.hourReference = sha(manifest)
  inputs.hourQuotes = sha(raw)
  const ticker = symbol.split(':')[1]
  const hourly = site.lookup.get(ticker + '-' + timeframe)
  const observed = new Map()
  for (const message of messagesFromCSV(raw.toString('utf8')).filter(line => line.includes('~host-intrabar-input~'))) {
    const [, stamp, , content] = message.split('~'), time = Number(stamp)
    const candles = content.slice(1, -1).split(';').map(row => Object.fromEntries(
      numbers(row, ',', barFields.length).map((cell, i) => [barFields[i], cell])))
    if (observed.has(time)) assert.deepEqual(observed.get(time), candles)
    observed.set(time, candles)
  }
  const matching = []
  for (const [time, { candle, values }] of sample.rows) {
    const native = observed.get(time)
    const input = hourly.filter(bar => bar.time >= time && bar.time < candle.closeTime)
    assert.deepEqual(input.map(bar => bar.time), values.slice(2))
    assert.ok(native.length === input.length && native.every((bar, i) => sameBar(bar, input[i])),
      'Different hourly OHLCV in ' + time)
    matching.push(...native)
  }
  const feeds = site.feeds.filter(feed => feed.symbolInfo.ticker === ticker && feed.timeframe === timeframe)
  return { feeds, bars: matching }
}

async function replay(page, { spec, source, rows }, bars, market, calendars, feeds) {
  const i = bars.findIndex(bar => bar.time === spec.first)
  assert.ok(i >= spec.warmup)
  const chart = bars.slice(i - spec.warmup).filter(bar => bar.time <= spec.last)
  assert.deepEqual(chart.slice(spec.warmup).map(bar => bar.time), [...rows.keys()])
  for (const bar of chart.slice(spec.warmup)) assert.ok(sameBar(rows.get(bar.time).candle, bar), spec.id + ' host input ' + bar.time)
  const actual = await executeChart(page, source, chart, market, false, [spec.plot], feeds, [], 'static', {}, [],
    { calendars, logs: true, reads: !!feeds.length, fullDiagnostic: true })
  const messages = pineMessages(actual.logs, /^SL[QVAM]~/)
  const actualRows = logRows(messages, spec)
  const series = new Map((actual.plots[spec.plot] ?? []).map(point => [point.time, point.value]))
  const quotes = {}, values = {}, plots = {}, order = {}
  const actualTimes = [...actualRows.keys()]
  for (const [index, [time, native]] of [...rows].entries()) {
    const local = actualRows.get(time)
    record(order, 'time', time, time, actualTimes[index])
    for (const field of barFields) record(quotes, field, time, native.candle[field], local?.candle[field])
    for (const [i, field] of spec.fields.entries()) record(values, field, time, native.values[i], local?.values[i])
    const plotted = native.values[spec.plot === 'Aggressor' ? 2 : 0]
    record(plots, spec.plot, time, plotted, series.get(time))
  }
  return { id: spec.id, version: spec.version, status: actual.status, prepared: actual.prepared, rendered: actual.rendered,
    ...(actual.message && { message: actual.message }), ...(actual.reads && { reads: actual.reads }),
    bars: spec.bars, warmup: spec.warmup, logs: messages.length, checks: { quotes, values, plots, order },
    totals: Object.fromEntries(Object.entries({ quotes, values, plots, order }).map(([name, checks]) => [name, totals(Object.values(checks))])) }
}

async function main() {
  const [dist, output, receipt, beforeFile] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass Pine preview path, destination and verified API receipt')
  const { native: fixture, inputs, site, bars, market, calendars } =
    await loadStrategyInputs(filename, receipt, { higherTimeframes: ['1W'] })
  const samples = await Promise.all(fixture.captures.map(spec => sample(fixture, spec)))
  const { feeds, secondary } = await matchingSources(fixture, inputs, site, bars, samples)
  const hour = await matchingHours(fixture, inputs, site, samples.find(row => row.spec.tag === 'SLM'))
  const baselineBytes = beforeFile && await readFile(beforeFile)
  let baseline
  if (baselineBytes) {
    const before = JSON.parse(baselineBytes)
    assert.deepEqual(before.inputs, inputs)
    baseline = { sha256: sha(baselineBytes), runtime_sha256: before.runtime_sha256, summary: before.summary }
  }

  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], diagnostics = []
    for (const entry of samples) {
      const sourceFeeds = entry.spec.tag === 'SLA' ? feeds : entry.spec.tag === 'SLM' ? hour.feeds : []
      const result = await replay(page, entry, bars, market, calendars, sourceFeeds)
      cases.push({ ...result, source_sha256: fixture.sources[entry.spec.id].sha256, csv_sha256: entry.spec.csv_sha256 })
      console.log(JSON.stringify({ id: result.id, status: result.status, values: result.totals.values, message: result.message }))
    }
    for (const spec of fixture.diagnostics) {
      const source = await sourceFile(fixture, spec)
      const run = await executeChart(page, source, bars.slice(0, 2), market, false, [], [], [], 'static', {}, [], { fullDiagnostic: true })
      const rejected = run.status === 'diagnostic' && !run.prepared && !run.rendered
      const actual = rejected ? compilerEntries(run.message) : []
      const matched = rejected && JSON.stringify(actual) === JSON.stringify(spec.entries)
      diagnostics.push({ id: spec.id, status: run.status, rejected, matched, native: spec, actual,
        source_sha256: fixture.sources[spec.id].sha256 })
      console.log(JSON.stringify({ id: spec.id, rejected, matched, actual }))
    }
    const summary = {
      bars: cases.reduce((n,row) => n + row.bars, 0),
      secondaryBars: secondary.length,
      hourlyBars: hour.bars.length,
      diagnostics: diagnostics.length,
      matches: diagnostics.filter(row => row.matched).length,
      ...Object.fromEntries(['quotes', 'values', 'plots', 'order'].map(name => [name, totals(cases.map(row => row.totals[name]))])),
    }
    const verifiedSubset = cases.every((row, i) => row.status === 'model' && row.prepared && row.rendered &&
      row.logs === fixture.captures[i].logs && Object.values(row.totals).every(check => check.differences === 0)) &&
      diagnostics.filter(row => row.native.version === 5).every(row => row.matched)
    await writeFile(output, JSON.stringify({ runtime_sha256, fixture: filename, symbol: fixture.symbol, timeframe: fixture.timeframe,
      inputs, baseline, summary, secondary, hourly: hour.bars, cases, diagnostics, verifiedSubset }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
    if (baseline && !verifiedSubset) process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
