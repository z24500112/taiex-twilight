// node --experimental-strip-types scripts/pine-taiwan-v6-realtime.cjs <preview> <evidence.json> <report>
// Replays the live TradingView probes of a Taiwan stock's one-minute chart on
// the site's Pine engine. The evidence (testdata/pine-tv-taiwan-v6-realtime-*.json)
// names each probe's v6 source and two Pine Logs exports of the same chart:
//
// - live: the probe was added before its window, so each bar of the window
//   formed and confirmed in real time. Every execution logged its bar
//   (time, time_close, open, high, low, close, volume) and its outputs.
// - reload: the probe removed and added again after the window, so the same
//   bars are history.
//
// The site runs the identical source on the bars the logs printed: the live
// export as one update per logged execution, the reload export as history.
// Its own Pine Logs must repeat TradingView's, entry by entry and value by
// value, in the same order. The evidence's "rows" name the coverage rows each
// probe exercises; a report written as reports/pine-v6-realtime-<topic>.json
// by the release build certifies them (web/scripts/pine-probe-certificates.mjs).
//
// Indicator probe (tags EDGE6, BASE6, HIST6, LIVE6): LIVE6 batches several
// executions of a forming bar, separated by ";", every sixth execution and at
// the bar's confirmation; HIST6 is one closed bar of the window.
// Strategy probe (tags SEDGE6, SLIVE6, SHIST6): one entry per execution.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const testdata = path.resolve(__dirname, '..', 'testdata')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const minute = 60_000
const read = (file, digest) => {
  const bytes = readFileSync(path.join(testdata, file))
  assert.equal(sha(bytes), digest, file)
  return bytes
}

// Values after the bar's seven fields, per probe and tag.
const layouts = {
  indicator: {prefix: '', columns: {EDGE: 0, BASE: 1, HIST: 12, LIVE: 12},
    outputs: ['state', 'ordinary', 'intrabar', 'tick', 'accumulated', 'previousIntrabar', 'previousClose', 'ema', 'sma', 'cumulative', 'highest', 'rci']},
  strategy: {prefix: 'S', columns: {EDGE: 0, HIST: 7, LIVE: 7},
    outputs: ['state', 'position_size', 'max_runup', 'max_runup_percent', 'max_drawdown', 'openprofit', 'netprofit']},
}

function parse(messages, layout) {
  const tag = new RegExp('^' + layout.prefix + '(EDGE|BASE|HIST|LIVE)6\\|(.*)$')
  return messages.map(message => {
    const [, kind, payload] = tag.exec(message) ?? []
    assert.ok(payload !== undefined && kind in layout.columns, 'Unexpected log message ' + message.slice(0, 120))
    const rows = payload.split(';').map(line => {
      const values = line.split(',').map(cell => {
        if (cell === 'NaN') return null
        assert.match(cell, /^-?\d+(?:\.\d+)?$/)
        return Number(cell)
      })
      assert.equal(values.length, 7 + layout.columns[kind], message.slice(0, 120))
      const [time, closeTime, open, high, low, close, volume, state] = values
      assert.ok(values.slice(0, 7).every(Number.isFinite) && Number.isSafeInteger(time) && closeTime === time + minute)
      const bar = {time, closeTime, open, high, low, close, volume, forming: kind !== 'EDGE' && state != null && !(state & 2)}
      return {kind, values, state, bar}
    })
    return {kind, rows}
  })
}

const exportOf = (ref, layout) => parse(messagesFromCSV(read(ref.file, ref.sha256).toString('utf8')), layout)
const rowsOf = batches => batches.flatMap(batch => batch.rows)
const byTime = rows => [...new Map(rows.map(row => [row.bar.time, row.bar])).values()].sort((a, b) => a.time - b.time)

