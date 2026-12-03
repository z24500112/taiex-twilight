// Usage: node --experimental-strip-types scripts/pine-taiwan-request-budget.cjs <preview> <report> <site API log> [--baseline | prior report] [fixture]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')
const { candle } = require('./pine-taiwan-share-actions.cjs')

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))
const candleFields = ['time', 'open', 'high', 'low', 'close', 'volume']

async function sourceOf(native, spec) {
  const program = native.sources[spec.id]
  const bytes = await read(program.file)
  assert.equal(sha(bytes), program.sha256, program.file)
  return { source: bytes.toString('utf8'), source_sha256: program.sha256 }
}

function checkCandles(reference, actual, label, fields = candleFields) {
  assert.equal(reference.length, actual.length, label)
  for (const [i, { bar }] of reference.entries()) {
    assert.ok(!actual[i].forming, label + '/' + i)
    for (const key of fields) assert.equal(bar[key], actual[i][key], label + '/' + i + '/' + key)
  }
}

async function replayResources(native, inputs, site, bars) {
  const cross = native.nativeInputs.cross
  const packedCross = await read(cross.file)
  assert.equal(inputs.cross = sha(packedCross), cross.packed_sha256, cross.file)
  const within = bar => bar.time >= native.first && bar.time <= native.last
  const otherBars = site.lookup.get('3321-1D').filter(within)
  const otherRows = messagesFromCSV(gunzipSync(packedCross).toString()).filter(row => row.startsWith('TWSELF~'))
    .map(row => ({ bar: candle(row.split('~')[2]) })).filter(row => row.bar && within(row.bar))
  checkCandles(otherRows, otherBars, '3321/D', ['time', 'closeTime', 'close'])
  const unusedCrossFields = otherRows.flatMap(({ bar }, i) => candleFields.filter(key => !Object.is(bar[key], otherBars[i][key]))
    .map(key => ({ time: bar.time, field: key, tradingView: bar[key], site: Number.isFinite(otherBars[i][key]) ? otherBars[i][key] : null })))
  const feeds = [['TWSE_DLY:2330', '2330', bars], ['TWSE:2330', '2330', bars], ['TWSE:3321', '3321', otherBars]]
    .flatMap(([symbol, ticker, feedBars]) => ['1D', 'D'].map(timeframe => ({ symbol, timeframe, bars: feedBars,
      symbolInfo: { ...site.info.get(ticker), tickerid: symbol, prefix: symbol.split(':')[0] } })))
  const splits = native.nativeInputs.splits
  if (!splits) return { feeds, events: [], otherBars, unusedCrossFields }
  const notices = await readFile(path.resolve(replayInputs, '..', splits.file))
  assert.equal(inputs.splits = sha(notices), splits.sha256, splits.file)
  const ticker = 'TWSE:0050'
  const splitRows = JSON.parse(notices).filter(row => row.symbol === ticker && row.date <= native.window[1])
  assert.ok(splitRows.length)
  const events = ['numerator', 'denominator'].map(field => ({ kind: 'splits', ticker, field,
    dataset: { unit: 'ratio', items: splitRows.map(row => {
      const time = Date.parse(row.date + 'T09:00:00+08:00')
      return { time, value: row[field], openTime: time, closeTime: Date.parse(row.date + 'T13:30:00+08:00'), availableAt: time }
    }) } }))
  return { feeds, events, otherBars, unusedCrossFields }
}

