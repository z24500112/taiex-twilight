// node --experimental-strip-types scripts/pine-taiwan-arrays.cjs <preview> <report> <API receipt> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { record, sameBar, totals } = require('./pine-taiwan-earnings.cjs')
const { reportFeed } = require('./pine-taiwan-hour-data.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-arrays-20261125.json'
const hourFixtureName = 'pine-tv-taiwan-hour-data-20261125.json'
const barFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFile(join(replayInputs, file))
const plotTitle = field => 'AC_' + field

function number(text) {
  if (text === 'NaN' || text === '∅') return null
  const result = Number(text?.replaceAll(',', '').replace('−', '-'))
  assert.ok(text && Number.isFinite(result), 'Unexpected Pine number ' + text)
  return result
}

function logs(messages, spec) {
  const rows = new Map()
  for (const message of messages) {
    const [tag, ...values] = message.split('|')
    assert.equal(tag, spec.tag, spec.id)
    assert.equal(values.length, barFields.length + spec.fields.length, spec.id)
    const bar = Object.fromEntries(barFields.map((field, i) => [field, number(values[i])]))
    assert.ok(!rows.has(bar.time), spec.id + ' duplicate bar')
    const fields = Object.fromEntries(spec.fields.map((field, i) => {
      const cell = values[i + barFields.length]
      return [field, field.startsWith('text_') ? cell : number(cell)]
    }))
    rows.set(bar.time, { bar, fields })
  }
  return rows
}

function logMessage(line) {
  const match = /^\[([^\]]+)\]: (.*)$/.exec(line)
  assert.ok(match, line)
  assert.equal(Date.parse(match[1]), Number(match[2].split('|')[1]), line)
  return match[2]
}

function dataWindow(raw, spec, daily) {
  assert.equal(raw.length, daily.size, spec.id)
  const inputs = [...daily.values()]
  return new Map(raw.map(([date, market, values], i) => {
    const { bar } = inputs[i]
    const stamp = new Date(bar.time + 8 * 3_600_000).toISOString().slice(0, 10)
    const display = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short' })
      .format(new Date(stamp + 'T00:00:00Z'))
    assert.ok(date.endsWith(display + " '" + stamp.slice(2, 4)), date)
    const quotes = /2330 · 1D · TWSE Open (\S+) High (\S+) Low (\S+) Close (\S+).* Vol ([\d,.]+) M /.exec(market)
    assert.ok(quotes, market)
    assert.deepEqual(quotes.slice(1, 5).map(number), [bar.open, bar.high, bar.low, bar.close], market)
    assert.ok(Math.abs(number(quotes[5]) * 1e6 - bar.volume) <= 5000, market)
    const prefix = '- row "' + spec.title + ' '
    assert.ok(values.startsWith(prefix) && values.endsWith('":'), values)
    const cells = values.slice(prefix.length, -2).split(' ')
    assert.deepEqual(cells.filter((_, j) => j % 2 === 0), spec.fields.map(plotTitle), spec.id)
    const fields = Object.fromEntries(spec.fields.map((field, j) => [field, number(cells[2 * j + 1])]))
    return [bar.time, { bar, fields }]
  }))
}

async function sourceFile(fixture, spec) {
  const program = fixture.sources[spec.id]
  const source = await read(program.file)
  assert.equal(sha(source), program.sha256, program.file)
  assert.equal(source.toString().split('\n')[0], '//@version=' + spec.version, program.file)
  return source.toString()
}

async function capture(fixture, spec, daily) {
  const [source, packed] = await Promise.all([sourceFile(fixture, spec), read(spec.file)])
  assert.equal(sha(packed), spec.sha256, spec.file)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw), spec.csv_sha256, spec.file)
  const rows = spec.format === 'data-window' ? dataWindow(JSON.parse(raw), spec, daily) :
    logs(raw.toString().trimEnd().split('\n').map(logMessage), spec)
  assert.deepEqual([rows.size, rows.keys().next().value, [...rows.keys()].at(-1)], [spec.rows, spec.first, spec.last], spec.id)
  return { spec, rows, source, source_sha256: fixture.sources[spec.id].sha256 }
}