// The live export: the bars before the first live execution, then one frame
// per logged execution in the order TradingView ran them.
function liveSchedule(batches, capture) {
  const records = rowsOf(batches)
  const edge = records.find(row => row.kind === 'EDGE')
  assert.ok(edge, 'The live export has no last confirmed history bar')
  const live = records.filter(row => row.kind === 'LIVE')
  assert.ok(live.length, 'The live export has no real-time execution')
  const first = live[0].bar.time
  // Bars that closed before the first live execution: the history edge, the
  // window's bars logged as history when the probe was added, and bars that
  // closed in real time before the window (BASE6).
  const initial = byTime([edge, ...records.filter(row => row.kind !== 'LIVE' && row.bar.time < first)].map(row => ({...row, bar: {...row.bar, forming: false}})))
  assert.ok(initial.at(-1).time < first)
  assert.ok(capture.begin >= first || records.some(row => row.kind === 'HIST' && row.bar.time === capture.begin), 'The live window started before the probe was added')
  let bars = initial
  const frames = []
  for (const row of live) {
    const last = bars.at(-1)
    if (row.bar.time === last.time) {
      assert.ok(last.forming, 'An execution of a confirmed bar at ' + new Date(row.bar.time).toISOString())
      bars = [...bars.slice(0, -1), row.bar]
    } else {
      assert.ok(row.bar.time > last.time && !last.forming, 'A bar opened before the previous one confirmed at ' + new Date(row.bar.time).toISOString())
      bars = [...bars, row.bar]
    }
    frames.push({bars, row})
  }
  return {initial, frames, live, edge}
}

// The reload export: every logged bar up to the history edge as history, and
// the bar after it forming, as TradingView's chart had it when the probe was
// added again. When the export does not print that bar (it is after the
// window), a bar at the edge's close stands in for it: it opens after every
// compared execution and changes none of them.
function historySchedule(batches, preceding) {
  const records = rowsOf(batches)
  const edge = records.find(row => row.kind === 'EDGE')
  assert.ok(edge, 'The reload export has no last confirmed history bar')
  const closed = records.filter(row => row.bar.time <= edge.bar.time)
  const next = records.find(row => row.bar.time === edge.bar.closeTime)?.bar
  const following = next ? {...next, forming: true} :
    {time: edge.bar.closeTime, closeTime: edge.bar.closeTime + minute, open: edge.bar.close, high: edge.bar.close, low: edge.bar.close, close: edge.bar.close, volume: 0, forming: true}
  // The live export's first bar keeps the window off the chart's first bar.
  const bars = [...byTime([{bar: preceding}, ...closed].map(row => ({bar: {...row.bar, forming: false}}))), following]
  assert.ok(bars.every((bar, i) => i === 0 || bar.time > bars[i - 1].time))
  // What the probe logged while the chart loaded its history.
  const expected = batches.filter(batch => batch.rows.every(row => row.bar.time <= edge.bar.time))
  return {bars, expected, edge, history: records.filter(row => row.kind === 'HIST')}
}

function compareLogs(run, expected, layout, kinds, until = Infinity) {
  const pattern = new RegExp('^' + layout.prefix + '(?:' + kinds.join('|') + ')6\\|')
  // A reload compares what the probe logged on history; the bar forming after
  // the history edge is not part of it.
  const actual = parse(pineMessages(run.logs, pattern), layout).filter(batch => batch.rows.every(row => row.bar.time <= until))
  const check = {batches: expected.length, emittedBatches: actual.length, compared: 0, differences: 0,
    orderExact: actual.length === expected.length && expected.every(({kind, rows}, i) => actual[i]?.kind === kind && actual[i].rows.length === rows.length)}
  for (const [i, batch] of expected.entries()) for (const [j, row] of batch.rows.entries()) for (const [k, value] of row.values.entries()) {
    check.compared++
    const got = actual[i]?.rows[j]?.values[k]
    if (sameNumericValue(got, value)) continue
    check.differences++
    check.first ??= {batch: i, row: j, column: k, kind: batch.kind, time: row.bar.time, expected: value, actual: got ?? null}
  }
  return check
}

