// Usage: node --experimental-strip-types scripts/pine-taiwan-minute-exits.cjs <preview> <report> <site API log> [--baseline | prior report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { capture, localTradeTime, replay } = require('./pine-taiwan-legacy-stop-limit.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixture = 'pine-tv-taiwan-minute-exits-20261125.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function captureSample(native, spec, site, ticker, market) {
  const bars = site.lookup.get(`${ticker}-${spec.timeframe}`).filter(bar => bar.time >= spec.first && bar.time <= spec.last)
  const setup = spec.version < 5 ? native : { ...native, plots: [...native.plots, native.closeTimePlot] }
  const sample = await capture(setup, spec, bars)
  const trades = sample.trades
  const labels = new Set(bars.map(bar => localTradeTime(bar.time, native.strategyTradeTimeResolution)))
  assert.ok(trades.every(row => !row.open && labels.has(row.entryDate) && labels.has(row.exitDate)), spec.id)
  if (spec.version >= 5) {
    for (const [i, row] of sample.rows.entries()) assert.equal(row.values.at(-1), bars[i].closeTime, `${spec.id} close time ${i}`)
  }
  return { sample, setup, bars, market: { ...market, timeframe: spec.timeframe } }
}

async function checkDiagnostics(page, native, inputs) {
  const results = []
  for (const expected of native.diagnostics) {
    const { bars, market } = inputs.find(row => row.sample.spec.timeframe === expected.timeframe)
    const program = native.sources[expected.id]
    const bytes = await readFile(path.join(replayInputs, program.file))
    assert.equal(sha(bytes), program.sha256)
    const outcome = await executeChart(page, bytes.toString('utf8'), bars, market)
    const matched = outcome.status === 'diagnostic' && !outcome.prepared && /time_close.*not available/i.test(outcome.message)
    results.push({ id: expected.id, expected, source_sha256: program.sha256,
      site: { status: outcome.status, prepared: outcome.prepared, message: outcome.message }, matched })
  }
  return results
}

async function captureUnmatchedInputs(native, site, ticker) {
  return Promise.all(native.held.map(async spec => {
    const chart = gunzipSync(await readFile(path.join(replayInputs, spec.file)))
    assert.equal(sha(chart), spec.csv_sha256)
    const rows = parseChartExport(chart, [...native.plots, native.closeTimePlot], { allowExtra: true })
    const previous = rows.findLast(row => row.bar.time < spec.first).bar
    const local = site.lookup.get(`${ticker}-${spec.timeframe}`).find(bar => bar.time === previous.time)
    const differences = Object.entries(previous).filter(([field, expected]) => local?.[field] !== expected)
      .map(([field, expected]) => ({ field, tradingView: expected, site: local?.[field] ?? null }))
    assert.ok(differences.length, spec.id + ' preceding input now matches')
    return { id: spec.id, time: previous.time, differences, reason: spec.reason }
  }))
}

async function main() {
  const [dist, out, receipt, prior] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass a preview, report path and site API log')
  const { native, inputs, site, ticker, market, calendars } = await loadStrategyInputs(fixture, receipt)
  const [samples, held] = await Promise.all([
    Promise.all(native.captures.map(spec => captureSample(native, spec, site, ticker, market))),
    captureUnmatchedInputs(native, site, ticker),
  ])
  const candleCounts = Object.fromEntries(samples.filter(row => row.sample.spec.version === 6)
    .map(({ sample, bars }) => [sample.spec.timeframe, bars.length]))
  const before = prior && prior !== '--baseline' ? JSON.parse(await readFile(prior, 'utf8')) : null
  if (before) assert.deepEqual(before.inputs, inputs)

  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const row of samples) {
      const { sample, setup, bars, market } = row
      const result = { ...await replay(page, sample, setup, bars, market, calendars), timeframe: sample.spec.timeframe }
      cases.push(result)
      console.log(JSON.stringify({ id: result.id, status: result.status, differences: result.differences,
        trades: [result.expectedClosed, result.observedTrades], message: result.message,
        checks: Object.fromEntries(Object.entries(result.checks ?? {}).filter(([, check]) => check.differences)
          .map(([name, check]) => [name, [check.differences, check.examples?.[0] ?? check.first ?? null]])) }))
    }
    const diagnostics = await checkDiagnostics(page, native, samples)
    const summary = {
      compared: cases.reduce((sum, row) => sum + (row.compared ?? 0), 0),
      differences: cases.reduce((sum, row) => sum + (row.differences ?? 0), 0),
      candleCounts,
      executed: cases.filter(row => row.status === 'model').length,
      passed: cases.filter(row => row.status === 'model' && row.differences === 0).length,
      closed: samples.reduce((sum, row) => sum + row.sample.trades.length, 0),
      diagnostics: diagnostics.filter(row => row.matched).length,
    }
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary,
      cases: before.cases.map(({ id, status, compared, differences }) => ({ id, status, compared, differences })) }
    await writeFile(out, JSON.stringify({ runtime_sha256, fixture, inputs, symbol: native.symbol,
      summary, cases, diagnostics, held, baseline }, null, 2) + '\n')
    console.log(JSON.stringify({ summary, diagnostics }))
    if (prior !== '--baseline' && (summary.passed !== cases.length || summary.diagnostics !== diagnostics.length)) process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
