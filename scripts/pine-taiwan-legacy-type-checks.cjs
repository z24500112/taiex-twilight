// node --experimental-strip-types scripts/pine-taiwan-legacy-type-checks.cjs <preview> <report> <API receipt> [before-report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { gunzipSync } = require('node:zlib')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { compilerEntries } = require('./pine-taiwan-format-types.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(join(replayInputs, name))

async function loadSource(fixture, id) {
  const spec = fixture.sources[id]
  const bytes = await read(spec.file)
  assert.equal(sha(bytes), spec.sha256, id)
  return bytes.toString('utf8')
}

async function replayPlots(page, fixture, spec, bars, market, calendars) {
  const [source, packed] = await Promise.all([loadSource(fixture, spec.id), read(spec.file)])
  assert.equal(sha(packed), spec.packed_sha256, spec.id)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw), spec.csv_sha256, spec.id)
  const capture = parseChartExport(raw, spec.names, { allowExtra: true, includeVolume: false })
  assert.deepEqual([capture.length, capture[0].bar.time, capture.at(-1).bar.time], [spec.rows, spec.first, spec.last])
  const [start, stop] = fixture.window.map(day => Date.parse(day + 'T09:00:00+08:00'))
  const rows = capture.filter(({ bar }) => bar.time >= start && bar.time <= stop)
  assert.deepEqual(rows.map(row => row.bar.time), bars.map(bar => bar.time), spec.id)
  const quotes = {}, plots = {}
  // Every call's event stream begins inside this interval. The source masks
  // earlier and later outputs, so bars before start cannot supply an event.
  for (const [i, row] of rows.entries()) {
    for (const key of fixture.candle_fields) record(quotes, key, row.bar.time, row.bar[key], bars[i][key])
  }
  assert.ok(totals(Object.values(quotes)).differences === 0, spec.id + ' input candles differ')
  const run = await executeChart(page, source, bars, market, false, spec.names, [], [], 'static', {}, [],
    { calendars, fullDiagnostic: true, inputs: Boolean(spec.parameters) })
  const values = Object.fromEntries((run.inputs ?? []).map(input => [input.title, input.defval]))
  const parameters = spec.parameters && { expected: spec.parameters, actual: values,
    matched: isDeepStrictEqual(values, spec.parameters) }
  for (const [i, name] of spec.names.entries()) {
    const values = new Map((run.plots?.[name] ?? []).map(point => [point.time, point.value]))
    for (const row of rows) record(plots, name, row.bar.time, row.values[i], values.get(row.bar.time))
  }
  return { id: spec.id, version: spec.version, source_sha256: fixture.sources[spec.id].sha256,
    csv_sha256: spec.csv_sha256, bars: rows.length, status: run.status, prepared: run.prepared, rendered: run.rendered,
    ...(run.message && { message: run.message }), ...(parameters && { parameters }), quotes, plots,
    totals: totals(Object.values(plots)) }
}

async function replayDiagnostic(page, fixture, expected, bars, market, calendars) {
  const source = await loadSource(fixture, expected.id)
  const run = await executeChart(page, source, bars.slice(0, 2), market, false, [], [], [], 'static', {}, [],
    { calendars, fullDiagnostic: true })
  const phase = run.status === 'diagnostic' ? run.prepared ? 'runtime' : 'compile' : null
  const actual = compilerEntries(run.message)
  const first = actual[0]
  const matched = phase === expected.phase && !run.rendered && first?.message === expected.message &&
    (phase === 'runtime' || (first.line === expected.line && first.column === expected.column))
  return { id: expected.id, version: fixture.sources[expected.id].version, source_sha256: fixture.sources[expected.id].sha256,
    status: run.status, phase, expected, actual, matched }
}

async function recordUnavailable(fixture, spec) {
  await loadSource(fixture, spec.id)
  if (spec.file) {
    const packed = await read(spec.file)
    assert.equal(sha(packed), spec.packed_sha256, spec.id)
    const raw = gunzipSync(packed)
    assert.equal(sha(raw), spec.csv_sha256, spec.id)
    const rows = parseChartExport(raw, spec.names, { includeVolume: false })
    assert.equal(rows.length, spec.rows, spec.id)
    assert.ok(rows.every(row=>row.values.every(value=>value===null)), spec.id)
  }
  return { ...spec, source_sha256: fixture.sources[spec.id].sha256, status: 'pending' }
}

async function replayLegacyCharts(manifest) {
  const [dist, output, receipt, beforePath] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass a preview, report path and site API receipt')
  const { native: fixture, inputs, bars, market, calendars } = await loadStrategyInputs(manifest, receipt)
  assert.ok(bars.length > 0)
  const beforeBytes = beforePath && await readFile(beforePath)
  const before = beforeBytes && JSON.parse(beforeBytes)
  if (before) assert.deepEqual(before.inputs, inputs)
  const unavailable = await Promise.all(fixture.unavailable.map(spec=>recordUnavailable(fixture, spec)))
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], diagnostics = []
    for (const spec of fixture.captures) {
      const result = await replayPlots(page, fixture, spec, bars, market, calendars)
      cases.push(result)
      console.log(JSON.stringify({ id: result.id, status: result.status, message: result.message, totals: result.totals,
        examples: Object.fromEntries(Object.entries(result.plots).filter(([, item])=>item.examples).map(([name, item])=>[name, item.examples])) }))
    }
    for (const expected of fixture.diagnostics) {
      const result = await replayDiagnostic(page, fixture, expected, bars, market, calendars)
      diagnostics.push(result)
      console.log(JSON.stringify({ id: result.id, phase: result.phase, actual: result.actual, matched: result.matched }))
    }
    const summary = { bars: bars.length, samples: cases.length, plots: totals(cases.map(row=>row.totals)),
      matched: diagnostics.filter(row=>row.matched).length, diagnostics: diagnostics.length, pending: unavailable.length }
    const observedPassed = cases.every(row=>row.status === 'model' && row.prepared && row.rendered && row.totals.differences === 0 &&
      row.parameters?.matched !== false) &&
      summary.matched === summary.diagnostics
    const baseline = before && { sha256: sha(beforeBytes), runtime_sha256: before.runtime_sha256, summary: before.summary }
    await writeFile(output, JSON.stringify({ runtime_sha256, fixture: manifest, symbol: fixture.symbol,
      timeframe: fixture.timeframe, inputs, cases, diagnostics, unavailable, summary, observedPassed, ...(baseline && { baseline }) }, null, 2)+'\n')
    console.log(JSON.stringify({ summary, observedPassed }))
    if (before && !observedPassed) process.exitCode = 1
  })
}

module.exports = { replayLegacyCharts }
if (require.main === module) replayLegacyCharts('pine-tv-taiwan-legacy-type-checks-20261126.json')
  .catch(error=>{ console.error(error); process.exitCode = 1 })
