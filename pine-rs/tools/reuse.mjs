// SPDX-License-Identifier: AGPL-3.0-only
//
// One pine-host for stock after stock (it keeps the compiled script, §2.12.6)
// against a new process for each: every script runs on a stock, on another, on
// a third timeframe of the first and on the first again. The answers must be the
// same to the last character: the plots, the model, the logs, the errors, the
// screener view, the reads in their order.
//
//   node pine-rs/tools/reuse.mjs [--rust-host <exe>] <source>...
//     gen:<generator>:<seed>:<count>   scripts of gen-<generator>.mjs
//     cases:<file>                     a case file of pine-host/tests
//     dir:<directory>                  the .pine files of a directory
//     corpus:<part>:<of>               the v6 scripts of testdata/
import {readdirSync, readFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {defaultRustHost, random} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs'), {market, answers} = require('./market.cjs'), {events} = require('./events.cjs')

const args = process.argv.slice(2), at = args.indexOf('--rust-host')
const rustHost = path.resolve(at < 0 ? defaultRustHost : args.splice(at, 2)[1])
const root = path.resolve(import.meta.dirname, '..', '..'), now = Date.parse('2026-02-11T18:00:00+08:00')
const span = {from: '2026-01-05', to: '2026-02-11'}
const one = market({...span, noise: 5}), two = market({...span, symbol: 'TWSE:2317', price: 100, noise: 9, missing: 0.02})
const answer = answers(one, {'TWSE:2317': two, 'TPEX:6488': two}, events())
const stocks = [[one.chart('1D', 20), one.at('1D')], [two.chart('1D', 17), two.at('1D')], [one.chart('60', 40), one.at('60')], [one.chart('1D', 20), one.at('1D')]]

function* scripts(source) {
  const [kind, ...rest] = source.split(':'), arg = rest.join(':')
  const text = b => /^\/\/ ?@version/m.test(b) ? b : '//@version=6\n' + (/^(indicator|strategy|library)\(/m.test(b) ? '' : 'indicator("t")\n') + b
  if (kind === 'cases') for (const b of readFileSync(arg, 'utf8').split('=====\n')) yield [path.basename(arg) + ' ' + b.split('\n')[0], text(b)]
  if (kind === 'dir') for (const f of readdirSync(arg)) yield [f, readFileSync(path.join(arg, f), 'utf8')]
  if (kind === 'corpus') {
    const [part, of] = rest.map(Number), v6 = /^\s*\/\/\s*@version\s*=\s*6\s*$/m
    const all = readdirSync(path.join(root, 'testdata')).filter(f => f.endsWith('.pine')).map(f => [f, readFileSync(path.join(root, 'testdata', f), 'utf8')])
    yield* all.filter(([, s]) => v6.test(s)).filter((_, i) => i % of === part)
  }
}

const shown = r => JSON.stringify([r.error, r.raw, r.model, r.logs, r.screener, r.context, r.reads], (_, v) => typeof v === 'number' && !Number.isFinite(v) ? String(v) : v === undefined ? null : v)
const start = () => new Oracle({engine: 'rust', rustHost, raw: true, screen: true, timing: true, now})
const run = (o, script, [bars, info]) => o.run(script, bars, info, {answer, timeout: 30_000})
let count = 0, runs = 0, different = 0, reused = 0, errors = 0
for (const source of args) {
  const [kind, name, seed, n] = source.split(':')
  const all = kind === 'gen' ? await (async () => { const {generateScript} = await import(`./gen-${name}.mjs`); return Array.from({length: +n}, (_, i) => [`${name} ${seed} ${i}`, generateScript(random(+seed * 100003 + i), i)]) })() : scripts(source)
  for (const [label, script] of all) {
    count++
    let kept = start()
    for (const [i, stock] of stocks.entries()) {
      const fresh = start(), a = await run(kept, script, stock), b = await run(fresh, script, stock)
      fresh.close()
      runs++
      if (/^timeout$|Loop is too long/.test((a.error ?? '') + (b.error ?? ''))) { kept.close(); kept = start(); continue }
      if (shown(a) !== shown(b)) { different++; console.log('different', label, 'run', i, a.error ?? '', '|', b.error ?? '') }
      // As the host of the site does: no process goes on after an error.
      if (b.error !== undefined) { errors++; kept.close(); kept = start() } else if (i && a.timing.compile < b.timing.compile / 2) reused++
    }
    kept.close()
  }
}
console.log(JSON.stringify({scripts: count, runs, errors, reused, different}))
process.exit(different ? 1 : 0)
