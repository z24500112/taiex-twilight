// SPDX-License-Identifier: AGPL-3.0-only
//
// Generated phase-1 scripts × bar sets through both engines (DESIGN.md §3,
// phase 1 verification): every script of gen-phase1.mjs runs on each bar
// set in the JavaScript engine and the Rust pine-host, and diff-run.mjs
// compares the raw plots, the model and the errors.
//
//   node pine-rs/tools/fuzz-phase1.mjs [--count 3000] [--seed 1] [--rust-host <exe>]
//        [--bars edge:400,synthetic:400:3,capture:testdata/pine-tv-taiwan-v6-math-20261203-1D.json.gz]
//        [--out <dir>] [--js-twice <n>] [--recycle 400]
//
// --out keeps each differing script (and a summary.json); --js-twice runs the
// first n scripts a second time in a fresh JavaScript engine and checks the
// two JavaScript results are identical (DESIGN.md §3 phase 0).
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {generateScript} from './gen-phase1.mjs'
import {barsFromSpec, comparePrepare, compareRuns, defaultRustHost, engines, random, root} from './diff-run.mjs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {Oracle, defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const count = +option('--count', 3000)
const seed = +option('--seed', 1)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const specs = option('--bars', 'edge:400,synthetic:400:3,capture:' + path.join(root, 'testdata', 'pine-tv-taiwan-v6-math-20261203-1D.json.gz')).split(',')
const out = option('--out')
const jsTwice = +option('--js-twice', 0)
const recycle = +option('--recycle', 400)
if (out) mkdirSync(out, {recursive: true})

const sets = specs.map(spec => ({spec: spec.length > 60 ? spec.split(/[\\/]/).at(-1) : spec, bars: barsFromSpec(spec)}))
const tally = Object.fromEntries(sets.map(s => [s.spec, {scripts: 0, same: 0, sameError: 0, unsupported: 0, different: 0, jsMs: 0, rustMs: 0, rustRunUs: 0}]))
const unsupportedReasons = new Map()
const sameErrors = new Map()
const differences = []
let pair = engines({rustHost})
let runs = 0
const started = Date.now()
let jsTwiceChecked = 0, jsTwiceDifferent = 0

const prepares = {same: 0, unsupported: 0, different: 0}
for (let i = 0; i < count; i++) {
  const source = generateScript(random(seed * 100003 + i), i)
  const prepared = comparePrepare(await pair.js.prepare(source), await pair.rust.prepare(source))
  prepares[prepared.status]++
  if (prepared.status === 'different') differences.push({index: i, bars: 'prepare', detail: prepared.detail})
  for (const set of sets) {
    if (runs > 0 && runs % recycle === 0) { pair.close(); pair = engines({rustHost}) }
    runs++
    const js = await pair.js.run(source, set.bars, defaultMarket)
    const rust = await pair.rust.run(source, set.bars, defaultMarket)
    const result = compareRuns(js, rust, set.bars)
    const t = tally[set.spec]
    t.scripts++
    t.jsMs += js.ms
    t.rustMs += rust.ms
    t.rustRunUs += rust.timing?.run ?? 0
    if (result.status === 'unsupported') {
      t.unsupported++
      const reason = result.detail.replace(/ at \d+:\d+$/, '')
      unsupportedReasons.set(reason, (unsupportedReasons.get(reason) ?? 0) + 1)
    } else if (result.status === 'different') {
      t.different++
      differences.push({index: i, bars: set.spec, detail: result.detail})
      if (out) writeFileSync(path.join(out, `diff-${i}-${set.spec.replace(/[^\w.-]+/g, '_')}.pine`), source + '\n// ' + JSON.stringify(result.detail) + '\n')
    } else if (result.error) {
      t.sameError++
      const reason = result.error.replace(/第 \d+ 行，第 \d+ 欄：/, '').replace(/\d+/g, 'N').slice(0, 160)
      sameErrors.set(reason, (sameErrors.get(reason) ?? 0) + 1)
    }
    else t.same++
    if (jsTwice && i < jsTwice && set === sets[0]) {
      const fresh = new Oracle({engine: 'js', raw: true})
      const again = await fresh.run(source, set.bars, defaultMarket)
      fresh.close()
      jsTwiceChecked++
      const twice = compareRuns(js, again, set.bars)
      if (twice.status !== 'same') { jsTwiceDifferent++; console.log(`js twice differs on script ${i}: ${JSON.stringify(twice.detail)}`) }
    }
  }
  if ((i + 1) % 100 === 0) {
    const summary = sets.map(s => `${s.spec}: ${tally[s.spec].same}+${tally[s.spec].sameError}/${tally[s.spec].different}d/${tally[s.spec].unsupported}u`).join('  ')
    process.stderr.write(`[${i + 1}/${count}] ${((Date.now() - started) / 1000).toFixed(0)} s  ${summary}\n`)
  }
}
pair.close()

const summary = {count, seed, rustHost, seconds: (Date.now() - started) / 1000, sets: tally, prepare: prepares,
  jsTwice: jsTwice ? {checked: jsTwiceChecked, different: jsTwiceDifferent} : undefined,
  unsupported: Object.fromEntries([...unsupportedReasons].sort((a, b) => b[1] - a[1])),
  sameErrors: Object.fromEntries([...sameErrors].sort((a, b) => b[1] - a[1])), differences: differences.slice(0, 200)}
console.log(JSON.stringify(summary, null, 2))
if (out) writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
process.exitCode = differences.length ? 1 : 0
