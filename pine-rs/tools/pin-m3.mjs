// SPDX-License-Identifier: AGPL-3.0-only
//
// Pins what the JavaScript engine (as the server runs it) gives for the
// snippets with request.security() of a case file, with the reads and their
// answers, for the Rust tests to replay (pine-host/tests/m3a.rs). The format
// of a case file is that of pin-cases.mjs. The market is market.cjs's, its bars
// as columns (columns.cjs); the chart is the last 12 days of 2330.
//
//   node pine-rs/tools/pin-m3.mjs pine-rs/pine-host/tests/m3a-cases.txt
//     → pine-rs/pine-host/tests/m3a-cases.json
import {readFileSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')
const {toColumns} = require('./columns.cjs')
const {serverRuntimePath} = require('./server-runtime.cjs')

const span = {from: '2026-01-05', to: '2026-02-11', holidays: ['2026-01-19', '2026-01-20'], step: 5}
const chart = market({...span, noise: 11, missing: 0.01, suspended: ['2026-01-14', '2026-02-02']})
const other = market({...span, symbol: 'TWSE:2317', price: 200, noise: 23, suspended: ['2026-01-29', '2026-02-03']})
const given = answers(chart, {'TWSE:2317': other}), pinned = {}
const bars = chart.chart('1D', 12)
const file = process.argv[2]
const text = v => v === undefined ? 'undefined' : Object.is(v, -0) ? '-0' : typeof v === 'string' ? JSON.stringify(v) : String(v)
const js = new Oracle({engine: 'js', runtime: await serverRuntimePath(), raw: true})
const answer = (resource, args) => {
  const r = given(resource, args), key = [resource, ...args.slice(0, 2).filter(a => typeof a === 'string')].join(' ')
  pinned[key] = r.error ? r : {value: resource === 'bars' ? toColumns(r.value) : r.value}
  return r
}
const cases = []
for (const block of readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split(/^=====\n/m)) {
  const name = /^\/\/ (.*)\n/.exec(block)?.[1] ?? ''
  const source = '//@version=6\nindicator("t", overlay = true)\n' + block.replace(/^\/\/ .*\n/, '')
  const r = await js.run(source, bars, chart.at('1D'), {answer})
  const plots = (r.raw ?? []).filter(p => !p.key.startsWith('__')).map(p => [p.key, p.data.map(d => text(d[1])).join('|')])
  cases.push({name, source, ...r.error ? {error: r.error} : {plots}, ...r.logs.length ? {logs: r.logs.map(l => l.level + ' ' + l.text)} : {},
    reads: [...new Set(r.reads.filter(([kind]) => kind === 'bars').map(a => JSON.stringify(a)))].sort()})
}
js.close()
writeFileSync(file.replace(/\.txt$/, '.json'), JSON.stringify({bars: toColumns(bars), market: chart.at('1D'), answers: pinned, cases}, null, 1) + '\n')
console.log(cases.length + ' 個案例')