async function minuteInputs(fixture, receiptPath, inputs, cutoff) {
  const manifest = await read(hourFixtureName)
  const proof = JSON.parse(manifest)
  const [snapshot, receipt, { createPineFeed }] = await Promise.all([
    read(proof.site.file), readFile(receiptPath, 'utf8'), import('../web/src/pine-feed.ts'),
  ])
  assert.equal(sha(snapshot), proof.site.sha256)
  const raw = gunzipSync(snapshot)
  assert.equal(sha(raw), proof.site.json_sha256)
  inputs.hour_native = sha(manifest)
  inputs.hour_site = sha(snapshot)
  inputs.hour_api = sha(receipt.split(/\r?\n/).filter(line => line.includes('PINE_HOUR_API ')).sort().join('\n'))
  assert.equal(cutoff, proof.cutoff)
  const feed = reportFeed(JSON.parse(raw), proof, receipt, createPineFeed)
  try {
    const symbols = fixture.captures.find(spec => spec.requested).requested.symbols
    const minute = await Promise.all(symbols.map(async symbol => {
      const symbolInfo = await feed.lookupSymbolInfo(symbol)
      const market = { symbol, session: fixture.session, timeframe: '1', symbolInfo }
      const bars = await feed.loadRange(market, {})
      assert.ok(bars.every(bar => !bar.forming), symbol)
      return { ...market, bars }
    }))
    const { symbol, session, symbolInfo } = minute[0]
    assert.deepEqual([symbol, symbolInfo.timezone, symbolInfo.currency],
      [fixture.symbol, fixture.timezone, fixture.currency])
    const market = { symbol, session, symbolInfo, timeframe: '60' }
    const bars = await feed.loadRange(market, {})
    assert.ok(bars.every(bar => !bar.forming))
    return { market, bars, feeds: minute }
  } finally {
    feed.destroy()
  }
}

function childEvidence(parent, row, feeds, checks) {
  const columns = [
    { feed: feeds[0], cells: { text_times: 'time', text_prices: 'close', text_spreads: 'range' } },
    { feed: feeds[1], cells: { text_crossTimes: 'time', text_crossPrices: 'close' } },
  ]
  const rejected = new Set()
  for (const { feed, cells } of columns) {
    const bars = feed.bars.filter(bar => bar.time >= parent.time && bar.closeTime <= parent.closeTime)
    const indexed = new Map(bars.map(bar => [bar.time, bar]))
    const times = row.fields[Object.keys(cells)[0]].split('~').map(number)
    for (const [name, field] of Object.entries(cells)) {
      const expected = row.fields[name].split('~').map(number)
      assert.equal(expected.length, times.length, name)
      const stamps = field === 'time' ? times : [...new Set([...times, ...indexed.keys()])].sort((a, b) => a - b)
      const captured = new Map(times.map((time, i) => [time, expected[i]]))
      for (const [i, time] of stamps.entries()) {
        const child = field === 'time' ? bars[i] : indexed.get(time)
        const actual = child && (field === 'range' ? child.high - child.low : child[field])
        const native = captured.get(time)
        record(checks, feed.symbol + '.' + field, time, native, actual)
        if (native !== actual) rejected.add(name)
      }
      if (field === 'time' && bars.length !== times.length) rejected.add(name)
    }
  }
  return {
    minutes: !rejected.has('text_times'),
    prices: !rejected.has('text_prices'),
    spreads: !rejected.has('text_spreads'),
    crossMinutes: !rejected.has('text_crossTimes'),
    crossPrices: !rejected.has('text_crossPrices'),
  }
}

function exclusion(field, match) {
  if (field === 'crossSize' || field === 'text_crossTimes') return match.crossMinutes ? undefined : 'cross-minute-membership'
  if (field.startsWith('cross') || field === 'text_crossPrices')
    return match.crossMinutes && match.crossPrices ? undefined : 'cross-minute-prices'
  if (!match.minutes) return 'minute-membership'
  if (field === 'size' || field === 'text_times') return
  if (field === 'text_spreads') return match.spreads ? undefined : 'minute-high-low-range'
  if (!match.prices) return 'minute-prices'
  if (field === 'cov' && !match.spreads) return 'minute-high-low-range'
}

