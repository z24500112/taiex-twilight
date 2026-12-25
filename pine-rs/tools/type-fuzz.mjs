// SPDX-License-Identifier: AGPL-3.0-only
//
// The type checks on real scripts (DESIGN.md §3 phase 8): takes the v6
// scripts of testdata/ the Rust engine compiles, or refuses with the
// JavaScript engine's own error, damages the types of each (a literal of
// another type, an argument dropped, doubled or moved, another annotation,
// another operator or name, a history added or taken away, a statement of
// gen-phase8.mjs's wrong ones inserted), and runs both engines on a few
// bars: the same model, or the same error text with the same position. A
// script the Rust engine calls "not supported yet" is counted apart.
//
//   node pine-rs/tools/type-fuzz.mjs [--rust-host <exe>] [--count 5000]
//     [--seed 1] [--bars 8] [--only <regex>] [--out <dir>]
//     [--generator gen-m6.mjs]
//
// --generator: 300 scripts of a generator instead of those of testdata/; with
// gen-m6.mjs the libraries behind a script are damaged as well.
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {compareRuns, defaultRustHost, engines, random, root, syntheticBars, UNSUPPORTED, weekdayCalendar} from './diff-run.mjs'
import {wrongStatement} from './gen-phase8.mjs'
const require = createRequire(import.meta.url)
const {defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const count = +option('--count', 5000), seed = +option('--seed', 1), out = option('--out')
const only = option('--only') ? new RegExp(option('--only')) : undefined
const bars = syntheticBars(+option('--bars', 8), 11)
const testdata = path.join(root, 'testdata')
if (out) mkdirSync(out, {recursive: true})

const versionOf = s => { const m = s.match(/^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im); return m ? +m[1] : null }
const settings = {rustHost, screen: false, timing: false, now: Date.parse('2026-12-10T18:00:00+08:00')}, answer = weekdayCalendar()
let pair = engines(settings)
const run = (engine, source) => engine.run(source, bars, defaultMarket, {timeout: 20_000, answer})

// The scripts both engines understand.
const base = []
const generator = option('--generator')
if (generator) {
  const {generateScript} = await import('./' + generator)
  for (let i = 0; i < 300; i++) {
    const source = generateScript(random(seed * 100003 + i), i)
    if (!(await run(pair.rust, source)).error?.startsWith(UNSUPPORTED)) base.push([`${generator} ${i}`, source])
  }
}
for (const file of generator ? [] : readdirSync(testdata).filter(f => f.endsWith('.pine') && (!only || only.test(f))).sort()) {
  const source = readFileSync(path.join(testdata, file), 'utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  if (versionOf(source) !== 6) continue
  const r = await run(pair.rust, source)
  if (!r.error?.startsWith(UNSUPPORTED)) base.push([file, source])
}
console.error(`${base.length} 支語料可用`)

const TOKEN = /\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[0-9a-fA-F]{6,8}|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|:=|=>|==|!=|<=|>=|[+\-*/%<>=?:,()[\]]|[^\S\n]+|\n|./g
const LITERALS = ['1', '2.5', '"a"', 'true', 'na', 'close', 'color.red', 'bar_index', '-1', '0', '"1D"', 'close > open', 'syminfo.ticker', 'time']
const TYPES = ['int', 'float', 'bool', 'string', 'color']
const OPERATORS = ['+', '-', '*', '/', '%', '>', '<', '==', '!=', '>=', ' and ', ' or ']
const VALUES = {int: ['3', 'bar_index'], float: ['close', '1.5'], bool: ['close > open', 'true'], string: ['"a"', 'syminfo.ticker'], color: ['color.red', '#112233']}

/** The index of the bracket closing the one at `i`, or -1. */
function closing(tokens, i) {
  let depth = 0
  for (let k = i; k < tokens.length; k++) {
    if ('([' .includes(tokens[k]) && tokens[k].length === 1) depth++
    else if (tokens[k] === ')' || tokens[k] === ']') { if (--depth === 0) return k }
  }
  return -1
}

/** The top-level arguments between two brackets: [from, to) token ranges. */
function argumentsOf(tokens, open, close) {
  const parts = []
  let depth = 0, from = open + 1
  for (let k = open + 1; k < close; k++) {
    if (tokens[k] === '(' || tokens[k] === '[') depth++
    else if (tokens[k] === ')' || tokens[k] === ']') depth--
    else if (tokens[k] === ',' && depth === 0) { parts.push([from, k]); from = k + 1 }
  }
  if (from < close) parts.push([from, close])
  return parts
}

function mutate(source, r) {
  const pick = list => list[Math.floor(r() * list.length)]
  const tokens = source.match(TOKEN)
  const is = {
    literal: t => /^["'\d.#]/.test(t) && t !== '.' || t === 'true' || t === 'false',
    name: t => /^[A-Za-z_]/.test(t),
    operator: t => OPERATORS.includes(t) || t === 'and' || t === 'or',
  }
  // Not the version line nor the comments.
  const first = tokens.findIndex(t => /@version/.test(t)) + 1
  const where = test => tokens.map((t, i) => i > first && test(t, i) ? i : -1).filter(i => i >= 0)
  const kinds = [
    () => { const i = pick(where(is.literal)); if (i === undefined) return; tokens[i] = pick(LITERALS) },
    () => { const i = pick(where(is.literal)); if (i === undefined) return; tokens[i] = pick(LITERALS) },
    () => { const i = pick(where(is.operator)); if (i === undefined) return; tokens[i] = ` ${pick(OPERATORS).trim()} ` },
    () => { const i = pick(where((t, k) => TYPES.includes(t) && /^\s/.test(tokens[k + 1] ?? ''))); if (i === undefined) return; tokens[i] = pick([...TYPES, ...TYPES.map(t => 'const ' + t), ...TYPES.map(t => 'simple ' + t)]) },
    () => {
      const i = pick(where(t => t === '(')), end = i === undefined ? -1 : closing(tokens, i)
      if (end < 0) return
      const parts = argumentsOf(tokens, i, end)
      if (!parts.length) return
      const text = ([a, b]) => tokens.slice(a, b).join('').trim()
      const list = parts.map(text)
      const k = Math.floor(r() * list.length)
      pick([() => list.splice(k, 1), () => list.splice(k, 0, pick(LITERALS)), () => { list[k] = pick(LITERALS) },
        () => { const o = Math.floor(r() * list.length); [list[k], list[o]] = [list[o], list[k]] }, () => list.push(list[k])])()
      tokens.splice(i + 1, end - i - 1, list.join(', '))
    },
    () => { const names = where(t => is.name(t) && !TYPES.includes(t)); const i = pick(names); if (i === undefined) return; tokens[i] = tokens[pick(names)] },
    () => { const i = pick(where((t, k) => is.name(t) && tokens[k + 1] !== '(' && tokens[k + 1] !== '[')); if (i === undefined) return; tokens[i] += pick(['[1]', '[0]', '[close]', '[-1]', '["a"]']) },
    () => { const i = pick(where((t, k) => t === '[' && is.name(tokens[k - 1] ?? ''))), end = i === undefined ? -1 : closing(tokens, i); if (end > 0) tokens.splice(i, end - i + 1) },
    () => { const i = pick(where(is.name)); if (i === undefined) return; tokens[i] = pick(['not ', '-']) + tokens[i] },
    () => {
      // One of the generator's wrong statements, on a line of its own.
      const lines = tokens.join('').split('\n')
      const at = lines.map((l, i) => i > 1 && /^\S/.test(l) && !/^(else|=>|\)|\]|\/\/)/.test(l) ? i : -1).filter(i => i > 0)
      const i = pick(at)
      if (i === undefined) return
      lines.splice(i, 0, ...wrongStatement({pick, value: t => pick(VALUES[t]), v: 'zq' + Math.floor(r() * 1000)}))
      tokens.splice(0, tokens.length, lines.join('\n'))
    },
  ]
  const times = 1 + Number(r() < 0.25)
  for (let n = 0; n < times; n++) pick(kinds)()
  return tokens.join('')
}

const tally = {same: 0, sameError: 0, unsupported: 0, different: 0, again: 0, notComparable: 0}
const reasons = new Map(), errors = new Map(), differences = []
const started = Date.now()
for (let i = 0; i < count; i++) {
  const r = random(seed * 1000003 + i)
  const [file, source] = base[Math.floor(r() * base.length)]
  let text = source
  for (let tries = 0; tries < 5 && text === source; tries++) text = mutate(source, r)
  if (i > 0 && i % 400 === 0) { pair.close(); pair = engines(settings) }
  const js = await run(pair.js, text), rust = await run(pair.rust, text)
  if (js.timeout || rust.timeout || js.fatal || rust.fatal || js.error === 'Loop is too long (> 500 ms)') {
    tally.notComparable++
    if (rust.timeout || rust.fatal) { differences.push({index: i, file, detail: {rust: rust.error}}); if (out) writeFileSync(path.join(out, `diff-${i}.pine`), text) }
    pair.close()
    pair = engines(settings)
    continue
  }
  // The JavaScript engine asked for an outside resource the harness has not
  // (libraries before anything else, even a syntax error).
  if (/測試行情未提供此外部資源/.test(js.error ?? '') && rust.error) { tally.unsupported++; continue }
  let result = compareRuns(js, rust, bars)
  // A damaged script may write into the JavaScript worker's own tables
  // (`xloc.bar_time := …`), and the next ones read that. On the site a run has a
  // worker of its own: what differs runs again in new ones, and that counts.
  if (result.status === 'different') {
    pair.close()
    pair = engines(settings)
    result = compareRuns(await run(pair.js, text), await run(pair.rust, text), bars)
    if (result.status !== 'different') tally.again++
  }
  if (result.status === 'unsupported') {
    tally.unsupported++
    const k = result.detail.replace(/ at \d+:\d+$/, '').replace(/"[^"]*"/g, '"…"')
    reasons.set(k, (reasons.get(k) ?? 0) + 1)
  } else if (result.status === 'different') {
    tally.different++
    differences.push({index: i, file, detail: result.detail})
    if (out) writeFileSync(path.join(out, `diff-${i}.pine`), text + '\n// ' + file + ' ' + JSON.stringify(result.detail) + '\n')
  } else if (result.error) {
    tally.sameError++
    const k = result.error.replace(/第 \d+ 行，第 \d+ 欄：/g, '').replace(/"[^"]*"/g, '"…"').replace(/\d+/g, 'N').slice(0, 140)
    errors.set(k, (errors.get(k) ?? 0) + 1)
  } else tally.same++
  if ((i + 1) % 500 === 0) console.error(`[${i + 1}/${count}] ${((Date.now() - started) / 1000).toFixed(0)} 秒 ${JSON.stringify(tally)}`)
}
pair.close()
const top = (map, n) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, n))
console.log(JSON.stringify({count, seed, rustHost, scripts: base.length, seconds: (Date.now() - started) / 1000, ...tally, kindsOfErrors: errors.size,
  unsupportedReasons: top(reasons, 40), errors: top(errors, 40), differences: differences.slice(0, 100)}, null, 2))
process.exitCode = differences.length ? 1 : 0
