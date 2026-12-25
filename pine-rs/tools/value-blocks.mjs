// SPDX-License-Identifier: AGPL-3.0-only
//
// testdata/pine-tv-taiwan-value-blocks-20261226.json: what TradingView did with
// blocks that give a value, the first value of a `var` and the past in functions and
// branches. Its pairs of plots must be the same on every bar here too, its last
// values the same as on its own bars (they do not depend on prices), its compiler
// errors the same with their places.
//
//   node pine-rs/tools/value-blocks.mjs [--rust-host <exe>] [--js [server|<file>]]
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {defaultRustHost, root, runtimeOption} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs'), {market, answers} = require('./market.cjs'), {events} = require('./events.cjs')

const args = process.argv.slice(2), at = args.indexOf('--rust-host'), js = args.indexOf('--js')
const seen = JSON.parse(readFileSync(path.join(root, 'testdata', 'pine-tv-taiwan-value-blocks-20261226.json'), 'utf8'))
const prices = market({from: '2026-01-05', to: '2026-04-30', noise: 5}), answer = answers(prices, {}, events()), chart = prices.chart('1D', 40)
const engine = js >= 0 ? new Oracle({engine: 'js', runtime: await runtimeOption(args[js + 1] ?? 'server'), raw: true})
  : new Oracle({engine: 'rust', rustHost: at >= 0 ? path.resolve(args[at + 1]) : defaultRustHost, raw: true})
const none = x => x == null || Number.isNaN(x)
const same = (x, y) => none(x) && none(y) || x === y || typeof x === 'number' && typeof y === 'number' && Math.abs(x - y) < 1e-6
const run = source => engine.run(source, chart, prices.at('1D'), {answer})
const plots = r => (r.raw ?? []).filter(p => !p.key.startsWith('__')).map(p => p.data.map(x => x[1]))
let failures = 0
const no = (...what) => { failures++; console.log('✗', ...what) }

for (const {name, source} of seen.pairs) {
  const r = await run(source)
  if (r.error) { no(name, r.error); continue }
  const [a, b] = plots(r), i = a.findIndex((x, i) => !same(x, b[i]))
  if (i >= 0) no(name, `bar ${i}: ${a[i]} and ${b[i]}`)
}
// The Rust engine takes version 6 alone.
const taken = source => js >= 0 || /^\/\/@version=6/m.test(source)
for (const {name, source, last} of seen.values.filter(v => taken(v.source))) {
  const r = await run(source)
  if (r.error) { no(name, r.error); continue }
  const got = plots(r).map(p => p.at(-1))
  if (got.length !== last.length || !got.every((x, i) => same(x, last[i]))) no(name, `${got.join(' ')}, on TradingView ${last.join(' ')}`)
}
for (const {name, source, tradingview: {error, at: place}} of seen.cases) {
  const given = (await run(source)).error ?? '', here = /第 (\d+) 行，第 (\d+) 欄/.exec(given)
  if (error ? !given.includes(error) : given) no(name, `${error ?? 'runs'} on TradingView: ${given || 'runs'}`)
  else if (error && place && `${here?.[1]}:${here?.[2]}` !== place) no(name, `at ${here?.[1]}:${here?.[2]}, on TradingView ${place}`)
}
console.log(`${seen.pairs.length} pairs, ${seen.values.filter(v => taken(v.source)).length} of ${seen.values.length} last values, ${seen.cases.length} errors: ${failures} different`)
engine.close()
process.exitCode = failures ? 1 : 0
