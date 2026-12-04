// Usage: node --experimental-strip-types scripts/pine-v6-logs.cjs <preview> <evidence.json> <report>
// Replays a native TradingView v6 Pine Logs probe on the site's Pine engine.
// The evidence (testdata/pine-tv-taiwan-v6-logs-*.json) lists the probe's
// Pine Logs as TradingView shows them, level and text, and names the bars
// it ran on: a capture of the same chart by scripts/pine-tv-capture.js. The
// site runs the identical source on those bars and its logs must match entry
// by entry, timestamp included. Each native compile diagnostic of a variant
// of the source must also stop the site's script at the same line and column,
// and a native runtime.error stop must stop the site's with the same message.
// The evidence's "rows" name the coverage rows it exercises: a report written
// as reports/pine-v6-logs-<topic>.json by the release build certifies them
// (web/scripts/pine-probe-certificates.mjs).
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const [preview, evidenceFile, reportFile] = process.argv.slice(2)
if (!preview || !evidenceFile || !reportFile) { process.stderr.write('Usage: pine-v6-logs.cjs <preview> <evidence.json> <report>\n'); process.exit(2) }
const testdata = path.resolve(__dirname, '..', 'testdata')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const evidence = JSON.parse(readFileSync(evidenceFile, 'utf8'))
const source = readFileSync(path.join(testdata, evidence.program), 'utf8').replaceAll('\r\n', '\n')
assert.equal(sha(source), evidence.source_sha256)
const packed = readFileSync(path.join(testdata, evidence.bars.file))
assert.equal(sha(packed), evidence.bars.sha256)
const capture = JSON.parse(gunzipSync(packed))
const titles = capture.study.plots.map(p => p.title), at = t => titles.indexOf(t) + 1
const bars = capture.rows.map(r => ({time: r[0] * 1000, open: r[at('P:open')], high: r[at('P:high')], low: r[at('P:low')],
  close: r[at('P:close')], volume: r[at('P:volume')], closeTime: r[at('P:time_close')]}))
// The chart's symbol as scripts/pine-v6-probe.cjs gives it to the site.
const [prefix, root] = capture.chart.symbol.split(':'), info = capture.chart.symbolInfo
const market = {symbol: capture.chart.symbol, timeframe: capture.chart.resolution, session: capture.chart.sessionId ?? 'regular',
  symbolInfo: {ticker: root, tickerid: capture.chart.symbol, prefix, root, description: info.description ?? root, type: info.type,
    currency: info.currency_code ?? info.currency_id ?? 'TWD', timezone: evidence.chart.timezone ?? info.timezone, session: info.session,
    session_extended: info.session_extended ?? info.session, pricescale: info.pricescale, minmove: info.minmov,
    mintick: info.minmov / info.pricescale, pointvalue: info.pointvalue ?? 1, mincontract: 1, country: 'TW', volumetype: 'n/a',
    timeframes: {finest: '1S', default: capture.chart.resolution}}}
const levels = {log: 'info', warn: 'warning', error: 'error'}

withPineBrowser(preview, async (page, hash) => {
  const run = await executeChart(page, source, bars, market, false, [], [], [], 'static', {}, [], {logs: true, fullDiagnostic: true})
  // The site writes "[time] message"; the panel shows "[time]: message".
  const site = (run.logs ?? []).map(({level, text}) => ({level: levels[level] ?? level, text: text.replace(/^(\[[^\]\n]*\]) /, '$1: ')}))
  const native = evidence.logs.map(({level, text}) => ({level, text: evidence.prefix + text}))
  const differences = native.flatMap((entry, i) => JSON.stringify(entry) === JSON.stringify(site[i]) ? [] : [{index: i, native: entry, site: site[i] ?? null}])
  if (site.length > native.length) differences.push({extra: site.slice(native.length)})
  const diagnostics = []
  for (const {change, native: message} of evidence.diagnostics ?? []) {
    const [variant, original] = change.split(' written ')
    const [line, column] = /at (\d+):(\d+)/.exec(message).slice(1)
    const text = /^Error at \d+:\d+ (.*)$/.exec(message)[1]
    const result = await executeChart(page, source.replace(variant, original), bars, market, false, [], [], [], 'static', {}, [], {fullDiagnostic: true})
    const expected = `第 ${line} 行，第 ${column} 欄：${text}`
    diagnostics.push({change, native: message, site: result.message ?? null, passed: result.status === 'diagnostic' && (result.message ?? '').includes(expected)})
  }
  // A script stopped by runtime.error: the site reports the native code, the
  // message with its bar and the line, as "RE10142 · Error on bar 100: ...（第 4 行）".
  const stop = evidence.runtimeError
  const expected = stop && `${stop.code} · ${stop.error.replace('{bar_index}', stop.bar_index)}（第 ${stop.line} 行）`
  const runtime = stop && {native: expected, site: run.message ?? null, passed: run.status === 'diagnostic' && run.message === expected}
  const report = {evidence: path.basename(evidenceFile), evidence_sha256: sha(readFileSync(evidenceFile)), runtime_sha256: hash,
    status: run.status, logs: {compared: native.length, site: site.length, differences}, diagnostics, ...(runtime && {runtimeError: runtime}),
    passed: (stop ? runtime.passed : run.status === 'model') && differences.length === 0 && diagnostics.every(d => d.passed)}
  writeFileSync(reportFile, JSON.stringify(report, null, 1) + '\n')
  process.stdout.write(JSON.stringify({status: run.status, compared: native.length, differences: differences.length,
    diagnostics: diagnostics.map(d => d.passed), passed: report.passed}) + '\n')
})
