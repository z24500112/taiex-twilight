// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts with request.security() through both engines (DESIGN-M3.md §M9), on
// the synthetic market of market.cjs, whose reads both engines are answered
// alike. The reference is the JavaScript engine as the server runs it
// (server-runtime.cjs). Every script runs in Rust twice: as is, and with
// --keep-calls (the helper calls that cannot fail kept in the slices, as the
// JavaScript engine does); both must give what the JavaScript engine gives:
// raw plots by bit pattern, model, Pine Logs, screener view, error text, and
// the same set of reads.
//
//   node pine-rs/tools/fuzz-m3.mjs [--count 2000] [--seed 1] [--start 0] [--generator gen-m3a.mjs]
//        [--charts 1D:30,60:60] [--rust-host <exe>] [--runtime server|plain|<file>] [--out <dir>] [--recycle 300]
//        [--orders] [--turn] [--only <index>] [--rows] [--limit 40|64] [--dir <directory> | <script.pine>...]
//
// --charts: the timeframes and bar counts each script runs on. Scripts named
// on the command line run instead of generated ones. --rows sends the bars as
// objects instead of columns. --limit: how many different requests a run may
// make (`requestLimit`, a choice of the Pine page). --orders: the charts are
// those of ORDERS below, stocks and a future with limit days, gaps, wild days
// and days without a trade; each generated script takes two of them in turn, each
// one of a grid all eight, or two with --turn. The broker's state after every bar
// is always compared (`strategy` of engine-oracle.cjs).
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {compareRuns, defaultRustHost, random, runtimeOption} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')
const {events} = require('./events.cjs')

const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf(name); return i >= 0 && !!args.splice(i, 1) }
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const count = +option('--count', 2000), seed = +option('--seed', 1), start = +option('--start', 0)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const runtime = await runtimeOption(option('--runtime', 'server'))
const out = option('--out'), recycle = +option('--recycle', 300), only = option('--only')
const orders = flag('--orders'), turn = flag('--turn'), rows = flag('--rows'), verbose = flag('--show'), requestLimit = +option('--limit', 40)
const charts = option('--charts', '1D:30,60:50').split(',').map(c => { const [tf, n] = c.split(':'); return {tf, count: +n} })
const generator = option('--generator', 'gen-m3a.mjs')
const dir = option('--dir')
const files = dir ? readdirSync(dir).filter(f => f.endsWith('.pine')).map(f => path.join(dir, f)) : args
const {generateScript} = files.length ? {} : await import('./' + generator)
if (out) mkdirSync(out, {recursive: true})

// Two stocks with their own suspensions; the last week and month still run.
const span = {from: '2025-11-24', to: '2026-02-11', since: '2025-01-01', future: 323, holidays: ['2026-01-01', '2026-01-19', '2026-01-20'], step: 1}
const chart = market({...span, noise: 11, missing: 0.002, suspended: ['2026-01-14', '2026-01-23', '2026-01-26']})
const others = {
  'TWSE:2317': market({...span, symbol: 'TWSE:2317', price: 200, noise: 23, suspended: ['2026-01-08', '2026-02-02']}),
  'TPEX:6488': market({...span, symbol: 'TPEX:6488', price: 500, noise: 37}),
}
const data = events()
const setsOf = (chart, charts, name = '') => {
  const answer = answers(chart, others, data)
  return charts.map(c => ({name: `${name}${c.tf}:${c.count}`, bars: chart.chart(c.tf, c.count), market: chart.at(c.tf), answer}))
}
const ORDERS = [
  {name: 'stock ', noise: 5, price: 100, tick: 0.5, info: {mintick: 0.5, minmove: 5, pricescale: 10}},
  {name: 'cheap ', noise: 71, price: 23, tick: 0.05, missing: 0.02, info: {mintick: 0.05, minmove: 5, pricescale: 100, mincontract: 1000}},
  {name: 'dollar ', noise: 13, price: 60, tick: 0.01, info: {mintick: 0.01, minmove: 1, pricescale: 100, currency: 'USD', country: 'US', mincontract: 0.01}},
  {name: 'future ', noise: 29, price: 900, tick: 1, info: {type: 'futures', pointvalue: 50}},
]
const sets = !orders ? setsOf(chart, charts)
  : ORDERS.flatMap(({name, ...o}, i) => setsOf(market({...span, suspended: ['2026-01-14', '2026-01-23'], days: true, ...o}), [{tf: '1D', count: 50}, {tf: ['60', '30', '60', '10'][i], count: 90}], name))
