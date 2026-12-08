// Coverage certificates from the native TradingView v6 probes.
//
// A probe is a v6 script in testdata/pine-tv-taiwan-v6-<topic>-<date>.pine that
// plots its bar inputs and the outputs of the built-in functions it exercises.
// scripts/pine-tv-capture.js runs it unchanged in the logged-in TradingView
// chart and saves every bar of its native output; scripts/pine-tv-ingest.mjs
// stores the capture and an index listing the coverage rows each plot title
// exercises; scripts/pine-v6-probe.cjs replays the source on the site's engine
// with the same bars and writes reports/pine-v6-probe-<topic>.json.
//
// A row passes when that report was produced by the build being checked, the
// index, the captures and the program still have their recorded digests, the
// comparison covers the verification window from 2021-01-01 (or from the first
// day of the site's own prices that it reads), and every column
// of the row was compared with no difference on every capture and on at least
// one valid bar of some capture.
import {createHash} from 'node:crypto'
import {existsSync, readdirSync, readFileSync} from 'node:fs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const windowStart = Date.parse('2021-01-01T00:00:00+08:00')

// Where the comparison must start. A probe that builds bars from the site's own
// daily prices (adjustment.dividends or splits, scripts/pine-v6-probe.cjs)
// compares from the first day the site holds, as the verification window
// starts at the first comparable bar of each data source: its index names that
// day (scripts/pine-tv-ingest.mjs --from) and it must be the first day of every
// price history in the probe's site snapshot (2330: 2021-08-02).
function siteWindowStart(index, testdata) {
  if (!index.from || !index.site) return windowStart
  let snapshot
  try { snapshot = JSON.parse(readFileSync(testdata(index.site.file), 'utf8')) } catch { return windowStart }
  const starts = Object.entries(snapshot.responses ?? {})
    .filter(([path, answer]) => path.startsWith('/prices/') && answer?.status === 200)
    .map(([, answer]) => answer.body?.available_from)
  if (!starts.length || !starts.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') && day === index.from)) return windowStart
  return Math.max(windowStart, Date.parse(index.from + 'T00:00:00+08:00'))
}

export function probeCertificates(parityDirectory, hash) {
  const certificates = new Map()
  const testdata = name => new URL('../testdata/' + name, parityDirectory)
  if (!existsSync(parityDirectory)) return certificates
  for (const file of readdirSync(parityDirectory).filter(name => /^pine-v6-probe-[\w-]+\.json$/.test(name))) {
    let report
    try { report = JSON.parse(readFileSync(new URL(file, parityDirectory), 'utf8')) } catch { continue }
    if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256 ?? '') || (hash && report.runtime_sha256 !== hash)) continue
    if (!existsSync(testdata(report.index ?? ''))) continue
    const indexBytes = readFileSync(testdata(report.index))
    if (sha256(indexBytes) !== report.index_sha256) continue
    const index = JSON.parse(indexBytes)
    if (!existsSync(testdata(index.program))) continue
    const source = readFileSync(testdata(index.program), 'utf8').replaceAll('\r\n', '\n')
    if (sha256(source) !== index.source_sha256 || report.source_sha256 !== index.source_sha256) continue
    // A site snapshot that the replay read its symbol information from.
    if (index.site && (!existsSync(testdata(index.site.file)) || sha256(readFileSync(testdata(index.site.file))) !== index.site.sha256)) continue
    if (!(Date.parse(report.window_start) <= siteWindowStart(index, testdata))) continue
    const captures = index.captures ?? []
    // A daily, weekly or monthly capture covers the window from 2021. An
    // intraday capture starts at the first bar the data source still serves.
    if (!captures.length || !captures.every(c => existsSync(testdata(c.file)) && sha256(readFileSync(testdata(c.file))) === c.packed_sha256 &&
        (c.first <= '2021-01-04' || !/^\d*[DWM]$/.test(c.resolution ?? '')))) continue
    if (report.captures?.length !== captures.length || report.captures.some(c => c.status !== 'model')) continue
    for (const row of report.rows ?? []) {
      const listed = index.rows.find(r => r.kind === row.kind && r.name === row.name)
      if (!listed || row.passed !== true || !(row.compared > 0) || row.differences !== 0) continue
      const columns = report.captures.flatMap(c => listed.columns.map(title => c.columns?.[title]))
      if (!columns.every(c => c && c.compared > 0 && c.differences === 0)) continue
      // A column can be na on one capture (an ETF's shares) but not on all.
      if (!listed.columns.every(title => report.captures.some(c => c.columns?.[title]?.valid > 0))) continue
      const key = row.kind + '|' + row.name
      certificates.set(key, [certificates.get(key), file + ' · ' + index.program].filter(Boolean).join(' · '))
    }
  }
  return certificates
}

