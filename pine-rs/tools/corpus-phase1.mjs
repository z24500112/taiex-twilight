// SPDX-License-Identifier: AGPL-3.0-only
//
// The v6 scripts of testdata/*.pine through both engines (DESIGN.md §3,
// corpus (b)): each script the Rust front end supports runs on the bars of
// its own TradingView captures (the testdata/*.json indexes that name it as
// their program), or, without one, on synthetic bars and on the bars of the
// math probe's capture; diff-run.mjs compares the results.
//
//   node pine-rs/tools/corpus-phase1.mjs [--rust-host <exe>] [--out <dir>] [--only <regex>] [--runtime plain|server|<file>]
import {readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {captureBars, comparePrepare, weekdayCalendar, compareRuns, defaultRustHost, engines, root, runtimeOption, syntheticBars, UNSUPPORTED} from './diff-run.mjs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const out = option('--out')
const only = option('--only') ? new RegExp(option('--only')) : undefined
const testdata = path.join(root, 'testdata')
const LOOP_TOO_LONG = 'Loop is too long (> 500 ms)'

// openpinescript's detectVersion.
const versionOf = source => { const m = source.match(/^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im); return m ? +m[1] : null }

// program → capture files, from the probe indexes.
const capturesOf = new Map()
for (const file of readdirSync(testdata)) {
  if (!file.endsWith('.json')) continue
  let index
  try { index = JSON.parse(readFileSync(path.join(testdata, file), 'utf8')) } catch { continue }
  if (typeof index?.program !== 'string' || !Array.isArray(index.captures)) continue
  for (const c of index.captures) {
    if (typeof c?.file !== 'string' || !existsSync(path.join(testdata, c.file))) continue
    if (!capturesOf.has(index.program)) capturesOf.set(index.program, new Set())
    capturesOf.get(index.program).add(c.file)
  }
}

const scripts = readdirSync(testdata).filter(f => f.endsWith('.pine') && (!only || only.test(f))).sort()
const v6 = scripts.filter(f => versionOf(readFileSync(path.join(testdata, f), 'utf8').replaceAll('\r\n', '\n')) === 6)
const synthetic = syntheticBars(500, 11)
const mathCapture = captureBars(path.join(testdata, 'pine-tv-taiwan-v6-math-20261203-1D.json.gz')).bars
const barCache = new Map()
const barsOf = file => {
  if (!barCache.has(file)) barCache.set(file, captureBars(path.join(testdata, file))?.bars)
  return barCache.get(file)
}

const answer = weekdayCalendar()
const pair = engines({now: Date.parse('2026-12-10T18:00:00+08:00'), rustHost, strategy: true, runtime: await runtimeOption(option('--runtime'))})
const reasons = new Map()
const results = []
let supported = 0, identical = 0, different = 0, notComparable = 0, jsOnlyError = 0
const started = Date.now()
for (const file of v6) {
  const source = readFileSync(path.join(testdata, file), 'utf8')
  // The Rust front end decides first, on a few bars.
  const probe = await pair.rust.run(source, synthetic.slice(0, 3), defaultMarket)
  if (probe.error?.startsWith(UNSUPPORTED)) {
    const reason = probe.error.slice(UNSUPPORTED.length).replace(/ at -?\d+:-?\d+$/, '').replace(/"[^"]*"/g, '"…"')
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
    continue
  }
  supported++
  const own = [...(capturesOf.get(file) ?? [])].map(f => ({name: f, bars: barsOf(f)})).filter(c => c.bars)
  const sets = own.length ? own : [{name: 'synthetic:500:11', bars: synthetic}, {name: 'math capture', bars: mathCapture}]
  const entry = {file, runs: []}
  for (const set of sets) {
    const js = await pair.js.run(source, set.bars, defaultMarket, {timeout: 300_000, answer})
    // The JavaScript engine's clock ends a long loop (DESIGN.md §5.1): not comparable.
    if (js.error?.includes(LOOP_TOO_LONG)) { entry.runs.push({bars: set.name, count: set.bars.length, status: 'not-comparable', error: js.error, jsMs: +js.ms.toFixed(1), rustMs: 0}); continue }
    const rust = await pair.rust.run(source, set.bars, defaultMarket, {timeout: 300_000, answer})
    const result = compareRuns(js, rust, set.bars)
    entry.runs.push({bars: set.name, count: set.bars.length, status: result.status, error: result.error, detail: result.detail, jsMs: +js.ms.toFixed(1), rustMs: +rust.ms.toFixed(1)})
  }
  const prepared = comparePrepare(await pair.js.prepare(source), await pair.rust.prepare(source))
  entry.runs.push({bars: 'prepare', count: 0, status: prepared.status, detail: prepared.detail, jsMs: 0, rustMs: 0})
  const statuses = entry.runs.map(r => r.status)
  entry.status = statuses.every(s => s === 'same') ? 'same' : statuses.some(s => s === 'different') ? 'different' : 'not-comparable'
  if (entry.status === 'not-comparable') notComparable++
  else if (entry.status === 'same') identical++
  else different++
  results.push(entry)
  console.log(`${entry.status.padEnd(9)} ${file}  ${entry.runs.map(r => `${r.bars}(${r.count}): ${r.status}${r.error ? ' [error: ' + r.error.slice(0, 80) + ']' : ''}${r.detail ? ' ' + JSON.stringify(r.detail).slice(0, 300) : ''}`).join('; ')}`)
}
pair.close()
const summary = {scripts: scripts.length, v6: v6.length, supported, identical, different, notComparable, jsOnlyError,
  seconds: (Date.now() - started) / 1000,
  unsupported: Object.fromEntries([...reasons].sort((a, b) => b[1] - a[1])), results}
console.log(JSON.stringify({...summary, results: undefined}, null, 2))
if (out) { mkdirSync(out, {recursive: true}); writeFileSync(path.join(out, 'corpus-summary.json'), JSON.stringify(summary, null, 2)) }
process.exitCode = different ? 1 : 0