/** The charts of a script: with --orders two in turn, a daily and a shorter one. */
const setsFor = i => !orders || files.length && !turn ? sets : [sets[i % 4 * 2], sets[Math.floor(i / 4 + i + 1) % 4 * 2 + 1]]

// Both engines think it is the evening of the last day.
const now = Date.parse('2026-02-11T18:00:00+08:00')

const LOOP_TOO_LONG = 'Loop is too long (> 500 ms)'
const start_engines = () => ({
  js: new Oracle({engine: 'js', runtime, raw: true, screen: true, strategy: true, now}),
  rust: new Oracle({engine: 'rust', rustHost, raw: true, timing: true, screen: true, strategy: true, rows, now}),
  kept: new Oracle({engine: 'rust', rustHost, rustArgs: ['--keep-calls'], raw: true, screen: true, strategy: true, rows, now}),
})
const close = e => { e.js.close(); e.rust.close(); e.kept.close() }

/**
 * The reads as a set: Rust reads a dataset once (decision D3). The details of
 * a symbol and the years of the calendar are left out: the JavaScript worker
 * keeps them from run to run. With --recycle 1 every script gets a new worker
 * and they count too. The reads of data (`events`, `seed`) are compared one by
 * one, in their order.
 */
const readSet = run => [...new Set(run.reads.filter(([resource]) => !DATA.includes(resource) && (recycle === 1 || !['symbol', 'calendar'].includes(resource))).map(([resource, ...a]) => JSON.stringify([resource, ...a.map(x => x && typeof x === 'object'
  ? Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).sort()) : x)])))].sort()

const DATA = ['events', 'seed']
/** `[kind, symbol, field, undefined]` of the JavaScript engine has no fourth. */
const dataReads = run => run.reads.filter(([resource]) => DATA.includes(resource)).map(r => JSON.stringify(r.filter(x => x !== undefined)))

function compare(js, rust, bars) {
  const result = compareRuns(js, rust, bars)
  if (result.status !== 'same') return result
  const a = readSet(js), b = readSet(rust)
  // A year the calendar does not have: the JavaScript engine finds out on its
  // second pass, when the first has read everything else (§M7.4).
  if (js.error?.includes('缺少已確認的交易日曆') && b.every(x => a.includes(x))) return result
  if (a.join('\n') !== b.join('\n')) return {status: 'different', detail: {kind: 'reads', js: a.filter(x => !b.includes(x)), rust: b.filter(x => !a.includes(x))}}
  const [x, y] = [js, rust].map(run => dataReads(run).join('\n'))
  if (x !== y) return {status: 'different', detail: {kind: 'data reads', js: x, rust: y}}
  return result
}