async function replayChart(page, spec, native, bars, market, resources, calendars) {
  const { source, source_sha256 } = await sourceOf(native, spec)
  const bytes = gunzipSync(await read(spec.file))
  assert.equal(sha(bytes), spec.csv_sha256, spec.file)
  const exported = parseChartExport(bytes, spec.plots, { allowExtra: true })
  assert.deepEqual([exported.length, exported[0].bar.time, exported.at(-1).bar.time], [spec.exportRows, spec.exportFirst, spec.exportLast])
  const rows = exported.filter(row => row.bar.time >= native.first && row.bar.time <= native.last)
  checkCandles(rows, bars, spec.id)
  const clock = spec.plots.indexOf(spec.clock ?? 'TWBR Clock')
  for (const [i, row] of rows.entries()) assert.equal(row.values[clock], bars[i].closeTime, spec.id + '/' + i + '/closeTime')
  const { feeds, events } = resources
  const run = await executeChart(page, source, bars, market, false, spec.plots, feeds, events, 'static', {}, [], { calendars })
  const result = { id: spec.id, version: spec.version, mode: spec.mode, source_sha256, csv_sha256: spec.csv_sha256,
    status: run.status, prepared: run.prepared, message: run.message, bars: rows.length }
  if (run.status !== 'model') return result
  const checks = Object.fromEntries(spec.plots.map((name, index) => [name, compareChartSeries(run.plots[name], rows, index, sameNumericValue)]))
  const compared = Object.values(checks).reduce((sum, check) => sum + check.compared, 0)
  const differences = Object.values(checks).reduce((sum, check) => sum + check.differences, 0)
  return { ...result, compared, differences, checks }
}

async function replayDiagnostic(page, spec, native, bars, market, resources, calendars) {
  const { source, source_sha256 } = await sourceOf(native, spec)
  const run = await executeChart(page, source, bars, market, false, [], resources.feeds, resources.events, 'static', {}, [], { calendars })
  const phase = run.prepared ? 'runtime' : 'compile'
  const quota = phase === 'compile' ? /Script requests too many securities: 41\. The limit is 40/ : /too many unique.*(?:limit:|limit is)\s*40\b/i
  return { id: spec.id, version: spec.version, mode: spec.mode, source_sha256,
    expected: { phase: spec.phase, code: spec.code, at: spec.at, message: spec.message },
    site: { status: run.status, phase, message: run.message }, matched: run.status === 'diagnostic' && phase === spec.phase && quota.test(run.message) }
}

async function main() {
  const [dist, out, receipt, prior, fixture = 'pine-tv-taiwan-request-budget-20261125.json'] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass the preview, report path and site API log')
  const { native, inputs, site, bars, market, calendars } = await loadStrategyInputs(fixture, receipt)
  assert.deepEqual([bars.length, bars[0].time, bars.at(-1).time], [16, native.first, native.last])
  const resources = await replayResources(native, inputs, site, bars)
  const before = prior && prior !== '--baseline' ? JSON.parse(await readFile(prior, 'utf8')) : null
  if (before) assert.deepEqual(before.inputs, inputs)
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const spec of native.captures) {
      const result = await replayChart(page, spec, native, bars, market, resources, calendars)
      cases.push(result)
      console.log(JSON.stringify({ id: result.id, status: result.status, differences: result.differences, message: result.message }))
    }
    const diagnostics = []
    for (const spec of native.diagnostics) {
      const result = await replayDiagnostic(page, spec, native, bars, market, resources, calendars)
      diagnostics.push(result)
      console.log(JSON.stringify({ id: result.id, ...result.site, matched: result.matched }))
    }
    const summary = { compared: cases.reduce((sum, row) => sum + (row.compared ?? 0), 0),
      differences: cases.reduce((sum, row) => sum + (row.differences ?? 0), 0),
      rendered: cases.filter(row => row.status === 'model' && row.differences === 0).length,
      matchedDiagnostics: diagnostics.filter(row => row.matched).length, chartBars: bars.length, crossBars: resources.otherBars.length }
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary,
      cases: before.cases.map(({ id, status, differences }) => ({ id, status, differences })),
      diagnostics: before.diagnostics.map(({ id, matched, site }) => ({ id, matched, site })) }
    await writeFile(out, JSON.stringify({ runtime_sha256, fixture, inputs, symbol: native.symbol, timeframe: native.timeframe,
      first: native.first, last: native.last, summary, cases, diagnostics, unusedCrossFields: resources.unusedCrossFields, baseline }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
    if (prior !== '--baseline' && (summary.rendered !== cases.length || summary.matchedDiagnostics !== diagnostics.length)) process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
