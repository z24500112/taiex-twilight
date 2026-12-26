// SPDX-License-Identifier: AGPL-3.0-only
//
// Generated phase-2/3 scripts × bar sets through both engines (DESIGN.md
// §3, phases 2 and 3 verification): every script of gen-phase23.mjs (or of
// --generator gen-phase1.mjs) runs on each bar set in the JavaScript engine
// and the Rust pine-host, and diff-run.mjs compares the raw plots, the model
// and the errors. A JavaScript loop over its 500 ms limit is "not
// comparable" (DESIGN.md §5.1), not a difference.
//
//   node pine-rs/tools/fuzz-phase23.mjs [--count 3000] [--seed 1] [--rust-host <exe>]
//        [--generator gen-phase23.mjs] [--start 0]
//        [--bars edge:400,synthetic:400:3,capture:testdata/pine-tv-taiwan-v6-math-20261203-1D.json.gz]
//        [--out <dir>] [--js-twice <n>] [--recycle 400] [--trace] [--runtime plain|server|<file>]
//
// --trace also compares the L2 traces (every global variable after every
// bar, engine-oracle.cjs) of the runs whose outputs are the same.
//
// --out keeps each differing script (and a summary.json); --js-twice runs the
// first n scripts a second time in a fresh JavaScript engine and checks the
// two JavaScript results are identical (DESIGN.md §3 phase 0).
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {barsFromSpec, comparePrepare, compareRuns, compareTraces, defaultRustHost, engines, random, root, runtimeOption} from './diff-run.mjs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {Oracle, defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const count = +option('--count', 3000)
const seed = +option('--seed', 1)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const runtime = await runtimeOption(option('--runtime'))
const specs = option('--bars', 'edge:400,synthetic:400:3,capture:' + path.join(root, 'testdata', 'pine-tv-taiwan-v6-math-20261203-1D.json.gz')).split(',')
const out = option('--out')
const jsTwice = +option('--js-twice', 0)
const recycle = +option('--recycle', 400)
const start = +option('--start', 0)
const trace = args.includes('--trace')
const {generateScript} = await import('./' + option('--generator', 'gen-phase23.mjs'))
const LOOP_TOO_LONG = 'Loop is too long (> 500 ms)'
if (out) mkdirSync(out, {recursive: true})

const sets = specs.map(spec => ({spec: spec.length > 60 ? spec.split(/[\\/]/).at(-1) : spec, bars: barsFromSpec(spec)}))
const tally = Object.fromEntries(sets.map(s => [s.spec, {scripts: 0, same: 0, sameError: 0, unsupported: 0, different: 0, notComparable: 0, traced: 0, traceDifferent: 0, jsMs: 0, rustMs: 0, rustRunUs: 0}]))
const unsupportedReasons = new Map()
const sameErrors = new Map()
const differences = []
let pair = engines({rustHost, runtime, trace})
let runs = 0
const started = Date.now()
let jsTwiceChecked = 0, jsTwiceDifferent = 0

const prepares = {same: 0, unsupported: 0, different: 0}
for (let i = start; i < start + count; i++) {
  const source = generateScript(random(seed * 100003 + i), i)
  const prepared = comparePrepare(await pair.js.prepare(source), await pair.rust.prepare(source))
  prepares[prepared.status]++
  if (prepared.status === 'different') differences.push({index: i, bars: 'prepare', detail: prepared.detail})
  for (const set of sets) {
    if (runs > 0 && runs % recycle === 0) { pair.close(); pair = engines({rustHost, runtime, trace}) }
    runs++
    let js = await pair.js.run(source, set.bars, defaultMarket)
    let rust = await pair.rust.run(source, set.bars, defaultMarket)
    // A worker that ran out of memory after many runs: once more, both anew.
    const died = run => /Pine 引擎意外結束/.test(run.error ?? '')
    if (died(js)) {
      pair.close()
      pair = engines({rustHost, runtime, trace})
      js = await pair.js.run(source, set.bars, defaultMarket)
      rust = await pair.rust.run(source, set.bars, defaultMarket)
    }
    let result = compareRuns(js, rust, set.bars)
    // A JavaScript loop time-out (or a run time-out) cannot be compared,
    // nor a Rust output line too long for Node to read (node-engine.cjs).
    if (js.error === LOOP_TOO_LONG || js.timeout || died(js)) result = {status: 'not-comparable', detail: js.error}
    if (died(js)) { pair.close(); pair = engines({rustHost, runtime, trace}) }
    if (rust.fatal && /超過 Node 能處理的長度/.test(rust.error ?? '')) {
      result = {status: 'not-comparable', detail: rust.error}
      pair.close()
      pair = engines({rustHost, runtime, trace})
    }
    const t = tally[set.spec]
    t.scripts++
    t.jsMs += js.ms
    t.rustMs += rust.ms
    t.rustRunUs += rust.timing?.run ?? 0
    if (result.status === 'not-comparable') t.notComparable++
    else if (result.status === 'unsupported') {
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
    else {
      t.same++
      if (trace) {
        t.traced++
        const d = compareTraces(js.trace, rust.trace, source)
        if (d) {
          t.traceDifferent++
          differences.push({index: i, bars: set.spec, detail: {kind: 'trace', ...d}})
          if (out) writeFileSync(path.join(out, `trace-${i}-${set.spec.replace(/[^\w.-]+/g, '_')}.pine`), source + '\n// ' + JSON.stringify(d) + '\n')
        }
      }
    }
    if (jsTwice && i < jsTwice && set === sets[0]) {
      const fresh = new Oracle({engine: 'js', runtime, raw: true})
      const again = await fresh.run(source, set.bars, defaultMarket)
      fresh.close()
      jsTwiceChecked++
      const twice = compareRuns(js, again, set.bars)
      if (twice.status !== 'same') { jsTwiceDifferent++; console.log(`js twice differs on script ${i}: ${JSON.stringify(twice.detail)}`) }
    }
  }
  if ((i + 1 - start) % 100 === 0) {
    const summary = sets.map(s => `${s.spec}: ${tally[s.spec].same}+${tally[s.spec].sameError}/${tally[s.spec].different}d/${tally[s.spec].unsupported}u/${tally[s.spec].notComparable}n`).join('  ')
    process.stderr.write(`[${i + 1 - start}/${count}] ${((Date.now() - started) / 1000).toFixed(0)} s  ${summary}\n`)
  }
}
pair.close()

const summary = {count, start, seed, rustHost, runtime, seconds: (Date.now() - started) / 1000, sets: tally, prepare: prepares,
  jsTwice: jsTwice ? {checked: jsTwiceChecked, different: jsTwiceDifferent} : undefined,
  unsupported: Object.fromEntries([...unsupportedReasons].sort((a, b) => b[1] - a[1])),
  sameErrors: Object.fromEntries([...sameErrors].sort((a, b) => b[1] - a[1])), differences: differences.slice(0, 200)}
console.log(JSON.stringify(summary, null, 2))
if (out) writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
process.exitCode = differences.length ? 1 : 0
