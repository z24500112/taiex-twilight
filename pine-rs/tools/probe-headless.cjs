// SPDX-License-Identifier: AGPL-3.0-only
//
// Replays the native TradingView v6 probes of testdata without a browser and
// compares each report with the committed one in reports/. It finds the
// probes as scripts/pine-v6-reports.mjs does (row-by-row probe indexes with
// "captures", Pine Logs evidence with "logs", live one-minute probes), runs
// each one's unchanged script (scripts/pine-v6-probe.cjs, pine-v6-logs.cjs,
// pine-taiwan-v6-realtime.cjs) through headless.cjs, one at a time, into
// --out, and then compares: a report must equal the committed one except for
// runtime_sha256 (the engine's identity).
//
//   node pine-rs/tools/probe-headless.cjs --out <dir> [--preview web/dist/pine-preview]
//        [--kinds probe,logs[,realtime]] [--only <topic regex>] [--against reports]
//        [--engine js|rust] [--rust-host <exe>] [--transcript <dir>] [--transcript-gzip]
//        [--jobs 1] [--compare-only] [--browser]
//
// --browser runs the scripts as they are, in Chrome; with --engine rust by the
// build's Rust engine (PINE_ENGINE of web/tests/browser/pine-test-browser.cjs).
//
// --compare-only compares the reports already in --out. Writes
// <out>/summary.json and prints one line a probe and the totals.
'use strict'
const {spawn} = require('node:child_process')
const {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')

const root = path.resolve(__dirname, '..', '..')
const argv = process.argv.slice(2)
const option = (name, fallback) => { const i = argv.indexOf(name); return i < 0 ? fallback : argv[i + 1] }
const flag = name => argv.includes(name)
const out = option('--out') && path.resolve(option('--out'))
if (!out) {
  process.stderr.write('用法：node pine-rs/tools/probe-headless.cjs --out <目錄> [--kinds probe,logs] [--only <正規式>] [--engine js|rust] [--rust-host <exe>] [--transcript <目錄>]\n')
  process.exit(2)
}
const against = path.resolve(option('--against', path.join(root, 'reports')))
if (out === against || out === path.resolve(root, 'reports')) {
  process.stderr.write('--out 不能是 reports/：那裡是已提交的報告\n')
  process.exit(2)
}
const preview = path.resolve(option('--preview', path.join(root, 'web', 'dist', 'pine-preview')))
const kinds = new Set(option('--kinds', 'probe,logs').split(','))
const only = option('--only') && new RegExp(option('--only'))
const jobs = Math.max(1, Number(option('--jobs', 1)))
const engineFlags = [['--engine', option('--engine')], ['--rust-host', option('--rust-host')], ['--transcript', option('--transcript')]]
  .flatMap(([name, value]) => value ? [name, name === '--engine' ? value : path.resolve(value)] : [])
if (flag('--transcript-gzip')) engineFlags.push('--transcript-gzip')
mkdirSync(out, {recursive: true})

// The probes, as scripts/pine-v6-reports.mjs finds them. A topic seen twice
// (two evidence files of one topic) keeps its date in the later report's name.
const probes = [], seen = new Set()
for (const file of readdirSync(path.join(root, 'testdata')).sort()) {
  const match = /^pine-tv-taiwan-v6-([a-z0-9-]+?)-(\d{8})\.json$/.exec(file)
  if (!match || (only && !only.test(match[1]))) continue
  const json = JSON.parse(readFileSync(path.join(root, 'testdata', file), 'utf8'))
  if (Array.isArray(json.captures) && json.captures.some(capture => capture.images)) continue
  let kind, script
  if (Array.isArray(json.captures) && json.captures.length && json.captures.every(capture => capture.live && capture.reload))
    [kind, script] = ['realtime', 'scripts/pine-taiwan-v6-realtime.cjs']
  else if (Array.isArray(json.captures)) [kind, script] = ['probe', 'scripts/pine-v6-probe.cjs']
  else if (Array.isArray(json.logs) && json.program) [kind, script] = ['logs', 'scripts/pine-v6-logs.cjs']
  else continue
  if (!kinds.has(kind)) continue
  const name = `pine-v6-${kind}-${match[1]}`
  const report = seen.has(name) ? `${name}-${match[2]}.json` : `${name}.json`
  seen.add(name)
  probes.push({kind, topic: match[1], input: 'testdata/' + file, script, report, committed: `${name}.json`})
}

function replay(probe) {
  return new Promise(done => {
    const started = process.hrtime.bigint()
    // Each run of the probe (a capture, a diagnostic variant) is <report name>-<n>.ndjson.
    const transcriptName = ['--transcript-name', probe.report.replace(/\.json$/, '')]
    const headless = flag('--browser') ? [] : [path.join(__dirname, 'headless.cjs'), ...engineFlags, ...(option('--transcript') ? transcriptName : [])]
    const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', ...headless,
      probe.script, preview, probe.input, path.join(out, probe.report)], {cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, ...(flag('--browser') && {PINE_ENGINE: option('--engine', 'js')})}})
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    child.on('close', code => {
      probe.seconds = Number(process.hrtime.bigint() - started) / 1e9
      probe.exit = code
      const lines = output.trim().split('\n')
      probe.error = lines.find(line => /^\w*Error\b/.test(line.trim()))?.trim()
      probe.output = lines.slice(-6).join('\n')
      // How many charts the Rust engine ran, and what it left to the other.
      const ran = /^PINE_ENGINE=rust (.*)$/m.exec(output)
      if (ran) probe.rust = JSON.parse(ran[1])
      done()
    })
  })
}

