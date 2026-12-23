// SPDX-License-Identifier: AGPL-3.0-only
//
// L3 schedule check (DESIGN.md §3): for generated phase-1 scripts, the
// built-in calls the transpiled JavaScript hoists (`const temp_N = ns.f(...)`,
// in order) against the Rust IR's hoisted steps. Every declared variable is
// plotted, so that no hoisted statement is removed as unused code by the
// JavaScript engine (the Rust engine does not remove unused code yet).
//
//   node pine-rs/tools/schedule-phase1.mjs [--count 300] [--seed 9] [--rust-host <exe>]
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import path from 'node:path'
import {createRequire} from 'node:module'
import {generateScript} from './gen-phase1.mjs'
import {defaultRustHost, random, syntheticBars} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle, defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const count = +option('--count', 300)
const seed = +option('--seed', 9)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))

const child = spawn(rustHost, [], {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true})
const waiting = new Map()
createInterface({input: child.stdout}).on('line', line => {
  const m = JSON.parse(line)
  if (m.kind === 'reply') { waiting.get(m.id)?.(m); waiting.delete(m.id) }
})
let next = 0
const rustIr = source => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); child.stdin.write(JSON.stringify({kind: '__ir', id, source}) + '\n') })

const js = new Oracle({engine: 'js', dump: true})
const bars = syntheticBars(3, 1)
const jsName = name => name === 'na.any' ? 'na' : name === 'plot.any' ? 'plot' : name
let compared = 0, same = 0, skipped = 0
for (let i = 0; i < count; i++) {
  let source = generateScript(random(seed * 7919 + i), i)
  const names = [...source.matchAll(/^(?:(?:series )?\w+ )?(v\d+) = /gm)].map(m => m[1])
  source += [...new Set(names)].map(n => `plot(${n})`).join('\n') + '\n'
  const rust = await rustIr(source)
  if (rust.error) { skipped++; continue }
  const run = await js.run(source, bars, defaultMarket)
  if (run.error || !run.code.length) { skipped++; continue }
  const code = run.code.at(-1)
  const hoisted = [...code.matchAll(/const temp_\d+ = ([\w$.]+)\(/g)].map(m => jsName(m[1]))
  compared++
  const a = hoisted.join(' '), b = rust.value.hoisted.join(' ')
  if (a === b) same++
  else {
    console.log(`script ${i} differs\n  js:   ${a}\n  rust: ${b}\n${source}`)
    if (compared - same >= 5) break
  }
}
js.close()
child.stdin.end()
console.log(JSON.stringify({count, compared, same, different: compared - same, skipped}))
process.exitCode = compared === same ? 0 : 1
