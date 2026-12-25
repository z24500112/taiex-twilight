// SPDX-License-Identifier: AGPL-3.0-only
//
// Pins what the JavaScript engine (as the server runs it) gives for the
// snippets with request.security() of a case file, with the reads and their
// answers, for the Rust tests to replay (pine-host/tests/m3a.rs). The format
// of a case file is that of pin-cases.mjs. The market is market.cjs's, its bars
// as columns (columns.cjs); the chart is the last 12 days of 2330.
//
//   node pine-rs/tools/pin-m3.mjs pine-rs/pine-host/tests/m3a-cases.txt [<case file>...]
//     → pine-rs/pine-host/tests/m3a-cases.json
//   node pine-rs/tools/pin-m3.mjs --long pine-rs/pine-host/tests/m3d-cases.txt
//
// --long: the market has the whole years 2025 and 2026 (bars of several weeks
// and months are counted from the year's first), and each read has an answer of
// its own by its range (`ranges`), for the datasets that several read.
//
// A file of M4 (`m4*`) also gets the drawings of the model, each as a text:
// its keys in order, without the numbers the engines give (`…id`).
//
// A file of the requests of data (`m4b*`) is answered with the datasets of
// events.cjs; its reads of them are pinned in their order, each case in a worker
// of its own (it keeps what it has read; of strategies, behind one that read).
//
// A file of strategies (`m5*`) runs on 24 days with limit days and gaps (`days` of
// market.cjs) on ticks of 0.05; the marks of its trades (`trades`) and the
// broker's state after every bar (`broker`, `strategy` of engine-oracle.cjs; not
// for `m5-forms*`, the forms of the calls) are pinned too.
//
// A file of libraries (`m6*`): behind a script come its libraries, each after a
// line `//=== library user/name/version` (libraries.cjs). They are pinned with
// the case (`libraries`), the script alone is its `source`.
//
// Both engines think it is the evening of the last day (`now`).
import {readFileSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import path from 'node:path'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')
const {events} = require('./events.cjs')
const {toColumns} = require('./columns.cjs')
const {splitLibraries} = require('./libraries.cjs')
const {serverRuntimePath} = require('./server-runtime.cjs')

const files = process.argv.slice(2).filter(a => a !== '--long'), ranges = process.argv.includes('--long')
const span = {...ranges ? {since: '2025-01-01', future: 323} : {}, from: '2026-01-05', to: '2026-02-11', holidays: ['2026-01-19', '2026-01-20'], step: 5}
const strategies = files.every(f => path.basename(f).startsWith('m5'))
if (!strategies && files.some(f => path.basename(f).startsWith('m5'))) throw Error('the files of strategies have a market of their own')
const chart = market({...span, noise: 11, missing: 0.01, suspended: ['2026-01-14', '2026-02-02'], ...strategies ? {noise: 4, days: true, tick: 0.05, info: {mintick: 0.05, minmove: 5, pricescale: 100}} : {}})
const other = market({...span, symbol: 'TWSE:2317', price: 200, noise: 23, suspended: ['2026-01-29', '2026-02-03']})
const given = answers(chart, {'TWSE:2317': other}, events())
const DATA = ['events', 'seed']
const bars = chart.chart('1D', strategies ? 24 : 12)
const now = Date.parse('2026-02-11T18:00:00+08:00')
const text = v => v === undefined ? 'undefined' : Object.is(v, -0) ? '-0' : typeof v === 'string' ? JSON.stringify(v) : String(v)
// A drawing as pine-host/tests/m3a.rs writes one.
const drawn = v => v === undefined ? 'undefined' : typeof v === 'string' ? JSON.stringify(v) : v === null || typeof v !== 'object' ? text(v) : Array.isArray(v) ? `[${v.map(drawn).join(',')}]`
  : `{${Object.keys(v).filter(k => !/[iI]d$|^line[12]$/.test(k) && v[k] !== undefined).sort().map(k => `${k}:${drawn(v[k])}`).join(',')}}`
const DRAWN = ['labels', 'lines', 'boxes', 'linefills', 'polylines', 'tables']
const runtime = await serverRuntimePath()
let pinned = {}
const answer = (resource, args) => {
  // A window has bars of its own.
  const window = resource === 'footprints' ? [args[2].limit, args[2].to, args[2].ticksPerRow] : args[2]?.limit !== undefined ? [args[2].limit, args[2].to] : ranges && args[2] ? [args[2].from ?? '', args[2].to] : []
  const r = given(resource, args), key = [resource, ...args.slice(0, DATA.includes(resource) ? 4 : 2).filter(a => typeof a === 'string' || typeof a === 'number'), ...window].join(' ')
  pinned[key] = r.error ? r : {value: resource === 'bars' ? toColumns(r.value) : r.value}
  return r
}
for (const file of files) {
  pinned = {}
  // A worker of its own: it keeps the symbols and the calendar it has read.
  const worker = () => new Oracle({engine: 'js', runtime, raw: true, strategy: strategies, now}), data = /^m(4b|5|6)/.test(path.basename(file))
  let js = worker()
  const cases = []
  for (const block of readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split(/^=====\n/m)) {
    const name = /^\/\/ (.*)\n/.exec(block)?.[1] ?? ''
    const body = block.replace(/^\/\/ .*\n/, '')
    const {source: alone, libraries} = splitLibraries(body)
    const source = '//@version=6\n' + (/^(indicator|strategy|library)\(/m.test(alone) ? '' : strategies ? 'strategy("t")\n' : 'indicator("t", overlay = true)\n') + body
    const r = await js.run(source, bars, chart.at('1D'), {answer})
    const plots = (r.raw ?? []).filter(p => !p.key.startsWith('__')).map(p => [p.key, p.data.map(d => text(d[1])).join('|')])
    const main = splitLibraries(source).source
    cases.push({name, source: main, ...libraries.size ? {libraries: Object.fromEntries(libraries)} : {}, ...r.error ? {error: r.error} : {plots}, ...r.logs.length ? {logs: r.logs.map(l => l.level + ' ' + l.text)} : {},
      .../^m[456]/.test(path.basename(file)) && r.model ? {drawings: DRAWN.flatMap(k => (r.model[k] ?? []).map(d => `${k} ${drawn(d)}`))} : r.model?.tables?.length ? {tables: r.model.tables.map(({id, ...t}) => t)} : {},
      ...r.strategy ? {trades: (r.model.trades ?? []).map(drawn), ...path.basename(file).startsWith('m5-forms') ? {} : {broker: r.strategy.map(drawn)}} : {},
      ...data ? {data: r.reads.filter(([kind]) => DATA.includes(kind)).map(a => a.filter(x => x !== undefined).join(' '))} : {},
      reads: [...new Set(r.reads.filter(([kind]) => kind === 'bars').map(a => JSON.stringify(a)))].sort()})
    if (data && (!strategies || r.reads.length || r.error)) { js.close(); js = worker() }
  }
  writeFileSync(file.replace(/\.txt$/, '.json'), JSON.stringify({now, ...ranges ? {ranges} : {}, bars: toColumns(bars), market: chart.at('1D'), answers: pinned, cases}, null, 1) + '\n')
  console.log(`${path.basename(file)}：${cases.length} 個案例`)
  js.close()
}