// Where two reports differ, by JSON path (at most a few).
function differences(a, b, at = '', found = []) {
  if (found.length >= 8) return found
  if (JSON.stringify(a) === JSON.stringify(b)) return found
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differences(a[key], b[key], at + (Array.isArray(a) ? `[${key}]` : '.' + key), found)
  } else found.push({at: at || '.', headless: a, committed: b})
  return found
}

function compare(probe) {
  const mine = path.join(out, probe.report), theirs = path.join(against, probe.committed)
  if (!existsSync(mine)) return {status: '沒有產生報告'}
  const a = JSON.parse(readFileSync(mine, 'utf8'))
  if (!existsSync(theirs)) return {status: '沒有已提交的報告'}
  const b = JSON.parse(readFileSync(theirs, 'utf8'))
  // Two evidence files of one topic share a report name: compare the one
  // the committed report was written from.
  if (probe.kind === 'logs' && b.evidence !== path.basename(probe.input)) return {status: `已提交的報告來自 ${b.evidence}`}
  const runtimes = {headless: a.runtime_sha256, committed: b.runtime_sha256}
  delete a.runtime_sha256; delete b.runtime_sha256
  const found = differences(a, b)
  const result = {status: found.length ? '不同' : '相同', identical: !found.length, runtimes, ...(found.length && {differences: found})}
  if (probe.kind === 'probe') {
    const totals = r => ({rows: r.rows.length, passed: r.rows.filter(row => row.passed).length,
      compared: r.rows.reduce((n, row) => n + row.compared, 0), differences: r.rows.reduce((n, row) => n + row.differences, 0)})
    Object.assign(result, {headless: totals(a), committed: totals(b)})
  } else if (probe.kind === 'logs') {
    const totals = r => ({status: r.status, compared: r.logs?.compared, differences: r.logs?.differences?.length,
      diagnostics: r.diagnostics?.filter(d => d.passed).length + '/' + r.diagnostics?.length, passed: r.passed})
    Object.assign(result, {headless: totals(a), committed: totals(b)})
  } else Object.assign(result, {headless: {passed: a.passed}, committed: {passed: b.passed}})
  return result
}

async function main() {
  const runtime = path.join(preview, 'pine-runtime.js')
  if (!existsSync(runtime)) {
    process.stderr.write(`找不到 ${runtime}：請先建置預覽版（web/dist/pine-preview）\n`)
    process.exit(2)
  }
  const hash = createHash('sha256').update(readFileSync(runtime)).digest('hex')
  process.stdout.write(`預覽版引擎 ${hash}\n${probes.length} 個探測，${jobs} 個同時執行\n`)
  const started = Date.now()
  if (!flag('--compare-only')) {
    let next = 0
    await Promise.all(Array.from({length: Math.min(jobs, probes.length)}, async () => {
      while (next < probes.length) {
        const probe = probes[next++]
        await replay(probe)
        process.stdout.write(`${probe.exit === 0 ? '完成' : '失敗'}  ${probe.report}  ${probe.seconds.toFixed(1)} 秒\n`)
        if (probe.exit !== 0) process.stdout.write('      ' + (probe.error ?? probe.output.replace(/\n/g, '\n      ')) + '\n')
      }
    }))
  }
  const seconds = (Date.now() - started) / 1000
  const rows = probes.map(probe => ({kind: probe.kind, topic: probe.topic, input: probe.input, report: probe.report,
    seconds: probe.seconds, exit: probe.exit, ...(probe.rust && {rust: probe.rust}), ...(probe.exit ? {error: probe.error ?? probe.output} : {}), ...compare(probe)}))
  for (const row of rows) {
    const h = row.headless ?? {}, c = row.committed ?? {}
    const counts = !row.headless ? row.error ?? ''
      : row.kind === 'probe' ? `列 ${h.rows}／${c.rows}，比對 ${h.compared}／${c.compared}，差異 ${h.differences}／${c.differences}`
      : row.kind === 'logs' ? `日誌 ${h.compared}／${c.compared}，差異 ${h.differences}／${c.differences}，診斷 ${h.diagnostics}／${c.diagnostics}` : ''
    process.stdout.write(`${row.status.padEnd(4, '　')} ${row.kind.padEnd(8)} ${row.topic.padEnd(22)} ${counts}\n`)
    for (const d of row.differences ?? []) process.stdout.write(`      ${d.at}: 無瀏覽器=${JSON.stringify(d.headless)?.slice(0, 160)} 已提交=${JSON.stringify(d.committed)?.slice(0, 160)}\n`)
  }
  const identical = rows.filter(row => row.identical).length
  const summary = {runtime_sha256: hash, engine: option('--engine', 'js'), probes: rows.length, identical, seconds: Math.round(seconds * 10) / 10,
    rows}
  writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1) + '\n')
  const ran = rows.filter(row => row.rust)
  if (ran.length) {
    const refused = {}
    for (const row of ran) for (const [why, n] of Object.entries(row.rust.refused)) refused[why] = (refused[why] ?? 0) + n
    process.stdout.write(`Rust 引擎跑了 ${ran.reduce((n, row) => n + row.rust.runs, 0)} 張圖，退回：${JSON.stringify(refused)}\n`)
  }
  process.stdout.write(`${rows.length} 個探測，${identical} 個與已提交的報告相同；共 ${seconds.toFixed(1)} 秒\n`)
  process.exitCode = rows.some(row => row.exit !== undefined && row.exit !== 0) ? 1 : 0
}
main().catch(error => { console.error(error); process.exitCode = 1 })
