// SPDX-License-Identifier: AGPL-3.0-only
//
// The v6 scripts of testdata/*.pine with a request of any kind (or the next
// dividend or report) through both engines (DESIGN-M3.md §M9, §M16), on the
// synthetic market of market.cjs and the made-up data of events.cjs: they carry TradingView's values, not the
// site's, so the engines are compared, not the fixtures. What the Rust front end
// refuses is listed with its reason.
//
//   node pine-rs/tools/corpus-m3.mjs [--rust-host <exe>] [--runtime server|plain|<file>] [--charts 1D:30,60:50]
//        [--out <dir>] [--only <regex>]
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {compareRuns, defaultRustHost, root, runtimeOption, UNSUPPORTED} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')
const {events} = require('./events.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const rustHost = path.resolve(option('--rust-host', defaultRustHost)), out = option('--out')
const only = option('--only') ? new RegExp(option('--only')) : undefined
const charts = option('--charts', '1D:30,60:50').split(',').map(c => { const [tf, n] = c.split(':'); return {tf, count: +n} })
const testdata = path.join(root, 'testdata')
const versionOf = source => { const m = source.match(/^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im); return m ? +m[1] : null }

const span = {from: '2025-11-24', to: '2026-02-11', since: '2025-01-01', future: 323, holidays: ['2026-01-01', '2026-01-19', '2026-01-20']}
const chart = market({...span, noise: 11, missing: 0.002, suspended: ['2026-01-14', '2026-01-23', '2026-01-26']})
// Every listed stock a script names, made when it is asked for.
const made = new Map([['TWSE:2330', chart]])
const others = new Proxy({}, {get(_, ticker) {
  if (typeof ticker !== 'string' || !/^(?:TWSE|TWSE_DLY|TPEX):[0-9A-Z]+$/.test(ticker)) return undefined
  if (!made.has(ticker)) {
    const seed = [...ticker].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
    made.set(ticker, market({...span, symbol: ticker, price: 20 + seed % 900, noise: 1 + seed % 1000, suspended: seed % 2 ? ['2026-01-08', '2026-02-02'] : []}))
  }
  return made.get(ticker)
}})
const answer = answers(chart, others, events())

// The worker keeps the symbols and the years of the calendar it has read; the
// reads of data are compared one by one, in their order, each script in a worker
// that has read none.
const data = run => run.reads.filter(([r]) => ['events', 'seed'].includes(r)).map(r => JSON.stringify(r.filter(x => x !== undefined)))
const reads = run => [...new Set(run.reads.filter(([r]) => !['symbol', 'calendar', 'events', 'seed'].includes(r)).map(r => JSON.stringify(r)))].sort().concat(data(run)).join('\n')
// Both engines think it is the evening of the last day.
const now = Date.parse('2026-02-11T18:00:00+08:00')
const runtime = await runtimeOption(option('--runtime', 'server')), worker = () => new Oracle({engine: 'js', runtime, raw: true, screen: true, strategy: true, now})
let js = worker()
const rust = new Oracle({engine: 'rust', rustHost, raw: true, screen: true, strategy: true, now})
const files = readdirSync(testdata).filter(f => f.endsWith('.pine') && (!only || only.test(f))).sort()
const reasons = new Map(), results = [], tally = {scripts: 0, supported: 0, same: 0, sameError: 0, different: 0, notComparable: 0}
for (const file of files) {
  const source = readFileSync(path.join(testdata, file), 'utf8')
  if (versionOf(source.replaceAll('\r\n', '\n')) !== 6 || !/\brequest\s*\.\s*\w+\s*\(|\.future_\w+/.test(source)) continue
  tally.scripts++
  const entry = {file, runs: []}
  let refused
  for (const c of charts) {
    const bars = chart.chart(c.tf, c.count), at = chart.at(c.tf)
    const b = await rust.run(source, bars, at, {answer})
    if (b.error?.startsWith(UNSUPPORTED)) { refused ??= b.error; continue }
    const a = await js.run(source, bars, at, {answer, timeout: 120_000})
    if (data(a).length || a.reads.some(([r]) => r === 'calendar')) { js.close(); js = worker() }
    let r = compareRuns(a, b, bars)
    if (a.timeout || a.error === 'Loop is too long (> 500 ms)') r = {status: 'not-comparable', detail: a.error}
    if (r.status === 'same' && reads(a) !== reads(b)) r = {status: 'different', detail: {kind: 'reads', js: reads(a), rust: reads(b)}}
    entry.runs.push({chart: `${c.tf}:${c.count}`, status: r.status, error: r.error, detail: r.detail})
  }
  if (refused) {
    const reason = refused.slice(UNSUPPORTED.length).replace(/ at -?\d+:-?\d+$/, '').replace(/"[^"]*"/g, '"…"')
    reasons.set(reason, [...reasons.get(reason) ?? [], file])
    if (!entry.runs.length) continue
  }
  tally.supported++
  const statuses = entry.runs.map(r => r.status)
  if (statuses.includes('different')) tally.different++
  else if (statuses.includes('not-comparable')) tally.notComparable++
  else if (entry.runs.every(r => r.error)) tally.sameError++
  else tally.same++
  results.push(entry)
  if (statuses.includes('different')) console.log(`different ${file} ${JSON.stringify(entry.runs).slice(0, 600)}`)
}
js.close(); rust.close()
const summary = {...tally, refused: Object.fromEntries([...reasons].sort((a, b) => b[1].length - a[1].length).map(([k, v]) => [k, v.length])),
  errors: Object.fromEntries(results.filter(r => r.runs.every(x => x.error)).map(r => [r.file, r.runs[0].error.slice(0, 120)]))}
console.log(JSON.stringify(summary, null, 1))
if (out) { mkdirSync(out, {recursive: true}); writeFileSync(path.join(out, 'summary.json'), JSON.stringify({...summary, results, files: Object.fromEntries(reasons)}, null, 1)) }
process.exitCode = tally.different ? 1 : 0
