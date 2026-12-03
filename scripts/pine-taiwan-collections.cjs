// node --experimental-strip-types scripts/pine-taiwan-collections.cjs <preview> <report> <API receipt> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { readFile, writeFile } = require('node:fs/promises')
const { executeChart, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { capture, logs, sourceFile } = require('./pine-taiwan-arrays.cjs')
const { record, sameBar, totals } = require('./pine-taiwan-earnings.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-collections-20261125.json'
const barFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const weeklyFields = ['weeklyTime', 'weeklyEnd', 'weeklyOpen', 'weeklyHigh', 'weeklyLow', 'weeklyClose', 'weeklyVolume']

function weeklyEvidence(samples, bars) {
  const observed = new Map(), checks = {}
  for (const sample of samples) {
    for (const { fields } of sample.rows.values()) {
      const bar = Object.fromEntries(barFields.map((field, i) => [field, fields[weeklyFields[i]]]))
      const earlier = observed.get(bar.time)
      if (earlier) assert.deepEqual(bar, earlier, sample.spec.id)
      observed.set(bar.time, bar)
    }
  }
  const site = new Map(bars.map(bar => [bar.time, bar]))
  for (const [time, wanted] of observed) {
    const input = site.get(time)
    for (const field of barFields) record(checks, field, time, wanted[field], input?.[field])
    assert.ok(sameBar(wanted, input), 'Different site weekly source ' + new Date(time).toISOString())
  }
  return { checkedBars: observed.size, first: Math.min(...observed.keys()), last: Math.max(...observed.keys()), checks }
}

async function replay(page, sample, bars, market, feeds, calendars, sourceHash) {
  const { spec, source, rows } = sample
  const title = 'CM_' + spec.fields[0]
  const activeBars = new Map(bars.map(bar => [bar.time, bar]))
  for (const [time, { bar }] of rows) assert.ok(sameBar(bar, activeBars.get(time)), spec.id + ' site candle ' + time)
  const result = await executeChart(page, source, bars, market, false, [title], feeds, [], 'static', {}, [], {
    calendars, reads: feeds.length > 0, logs: true, replayStartAt: Date.parse(spec.captured),
  })
  const report = { id: spec.id, version: spec.version, source_sha256: sourceHash, nativeBars: rows.size, runtimeBars: bars.length,
    status: result.status, prepared: result.prepared, message: result.message, reads: result.reads }
  if (result.status !== 'model') return report
  const actual = logs(pineMessages(result.logs, new RegExp('^' + spec.tag + '\\|')), spec)
  const plotted = new Map(result.plots[title]?.map(point => [point.time, point.value]))
  const checks = {}
  for (const [time, row] of rows) {
    const found = actual.get(time)
    record(checks, 'log.present', time, true, !!found)
    for (const field of barFields) record(checks, 'log.' + field, time, row.bar[field], found?.bar[field])
    for (const [field, expected] of Object.entries(row.fields)) record(checks, 'value.' + field, time, expected, found?.fields[field])
    record(checks, 'plot.' + title, time, row.fields[spec.fields[0]], plotted.get(time))
  }
  for (const time of actual.keys()) if (!rows.has(time)) record(checks, 'log.unexpected', time, false, true)
  return { ...report, checks, totals: totals(Object.values(checks)) }
}

async function main() {
  const [dist, out, receipt, previous] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass a preview build, report path and site API receipt')
  const { native: fixture, inputs, site, ticker, bars, market, calendars } =
    await loadStrategyInputs(fixtureName, receipt, { higherTimeframes: ['1W'] })
  const [samples, diagnostics] = await Promise.all([
    Promise.all(fixture.captures.map(spec => capture(fixture, spec))),
    Promise.all(fixture.diagnostics.map(async spec => ({ spec, source: await sourceFile(fixture, spec) }))),
  ])
  const { symbol, timeframe } = fixture.secondary
  const secondaryTicker = symbol.split(':').at(-1)
  const weeks = site.lookup.get(secondaryTicker + '-' + timeframe)
  const info = site.info.get(secondaryTicker)
  const cross = weeklyEvidence(samples.filter(sample => sample.spec.id.startsWith('weekly-')), weeks)
  const feeds = [timeframe, timeframe.slice(1)].map(frame => ({ symbol, timeframe: frame, bars: weeks, symbolInfo: info }))
  const nativeWarmup = [...samples.find(sample => sample.spec.id === 'warmup-v6').rows.values()].map(row => row.bar)
  const allDays = site.lookup.get(ticker + '-' + fixture.timeframe)
  const warmup = nativeWarmup.map(bar => allDays.find(local => local.time === bar.time))
  assert.ok(nativeWarmup.every((bar, i) => sameBar(bar, warmup[i])), 'Different historical warmup data')
  const extra = allDays.filter(bar => bar.time >= cross.first && bar.time < bars[0].time)
  const before = previous && previous !== '--baseline' ? JSON.parse(await readFile(previous, 'utf8')) : undefined
  if (before) assert.deepEqual(before.inputs, inputs, 'Baseline used the same native and API sources')

  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], rejections = []
    for (const sample of samples.filter(sample => sample.spec.id !== 'warmup-v6')) {
      const { id } = sample.spec, requested = id.startsWith('weekly-')
      const history = requested ? [...extra, ...bars] : id.startsWith('map-') ? [...warmup, ...bars] : bars
      const row = await replay(page, sample, history, market, requested ? feeds : [], calendars, fixture.sources[id].sha256)
      cases.push(row)
      console.log(JSON.stringify({ id, status: row.status, totals: row.totals, message: row.message, reads: row.reads,
        differences: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences).map(([field, check]) => [field, check.examples[0]]) }))
    }
    for (const { spec, source } of diagnostics) {
      const result = await executeChart(page, source, [...warmup, ...bars], market)
      const sameRejection = result.status === 'diagnostic' && !result.prepared && !result.rendered &&
        result.message === spec.diagnostic + ' at ' + spec.line + ':' + spec.column
      const row = { ...spec, status: result.status, prepared: result.prepared, rendered: result.rendered,
        message: result.message, sameRejection }
      rejections.push(row)
      console.log(JSON.stringify(row))
    }
    const summary = { ...totals(cases.flatMap(row => row.totals ? [row.totals] : [])), captures: cases.length,
      matched: cases.filter(row => row.totals?.compared && row.totals.differences === 0).length,
      rejections: rejections.filter(row => row.sameRejection).length, secondaryBars: cross.checkedBars,
      warmupBars: warmup.length }
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary }
    const passed = summary.matched === cases.length && summary.rejections === rejections.length
    await writeFile(out, JSON.stringify({ fixture: fixtureName, runtime_sha256, inputs, baseline, cases, rejections,
      secondary: { ...fixture.secondary, ...cross }, warmup: nativeWarmup, summary, passed }, null, 2) + '\n')
    console.log(JSON.stringify({ summary, passed }))
    if (!passed && previous !== '--baseline') process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