// A Pine Logs probe (scripts/pine-v6-logs.cjs) compares the messages, the
// compile diagnostics and the runtime error of a v6 script with the native
// ones recorded in testdata/pine-tv-taiwan-v6-<topic>-<date>.json, whose
// "rows" name the coverage rows it exercises. Its report
// reports/pine-v6-logs-<topic>.json certifies them when that build produced it,
// the evidence and the program still have their recorded digests, and every
// message, diagnostic and the runtime error matched.
export function logCertificates(parityDirectory, hash, certificates = new Map()) {
  const testdata = name => new URL('../testdata/' + name, parityDirectory)
  if (!existsSync(parityDirectory)) return certificates
  for (const file of readdirSync(parityDirectory).filter(name => /^pine-v6-logs-[\w-]+\.json$/.test(name))) {
    let report
    try { report = JSON.parse(readFileSync(new URL(file, parityDirectory), 'utf8')) } catch { continue }
    if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256 ?? '') || (hash && report.runtime_sha256 !== hash)) continue
    if (report.passed !== true || !/^[\w.-]+\.json$/.test(report.evidence ?? '') || !existsSync(testdata(report.evidence))) continue
    const evidenceBytes = readFileSync(testdata(report.evidence))
    if (sha256(evidenceBytes) !== report.evidence_sha256) continue
    const evidence = JSON.parse(evidenceBytes)
    if (!existsSync(testdata(evidence.program ?? ''))) continue
    const source = readFileSync(testdata(evidence.program), 'utf8').replaceAll('\r\n', '\n')
    if (sha256(source) !== evidence.source_sha256) continue
    for (const row of evidence.rows ?? []) {
      const key = row.kind + '|' + row.name
      certificates.set(key, [certificates.get(key), file + ' · ' + evidence.program].filter(Boolean).join(' · '))
    }
  }
  return certificates
}

// A live probe (scripts/pine-taiwan-v6-realtime.cjs) replays TradingView's
// real-time executions on a Taiwan stock's one-minute chart, and the same bars
// reloaded as history, from the Pine Logs exports that
// testdata/pine-tv-taiwan-v6-realtime-<date>.json lists with the v6 source of each
// probe. Its report reports/pine-v6-realtime-<topic>.json certifies the rows
// each probe names when that build produced it, the evidence, the sources and
// the exports still have their recorded digests, and every logged value of
// both exports matched TradingView's in the same order.
export function realtimeCertificates(parityDirectory, hash, certificates = new Map()) {
  const testdata = name => new URL('../testdata/' + name, parityDirectory)
  const intact = ref => /^[\w.-]+$/.test(ref?.file ?? '') && existsSync(testdata(ref.file)) && sha256(readFileSync(testdata(ref.file))) === ref.sha256
  if (!existsSync(parityDirectory)) return certificates
  for (const file of readdirSync(parityDirectory).filter(name => /^pine-v6-realtime-[\w-]+\.json$/.test(name))) {
    let report
    try { report = JSON.parse(readFileSync(new URL(file, parityDirectory), 'utf8')) } catch { continue }
    if (!/^[a-f0-9]{64}$/.test(report.runtime_sha256 ?? '') || (hash && report.runtime_sha256 !== hash)) continue
    if (report.passed !== true || report.differences !== 0 || !(report.comparisons > 0)) continue
    if (!/^[\w.-]+\.json$/.test(report.evidence ?? '') || !existsSync(testdata(report.evidence))) continue
    const evidenceBytes = readFileSync(testdata(report.evidence))
    if (sha256(evidenceBytes) !== report.evidence_sha256) continue
    const captures = JSON.parse(evidenceBytes).captures ?? []
    if (!captures.length || report.captures?.length !== captures.length) continue
    const matched = captures.every((capture, i) => {
      const run = report.captures[i]
      if (!/^[\w.-]+\.pine$/.test(capture.program ?? '') || !existsSync(testdata(capture.program))) return false
      const source = readFileSync(testdata(capture.program), 'utf8').replaceAll('\r\n', '\n')
      return sha256(source) === capture.source_sha256 && run.source_sha256 === capture.source_sha256 && run.kind === capture.kind &&
        intact(capture.live) && intact(capture.reload) && run.live?.sha256 === capture.live.sha256 && run.reload?.sha256 === capture.reload.sha256 &&
        run.passed === true && run.liveStatus === 'model' && run.historyStatus === 'model' &&
        [run.liveLogs, run.historyLogs].every(logs => logs?.compared > 0 && logs.differences === 0 && logs.orderExact === true)
    })
    if (!matched) continue
    for (const capture of captures) for (const row of capture.rows ?? []) {
      const key = row.kind + '|' + row.name
      certificates.set(key, [certificates.get(key), file + ' · ' + capture.program].filter(Boolean).join(' · '))
    }
  }
  return certificates
}

// Marks the v6 rows that a probe certificate covers as passed.
export function applyProbeCertificates(rows, certificates) {
  for (const row of rows) {
    if (row.version !== 6) continue
    const evidence = certificates.get(row.kind + '|' + row.name)
    if (!evidence) continue
    row.status = '已通過官方對照'
    row.evidence = [row.evidence, evidence].filter(Boolean).join(' · ')
  }
  return rows
}
