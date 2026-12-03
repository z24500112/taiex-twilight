// Usage: node --experimental-strip-types scripts/pine-taiwan-legacy-stop-limit.cjs <preview> <report> <site API log> [baseline report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { gunzipSync } = require('node:zlib')
const path = require('node:path')
const { compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { captureFiles, record, totals } = require('./pine-taiwan-earnings.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-legacy-stop-limit-20261125.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))
const {parseTrades,localTradeTime} = require('../web/scripts/pine-trade-ledger.mjs')

async function capture(fixture, spec, bars) {
  const program = fixture.sources[spec.id]
  const [input, packedTrades] = await Promise.all([
    fixture.exactSource ? exactProgram(spec, program) : captureFiles({ ...spec, program }),
    read(spec.trades_file),
  ])
  const { source, raw } = input
  const rawTrades = gunzipSync(packedTrades)
  assert.equal(sha(rawTrades), spec.trades_sha256)
  const chart = parseChartExport(raw, fixture.plots, { allowExtra: true })
  const rows = chart.filter(r => r.bar.time >= spec.first && r.bar.time <= spec.last)
  assert.equal(chart.length, spec.exportRows)
  assert.equal(rows.length, spec.bars)
  assert.equal(rows.length, bars.length)
  assert.ok(chart.every(r => r.bar.time >= spec.first && r.bar.time <= spec.last || r.values.every(value => value === null)))
  for (const [i, { bar }] of rows.entries()) {
    for (const key of ['time', 'open', 'high', 'low', 'close', 'volume']) assert.equal(bar[key], bars[i][key], spec.id + '/' + i + '/' + key)
    assert.ok(!bars[i].forming, spec.id + ' input is unconfirmed')
  }
  const trades = parseTrades(rawTrades, fixture.strategyTradeTimeResolution)
  assert.equal(trades.length * 2, spec.tradeRows)
  assert.equal(trades.filter(trade => !trade.open).length, spec.closed)
  assert.equal(trades.filter(trade => trade.open).length, spec.open)
  return { spec, source, source_sha256: program.sha256, rows, trades }
}

async function exactProgram(spec, program) {
  const [source, csv] = await Promise.all([read(program.file), read(spec.file)])
  const raw = gunzipSync(csv)
  assert.equal(sha(source), program.sha256, program.file)
  assert.equal(sha(raw), spec.csv_sha256, spec.file)
  return { source: source.toString('utf8'), raw }
}

async function replay(page, sample, fixture, bars, market, calendars) {
  const { spec, source, source_sha256, rows, trades } = sample
  const run = await executeChart(page, source, bars, market, true, fixture.plots, [], [], 'static', {}, [], { calendars })
  const result = { id: spec.id, version: spec.version, omitted: spec.omitted, close: spec.close, verify: spec.verify,
    recalculate: spec.recalculate,
    source_sha256, csv_sha256: spec.csv_sha256, trades_sha256: spec.trades_sha256, chartBars: rows.length,
    exportRows: spec.exportRows, tradeRows: spec.tradeRows, status: run.status, prepared: run.prepared }
  if (run.status !== 'model') return { ...result, message: run.message }
  const checks = Object.fromEntries(fixture.plots.map((title, index) =>
    [title, compareChartSeries(run.plots[title], rows, index, sameNumericValue)]))
  Object.assign(checks, compareTradeLedger(run.fills, trades, bars, fixture.strategyTradeTimeResolution, spec.last))
  const { compared, differences } = totals(Object.values(checks))
  return { ...result, compared, differences, expectedClosed: spec.closed, expectedOpen: spec.open, observedTrades: run.fills.length, checks }
}

function compareTradeLedger(fills, trades, bars, resolution, end) {
  const checks = {}, indexes = new Map(bars.map((bar, i) => [bar.time, i]))
  record(checks, 'trades.count', end, trades.length, fills.length)
  for (const [i, expected] of trades.entries()) {
    const trade = fills[i]
    const actual = { side: trade?.side, open: trade?.open, qty: trade?.qty,
      entryDate: localTradeTime(trade?.entry?.time, resolution), entryId: trade?.entry?.id, entryPrice: trade?.entry?.price,
      exitDate: localTradeTime(trade?.exit?.time, resolution), exitId: trade?.exit?.id, exitPrice: trade?.exit?.price,
      pnl: trade?.pnl, commission: trade?.commission,
      duration: indexes.get(trade?.exit?.time) - indexes.get(trade?.entry?.time) }
    for (const [key, value] of Object.entries(expected)) record(checks, 'trades.' + key, i + 1, value, actual[key])
  }
  return checks
}

async function main() {
  const [dist, output, receipt, baselineFile] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass the preview build, report path and site API receipt')
  const { native, inputs, bars, market, calendars } = await loadStrategyInputs(fixtureName, receipt)
  const samples = await Promise.all(native.captures.map(spec => capture(native, spec, bars)))
  const baseline = baselineFile ? JSON.parse(await readFile(baselineFile, 'utf8')) : undefined
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const sample of samples) {
      const result = await replay(page, sample, native, bars, market, calendars)
      cases.push(result)
      console.log(JSON.stringify({ id: result.id, status: result.status, compared: result.compared, differences: result.differences,
        trades: [result.expectedClosed, result.expectedOpen, result.observedTrades],
        different: Object.entries(result.checks ?? {}).filter(([, check]) => check.differences).map(([key]) => key), message: result.message }))
    }
    const diagnostics = []
    for (const expected of native.diagnostics) {
      const program = native.sources[expected.id], source = (await read(program.file)).toString('utf8').replaceAll('\r\n', '\n').trimEnd()
      assert.equal(sha(source), program.sha256)
      const run = await executeChart(page, source, bars, market, false, [], [], [], 'static', {}, [], { calendars })
      const stage = run.prepared ? 'runtime' : 'compile'
      const location = run.message?.match(/第 (\d+) 行，第 (\d+) 欄/)?.slice(1).map(Number) ?? null
      const accepted = run.status === 'diagnostic' && stage === expected.stage && /Unknown argument .*process_orders_on_close/.test(run.message ?? '')
      const locationMatched = expected.location.every((value, i) => value === location?.[i])
      const messageMatched = expected.messages.some(text => run.message?.endsWith(text.replace(/^Error: /, '')))
      diagnostics.push({ id: expected.id, version: expected.version, source_sha256: program.sha256, expected,
        status: run.status, stage, location, accepted, locationMatched, messageMatched, message: run.message ?? null })
    }
    const summary = {
      compared: cases.reduce((sum, row) => sum + (row.compared ?? 0), 0),
      differences: cases.reduce((sum, row) => sum + (row.differences ?? 0), 0),
      chartBars: bars.length,
      executed: cases.filter(row => row.status === 'model').length,
      passed: cases.filter(row => row.status === 'model' && row.differences === 0).length,
      closed: samples.reduce((count, row) => count + row.spec.closed, 0),
      open: samples.reduce((count, row) => count + row.spec.open, 0),
      correctRejections: diagnostics.filter(row => row.accepted).length,
    }
    const report = { runtime_sha256, inputs, symbol: native.symbol, timeframe: native.timeframe,
      first: bars[0]?.time, last: bars.at(-1)?.time, summary, cases, diagnostics,
      baseline: baseline && { runtime_sha256: baseline.runtime_sha256, summary: baseline.summary } }
    console.log(JSON.stringify({ summary, diagnostics: diagnostics.map(row => [row.id, row.status, row.message, row.location]) }))
    await writeFile(output, JSON.stringify(report, null, 2) + '\n')
    if (summary.passed !== samples.length || summary.correctRejections !== native.diagnostics.length) process.exitCode = 1
  })
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })

module.exports = { capture, localTradeTime, parseTrades, compareTradeLedger, replay }