async function replay(page, { spec, source, rows, source_sha256 }, data, calendars) {
  const { bars, market, feeds = [] } = data
  assert.equal(market.timeframe, spec.timeframe ?? '1D', spec.id)
  const indexed = new Map(bars.map(bar => [bar.time, bar]))
  const childInputs = {}, excluded = {}, checks = {}, eligible = new Map()
  for (const [time, row] of rows) {
    const local = indexed.get(time)
    if (!sameBar(row.bar, local) || row.bar.closeTime !== local.closeTime) {
      excluded[time] = { reason: 'parent-ohlcv-or-clock', native: row.bar, site: local }
      if (!spec.requested) assert.fail(spec.id + ' daily input ' + time)
    } else {
      const match = spec.requested && childEvidence(local, row, feeds, childInputs)
      eligible.set(time, row)
      if (match) {
        const fields = Object.fromEntries(spec.fields.flatMap(field => {
          const reason = exclusion(field, match)
          return reason ? [[field, reason]] : []
        }))
        if (Object.keys(fields).length) excluded[time] = { fields }
      }
    }
  }
  const legacy = spec.format === 'data-window'
  const plotted = legacy ? spec.fields : spec.fields.slice(0, 1)
  const result = await executeChart(page, source, bars, market, false, plotted.map(plotTitle), feeds, [], 'static', {}, [],
    { logs: !legacy, reads: !!spec.requested, calendars, replayStartAt: Date.parse(spec.captured) })
  const report = { id: spec.id, version: spec.version, timeframe: market.timeframe, status: result.status,
    message: result.message, source_sha256, comparedBars: eligible.size, nativeBars: rows.size, childInputs, excluded, reads: result.reads }
  if (result.status !== 'model') return report
  const actual = legacy ? new Map() : logs(pineMessages(result.logs, new RegExp('^' + spec.tag + '\\|')), spec)
  if (spec.id === 'mutation-v6') {
    report.sortIndices = Array.from(actual.values(), ({bar,fields}) =>
      [...barFields.map(field=>bar[field]),fields.text_ord])
  }
  const plots = new Map(plotted.map(field =>
    [field, new Map(result.plots[plotTitle(field)]?.map(point => [point.time, point.value]))]))
  if (!legacy) for (const time of actual.keys()) {
    if (!rows.has(time)) record(checks, 'log.unexpected-bar', time, false, true)
  }
  for (const [time, row] of eligible) {
    const found = actual.get(time)
    if (!legacy) {
      record(checks, 'log.present', time, true, !!found)
      for (const field of barFields) record(checks, 'log.' + field, time, row.bar[field], found?.bar[field])
    }
    for (const [field, value] of Object.entries(row.fields)) {
      if (excluded[time]?.fields?.[field]) continue
      if (!legacy) record(checks, field, time, value, found?.fields[field])
      if (plots.has(field)) record(checks, 'plot.' + field, time, value, plots.get(field).get(time))
    }
  }
  return { ...report, checks, totals: totals(Object.values(checks)) }
}

async function main() {
  const [dist, out, receipt, previous] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass a preview build, report path and site API receipt')
  const { native: fixture, inputs, bars, market, calendars } = await loadStrategyInputs(fixtureName, receipt)
  const daily = logs(fixture.daily.map(logMessage), { id: 'daily', tag: 'TWAR', fields: [] })
  assert.deepEqual([...daily.keys()], bars.map(bar => bar.time))
  const [samples, hour, diagnostics] = await Promise.all([
    Promise.all(fixture.captures.map(spec => capture(fixture, spec, daily))),
    minuteInputs(fixture, receipt, inputs, fixture.captures[0].captured.slice(0, 10)),
    Promise.all(fixture.diagnostics.map(async spec => ({ spec, source: await sourceFile(fixture, spec) }))),
  ])
  const before = previous && previous !== '--baseline' ? JSON.parse(await readFile(previous, 'utf8')) : undefined
  if (before) assert.deepEqual(before.inputs, inputs, 'Baseline used identical native and site inputs')
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], rejections = []
    for (const sample of samples) {
      const row = await replay(page, sample, sample.spec.requested ? hour : { bars, market }, calendars)
      cases.push(row)
      console.log(JSON.stringify({ id: row.id, status: row.status, totals: row.totals, message: row.message,
        excluded: row.excluded, differences: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences)
          .map(([name, check]) => [name, check.examples[0]]) }))
    }
    for (const { spec, source } of diagnostics) {
      const run = await executeChart(page, source, bars, market)
      const message = run.message ?? ''
      const sameReason = spec.id === 'biased-v4' ? /array\.variance/.test(message) && /biased|too many arguments/i.test(message) :
        /array\.new_float/.test(message) && /not find|unknown|unavailable|not available|不支援|找不到/i.test(message)
      const sameRejection = run.status === 'diagnostic' && !run.prepared && !run.rendered && sameReason
      const result = { ...spec, status: run.status, prepared: run.prepared, rendered: run.rendered, message: run.message, sameRejection }
      rejections.push(result)
      console.log(JSON.stringify(result))
    }
    const summary = { ...totals(cases.flatMap(row => row.totals ? [row.totals] : [])), nativeCaptures: cases.length,
      passes: cases.filter(row => row.totals?.compared && row.totals.differences === 0).length,
      rejections: rejections.filter(row => row.sameRejection).length }
    const passed = summary.passes === cases.length && summary.rejections === rejections.length
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary }
    await writeFile(out, JSON.stringify({ fixture: fixtureName, runtime_sha256, inputs, baseline, cases, rejections,
      pending: fixture.pending, summary, passed }, null, 2) + '\n')
    console.log(JSON.stringify({ summary, passed }))
    if (!passed && previous !== '--baseline') process.exitCode = 1
  })
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
module.exports = { capture, logs, logMessage, sourceFile }