async function replay(page, evidence, capture, market) {
  const layout = layouts[capture.kind]
  assert.ok(layout, 'Unknown probe kind ' + capture.kind)
  const source = read(capture.program, capture.source_sha256).toString('utf8').replaceAll('\r\n', '\n')
  assert.equal(sha(source), capture.source_sha256)
  const strategy = capture.kind === 'strategy'
  const liveBatches = exportOf(capture.live, layout), reloadBatches = exportOf(capture.reload, layout)
  const live = liveSchedule(liveBatches, capture)
  const history = historySchedule(reloadBatches, live.initial[0])
  const liveRun = await executeChart(page, source, live.initial, market, strategy, [], [], [], 'live', {}, live.frames.map(({bars}) => ({bars})),
    {logs: true, timeout: 600_000})
  const historyRun = await executeChart(page, source, history.bars, market, strategy, [], [], [], 'live', {}, [], {logs: true, timeout: 300_000})
  const liveExpected = liveBatches.filter(batch => batch.kind === 'LIVE')
  const liveLogs = compareLogs(liveRun, liveExpected, layout, ['LIVE'])
  const historyLogs = compareLogs(historyRun, history.expected, layout, Object.keys(layout.columns), history.edge.bar.time)
  // A bar confirmed in real time next to the same bar reloaded as history:
  // TradingView's own data, recorded but not required to agree.
  const confirmed = live.live.filter(row => !row.bar.forming)
  const closedBars = confirmed.map(row => {
    const reloaded = history.history.find(h => h.bar.time === row.bar.time) ?? rowsOf(reloadBatches).find(h => h.bar.time === row.bar.time)
    return {time: row.bar.time, same: !!reloaded && row.values.slice(0, 7).every((v, i) => v === reloaded.values[i])}
  })
  const ticks = {}
  for (const row of live.live) ticks[row.bar.time] = (ticks[row.bar.time] ?? 0) + 1
  const passed = liveRun.status === 'model' && historyRun.status === 'model' && liveLogs.compared > 0 && historyLogs.compared > 0 &&
    liveLogs.differences === 0 && historyLogs.differences === 0 && liveLogs.orderExact && historyLogs.orderExact &&
    historyLogs.batches > 0 && new Set(history.history.filter(row => row.bar.time >= capture.begin && row.bar.time < capture.end)
      .map(row => row.bar.time)).size === (capture.end - capture.begin) / minute
  return {kind: capture.kind, program: capture.program, source_sha256: capture.source_sha256, begin: capture.begin, end: capture.end,
    live: capture.live, reload: capture.reload, executions: live.live.length, ticks, initialBars: live.initial.length,
    historyBars: history.bars.length, historyEdge: history.edge.bar.time,
    liveStatus: liveRun.status, liveMessage: liveRun.message ?? null, historyStatus: historyRun.status, historyMessage: historyRun.message ?? null,
    liveLogs, historyLogs, closedBars, compared: liveLogs.compared + historyLogs.compared,
    // What the site logged, for a reader of a failed comparison.
    siteLive: pineMessages(liveRun.logs, /./).slice(0, 40), siteHistory: pineMessages(historyRun.logs, /./).slice(0, 40),
    differences: liveLogs.differences + historyLogs.differences, passed}
}

async function main() {
  const [preview, evidenceFile, reportFile] = process.argv.slice(2)
  if (!preview || !evidenceFile || !reportFile) { process.stderr.write('Usage: pine-taiwan-v6-realtime.cjs <preview> <evidence.json> <report>\n'); process.exit(2) }
  const evidenceBytes = readFileSync(evidenceFile)
  const evidence = JSON.parse(evidenceBytes)
  const {symbol, timeframe, timezone, session, mintick} = evidence.chart
  const [prefix, ticker] = symbol.split(':')
  const market = {symbol, timeframe, session: 'regular', symbolInfo: {tickerid: symbol, ticker, prefix, root: ticker, timezone, session,
    currency: 'TWD', mintick, type: 'stock', pointvalue: 1, country: 'TW'}}
  const report = {evidence: path.basename(evidenceFile), evidence_sha256: sha(evidenceBytes), captures: []}
  await withPineBrowser(preview, async (page, runtime) => {
    report.runtime_sha256 = runtime
    for (const capture of evidence.captures) {
      const result = await replay(page, evidence, capture, market)
      report.captures.push(result)
      console.log(JSON.stringify({kind: result.kind, status: [result.liveStatus, result.historyStatus], executions: result.executions,
        ticks: result.ticks, live: result.liveLogs, history: result.historyLogs, passed: result.passed}))
    }
  })
  report.comparisons = report.captures.reduce((n, c) => n + c.compared, 0)
  report.differences = report.captures.reduce((n, c) => n + c.differences, 0)
  report.passed = report.captures.length === evidence.captures.length && report.captures.every(c => c.passed)
  writeFileSync(reportFile, JSON.stringify(report, null, 1) + '\n')
  console.log(report.comparisons, report.differences, report.passed ? 'passed' : 'not passed')
  if (!report.passed) process.exitCode = 1
}

main().catch(error => { console.error(error); process.exitCode = 1 })