const tally = Object.fromEntries(sets.map(s => [s.name, {scripts: 0, same: 0, sameError: 0, unsupported: 0, different: 0, notComparable: 0, keptDifferent: 0, jsMs: 0, rustMs: 0, rustRunUs: 0}]))
const reasons = new Map(), errors = new Map(), differences = []
let engines = start_engines(), runs = 0
const started = Date.now()
const indexes = files.length ? files.map((_, i) => i) : only !== undefined ? [+only] : Array.from({length: count}, (_, i) => start + i)
for (const i of indexes) {
  const source = files.length ? readFileSync(files[i], 'utf8') : generateScript(random(seed * 100003 + i), i)
  if (only !== undefined) console.log(source)
  for (const set of setsFor(i)) {
    if (runs++ && runs % recycle === 0) { close(engines); engines = start_engines() }
    const options = {answer: set.answer, timeout: 180_000, requestLimit}
    let js = await engines.js.run(source, set.bars, set.market, options)
    // A worker that ran out of memory after many runs: once more, all anew.
    if (/Pine 引擎意外結束/.test(js.error ?? '')) {
      close(engines)
      engines = start_engines()
      js = await engines.js.run(source, set.bars, set.market, options)
    }
    // The worker keeps the datasets and the calendar it has read, and with them
    // runs a script fewer times: the next one gets another.
    if (js.reads.some(([resource]) => resource === 'calendar' || DATA.includes(resource))) { engines.js.close(); engines.js = new Oracle({engine: 'js', runtime, raw: true, screen: true, strategy: true, now}) }
    const [rust, kept] = await Promise.all([engines.rust, engines.kept].map(e => e.run(source, set.bars, set.market, options)))
    const t = tally[set.name]
    t.scripts++; t.jsMs += js.ms; t.rustMs += rust.ms; t.rustRunUs += rust.timing?.run ?? 0
    const note = (kind, detail) => {
      differences.push({index: files.length ? files[i] : i, chart: set.name, kind, detail})
      if (out) writeFileSync(path.join(out, `${kind}-${files.length ? path.basename(files[i]) : i}-${set.name.replace(':', '_')}.pine`), source + '\n// ' + JSON.stringify(detail) + '\n')
    }
    // One that still computes would answer the next script.
    if (rust.timeout || kept.timeout) { close(engines); engines = start_engines() }
    // Half a second is another number of steps in each engine; a loop that
    // never ends is the same error.
    if (js.error === LOOP_TOO_LONG && rust.error !== LOOP_TOO_LONG || js.timeout) { t.notComparable++; continue }
    const result = compare(js, rust, set.bars)
    // The option changes no value, no error text and no read.
    const twice = compare(rust, kept, set.bars)
    if (twice.status === 'different' || (twice.status === 'unsupported') !== (result.status === 'unsupported')) { t.keptDifferent++; note('kept', twice.detail) }
    if (result.status === 'unsupported') {
      t.unsupported++
      const reason = result.detail.replace(/ at -?\d+:-?\d+$/, '')
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
    } else if (result.status === 'different') { t.different++; note('diff', result.detail) }
    else if (result.error) {
      t.sameError++
      const reason = result.error.replace(/第 \d+ 行，第 \d+ 欄：/, '').replace(/\d+/g, 'N').slice(0, 160)
      errors.set(reason, (errors.get(reason) ?? 0) + 1)
    } else t.same++
    if (rust.fatal || kept.fatal) { close(engines); engines = start_engines() }
    if (verbose || files.length) {
      console.log(`${result.status.padEnd(11)} ${files.length ? path.basename(files[i]) : i} ${set.name}  js ${js.ms.toFixed(1)} ms  rust ${rust.ms.toFixed(1)} ms${result.detail ? '\n    ' + JSON.stringify(result.detail) : ''}${result.error ? '\n    error: ' + result.error : ''}`)
      if (verbose) for (const p of js.raw ?? []) console.log(`    ${p.key}: ${p.data.map(d => typeof d[1] === 'number' ? +d[1].toFixed(4) : d[1]).join(' ')}`.slice(0, 400))
    }
  }
  const done = indexes.indexOf(i) + 1
  if (done % 100 === 0) process.stderr.write(`[${done}/${indexes.length}] ${((Date.now() - started) / 1000).toFixed(0)} s  ${sets.map(s => { const t = tally[s.name]; return `${s.name}: ${t.same}+${t.sameError}/${t.different}d/${t.keptDifferent}k/${t.unsupported}u/${t.notComparable}n` }).join('  ')}\n`)
}
close(engines)
const byCount = m => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]))
const summary = {count: indexes.length, start, seed, generator: files.length ? undefined : generator, rustHost, runtime, seconds: (Date.now() - started) / 1000,
  charts: tally, unsupported: byCount(reasons), sameErrors: byCount(errors), differences: differences.slice(0, 100)}
console.log(JSON.stringify(summary, null, 2))
if (out) writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
process.exitCode = differences.length ? 1 : 0
