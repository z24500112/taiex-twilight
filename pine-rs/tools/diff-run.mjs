// SPDX-License-Identifier: AGPL-3.0-only
//
// Differential runner (DESIGN.md §3, L1): runs a script on the same bars in
// the JavaScript engine (web/dist/pine-runtime.js in a worker) and in the
// Rust pine-host, and compares
//   - the raw plots (context.plots before the model): every value by bit
//     pattern (Object.is: NaN equals NaN, +0 differs from -0), titles,
//     colours, times;
//   - the model (every field, numbers by Object.is, key order ignored; the
//     ids of label.new labels count from the worker's label counter, which
//     the reused JavaScript worker does not reset between runs, so they are
//     compared up to one shift per run);
//   - the ScreenResult the notification host computes from the model, the
//     screener view and the context's plots (web/src/pine-screen-host.ts:
//     labels by the host's own lastBarLabels, plots, alerts, format);
//   - the error text when either fails.
// A Rust answer "not supported yet: ..." is a skip, not a difference.
//
//   node pine-rs/tools/diff-run.mjs [--rust-host <pine-host>] [--runtime plain|server|<file>] [--bars <spec>] [--show] <script.pine>...
//
// <spec>: synthetic:<count>[:<seed>] (default synthetic:300:1), edge:<count>[:<seed>], capture:<file.json.gz>.
// Used as a module by fuzz-phase1.mjs and corpus-phase1.mjs.
import {readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {createRequire} from 'node:module'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

import {stripTypeScriptTypes} from 'node:module'

const require = createRequire(import.meta.url)
const {Oracle, defaultMarket} = require('./engine-oracle.cjs')
const {encodeLine, decodeLine} = require('./node-engine.cjs')
export const {runtimeOption} = require('./server-runtime.cjs')

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// The notification host's own lastBarLabels (web/src/pine-last-labels.ts),
// its types stripped.
process.removeAllListeners('warning')
const {lastBarLabels} = await import('data:text/javascript;base64,' + Buffer.from(
  stripTypeScriptTypes(readFileSync(path.join(root, 'web', 'src', 'pine-last-labels.ts'), 'utf8'))).toString('base64'))
export {lastBarLabels}
export const defaultRustHost = path.join(root, 'pine-rs', 'target', 'release', process.platform === 'win32' ? 'pine-host.exe' : 'pine-host')
export {defaultMarket}
export const UNSUPPORTED = 'not supported yet: '

// ---------------------------------------------------------------------------
// Bars.

/** A small deterministic generator (mulberry32). */
export function random(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const day = 86400000
const t0 = Date.UTC(2020, 0, 6, 1)

/** A random walk of daily bars. */
export function syntheticBars(count, seed = 1) {
  const r = random(seed)
  let price = 100
  return Array.from({length: count}, (_, i) => {
    const open = price
    const close = Math.max(0.01, +(open * (1 + (r() - 0.5) * 0.06)).toFixed(2))
    const high = +(Math.max(open, close) * (1 + r() * 0.02)).toFixed(2)
    const low = +(Math.min(open, close) * (1 - r() * 0.02)).toFixed(2)
    price = close
    return {time: t0 + i * day, closeTime: t0 + i * day + 16200000, open, high, low, close, volume: Math.round(r() * 1e6)}
  })
}

/**
 * Bars with edge values: NaN volume and prices, flat stretches, ties within
 * 1e-10, huge and tiny magnitudes, +0 and -0, negative prices.
 */
export function edgeBars(count, seed = 7) {
  const r = random(seed)
  const pick = list => list[Math.floor(r() * list.length)]
  const bars = []
  let price = 50
  for (let i = 0; i < count; i++) {
    const regime = Math.floor(i / 12) % 8
    let open, high, low, close, volume = Math.round(r() * 5000)
    switch (regime) {
      case 0: // flat stretch
        open = high = low = close = 100; volume = 1000; break
      case 1: // ties within 1e-10
        open = 1; close = 1 + pick([0, 5e-11, 1e-10, -1e-10, 1.0000000001e-10, 2e-10]); high = Math.max(open, close) + pick([0, 3e-11]); low = Math.min(open, close) - pick([0, 1e-10]); break
      case 2: // huge
        open = pick([1e300, 1.7e308, 1e200, 9e15]); close = open * pick([1, 0.5, 2, -1]); high = Math.max(open, close); low = Math.min(open, close); volume = pick([1e300, 1e15, 0]); break
      case 3: // tiny
        open = pick([1e-300, 5e-324, 1e-7, 2.2250738585072014e-308]); close = open * pick([1, 3, -1, 0]); high = Math.max(open, close); low = Math.min(open, close); break
      case 4: // zeros
        open = pick([0, -0]); close = pick([0, -0, 1, -1]); high = pick([0, -0, 1]); low = pick([-0, 0, -1]); volume = pick([0, -0, NaN]); break
      case 5: // negative prices
        open = -price; close = -price * (1 + (r() - 0.5) * 0.1); high = Math.max(open, close) + 1; low = Math.min(open, close) - 1; break
      case 6: // missing values
        open = pick([NaN, 10, 10.5]); close = pick([NaN, 11, 9.99]); high = pick([NaN, 12]); low = pick([NaN, 8]); volume = pick([NaN, 100]); break
      default: // ordinary
        open = price; close = +(price * (1 + (r() - 0.5) * 0.05)).toFixed(3); high = Math.max(open, close) + r(); low = Math.min(open, close) - r(); price = close
    }
    if (r() < 0.05) volume = NaN
    bars.push({time: t0 + i * day, closeTime: t0 + i * day + 16200000, open, high, low, close, volume})
  }
  return bars
}

/** The bars of a TradingView probe capture (testdata/pine-tv-*.json.gz), as scripts/pine-v6-probe.cjs builds them; a null becomes NaN as on the server. */
export function captureBars(file) {
  const capture = JSON.parse(gunzipSync(readFileSync(file)))
  const titles = capture.study.plots.map(p => (p.title ?? '').replace(/&(lt|gt|quot|#39|amp);/g, (_, e) => ({lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&'})[e]))
  const at = Object.fromEntries(['P:open', 'P:high', 'P:low', 'P:close', 'P:volume', 'P:time_close'].map(t => [t, titles.indexOf(t) + 1]))
  if (!Object.values(at).every(i => i > 0)) return undefined
  const v = x => x ?? NaN
  const bars = capture.rows.map(row => ({time: row[0] * 1000, open: v(row[at['P:open']]), high: v(row[at['P:high']]),
    low: v(row[at['P:low']]), close: v(row[at['P:close']]), volume: v(row[at['P:volume']]), closeTime: v(row[at['P:time_close']])}))
  return {bars, chart: capture.chart}
}

export function barsFromSpec(spec) {
  const [kind, a, b] = spec.split(':')
  if (kind === 'synthetic') return syntheticBars(+(a ?? 300), +(b ?? 1))
  if (kind === 'edge') return edgeBars(+(a ?? 300), +(b ?? 7))
  if (kind === 'capture') return captureBars(spec.slice('capture:'.length)).bars
  throw Error('unknown bars spec ' + spec)
}

// ---------------------------------------------------------------------------
// Comparison.

const show = v => v === undefined ? 'undefined' : typeof v === 'number' ? (Object.is(v, -0) ? '-0' : String(v)) : JSON.stringify(v)
const isDrawingStore = key => /^__.*__$/.test(key)

/** The JS model as the wire carries it (undefined fields dropped, numbers kept bit for bit). */
const wire = value => value === undefined ? undefined : decodeLine(encodeLine(value))

function deepDiff(a, b, where) {
  if (typeof a === 'number' && typeof b === 'number') return Object.is(a, b) ? undefined : {where, js: show(a), rust: show(b)}
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b ? undefined : {where, js: show(a), rust: show(b)}
  if (Array.isArray(a) !== Array.isArray(b)) return {where, js: 'array? ' + Array.isArray(a), rust: 'array? ' + Array.isArray(b)}
  if (Array.isArray(a)) {
    if (a.length !== b.length) return {where: where + '.length', js: a.length, rust: b.length}
    for (let i = 0; i < a.length; i++) { const d = deepDiff(a[i], b[i], `${where}[${i}]`); if (d) return d }
    return undefined
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) {
    if (!(k in a) || !(k in b)) return {where: `${where}.${k}`, js: k in a ? show(a[k]) : '(absent)', rust: k in b ? show(b[k]) : '(absent)'}
    const d = deepDiff(a[k], b[k], `${where}.${k}`)
    if (d) return d
  }
  return undefined
}

/** The first difference of the raw plots: {plot, bar, field, js, rust}. */
function rawDiff(jsRaw, rustRaw, bars) {
  const js = (jsRaw ?? []).filter(p => !isDrawingStore(p.key))
  const rust = (rustRaw ?? []).filter(p => !isDrawingStore(p.key))
  const keysJs = js.map(p => p.key).join('|'), keysRust = rust.map(p => p.key).join('|')
  if (keysJs !== keysRust) return {plot: '(keys)', js: keysJs, rust: keysRust}
  for (let i = 0; i < js.length; i++) {
    const a = js[i], b = rust[i]
    if (!Object.is(a.title, b.title)) return {plot: a.key, field: 'title', js: show(a.title), rust: show(b.title)}
    if (a.data.length !== b.data.length) return {plot: a.key, field: 'points', js: a.data.length, rust: b.data.length}
    for (let k = 0; k < a.data.length; k++) {
      const [ta, va, ca] = a.data[k], [tb, vb, cb] = b.data[k]
      const bar = bars ? bars.findIndex(x => x.time === ta) : k
      if (!Object.is(ta, tb)) return {plot: a.key, bar, field: 'time', js: show(ta), rust: show(tb)}
      // The four prices of a candle are an array.
      if (Array.isArray(va) ? deepDiff(va, vb, '') : !Object.is(va, vb)) return {plot: a.key, bar, field: 'value', js: show(va), rust: show(vb)}
      if (!Object.is(ca, cb)) return {plot: a.key, bar, field: 'color', js: show(ca), rust: show(cb)}
    }
  }
  return undefined
}

/**
 * The JS model with the ids of its label.new labels (`<instance>:label:<n>#k`,
 * n from the worker's label counter), or of another kind of drawing, moved by
 * one shift onto the Rust model's, when one shift maps them all; otherwise
 * unchanged (the comparison then reports them).
 */
function alignIds(js, rust, list, kind) {
  const id = new RegExp(`^(.*):${kind}:(\\d+)#(\\d+)$`)
  const a = js?.[list], b = rust?.[list]
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return js
  let shift
  for (let i = 0; i < a.length; i++) {
    const x = id.exec(a[i]?.id ?? ''), y = id.exec(b[i]?.id ?? '')
    if (!x !== !y) return js
    if (!x) continue
    const d = Number(x[2]) - Number(y[2])
    if (shift === undefined) shift = d
    else if (shift !== d) return js
  }
  if (!shift) return js
  return {...js, [list]: a.map(l => {
    const x = id.exec(l?.id ?? '')
    if (!x) return l
    const moved = `${x[1]}:${kind}:${Number(x[2]) - shift}#${x[3]}`
    // A fill's two lines are named after it.
    const side = line => line && {...line, id: line.id.replace(l.id, moved)}
    return kind === 'linefill' ? {...l, id: moved, line1: side(l.line1), line2: side(l.line2)} : {...l, id: moved}
  })}
}

/** The drawings of a model: each kind has a counter of its own. */
const DRAWINGS = {labels: 'label', tables: 'table', lines: 'line', boxes: 'box', linefills: 'linefill', polylines: 'polyline'}
const alignDrawings = (js, rust) => Object.entries(DRAWINGS).reduce((model, [list, kind]) => alignIds(model, rust, list, kind), js)

/** `finite` of pine-screen-host.ts. */
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'boolean' ? Number(value) : null

/**
 * The ScreenResult of a successful run as web/src/pine-screen-host.ts
 * (159-197) computes it from the model, the screener view and the
 * context's plots (the fields that come from the engine).
 */
export function screenResult(run, bars) {
  const model = run.model
  if (!model) return {error: '腳本沒有輸出'}
  const view = run.screener ?? {plots: [], alerts: []}
  const context = run.context
  const last = bars.at(-1).time, before = bars.at(-2)?.time
  const titles = new Map()
  for (const plot of view.plots ?? []) titles.set(plot.title, (titles.get(plot.title) ?? 0) + 1)
  const series = new Map((model.series ?? []).map(s => [s.id, s]))
  const plots = (view.plots ?? []).map(({id, title, screener}) => {
    const shown = series.get(id)
    const points = (titles.get(title) === 1 ? context?.plots?.[title] : undefined) ?? shown?.points ?? []
    const at = time => time === undefined ? null : finite(points.find(p => p.time === time)?.value)
    return {id, title, screener, ...(shown?.precision === undefined ? {} : {precision: shown.precision}),
      ...(shown?.format === undefined ? {} : {format: shown.format}), value: at(last), previous: at(before)}
  })
  const alerts = (view.alerts ?? []).map(({title, value, previous}) => ({title, value, previous: previous ?? null}))
  return {format: model.format, plots, alerts, labels: lastBarLabels(model, bars)}
}

/** The first difference of the two runs' Pine Logs (level and text). */
function logDiff(js, rust) {
  const d = deepDiff(js.logs ?? [], rust.logs ?? [], 'logs')
  return d && {status: 'different', detail: {kind: 'logs', ...d}}
}

/**
 * Compares a JS run with a Rust run ({model, error, raw, screener?,
 * context?}). Returns {status: 'same'|'unsupported'|'different', detail?}.
 */
export function compareRuns(js, rust, bars) {
  if (rust.error?.startsWith(UNSUPPORTED)) return {status: 'unsupported', detail: rust.error, jsError: js.error}
  if (js.error || rust.error) {
    if (js.error === rust.error) return logDiff(js, rust) ?? {status: 'same', error: js.error}
    return {status: 'different', detail: {field: 'error', js: js.error ?? '(model)', rust: rust.error ?? '(model)'}}
  }
  // A run without indicator() has no model: '腳本沒有輸出' for the host.
  if (!js.model !== !rust.model) return {status: 'different', detail: {field: 'model', js: js.model ? 'model' : 'null', rust: rust.model ? 'model' : 'null'}}
  const raw = rawDiff(js.raw, rust.raw, bars)
  if (raw) return {status: 'different', detail: {kind: 'raw', ...raw}}
  const logs = logDiff(js, rust)
  if (logs) return logs
  if (js.strategy || rust.strategy) {
    const broker = deepDiff(js.strategy ?? null, rust.strategy ?? null, 'strategy')
    if (broker) return {status: 'different', detail: {kind: 'broker', ...broker}}
  }
  const model = deepDiff(wire(alignDrawings(js.model, rust.model)), wire(rust.model), 'model')
  if (model) return {status: 'different', detail: {kind: 'model', ...model}}
  if (js.screener !== undefined || rust.screener !== undefined) {
    const screen = deepDiff(wire(screenResult(js, bars)), wire(screenResult(rust, bars)), 'screen')
    if (screen) return {status: 'different', detail: {kind: 'screen', ...screen}}
  }
  return {status: 'same'}
}

/** The names declared in the bodies of `for … in` loops. */
export function declaredInLoops(source) {
  const names = new Set(), lines = source.split('\n'), depth = l => /^ */.exec(l)[0].length
  for (const [i, line] of lines.entries()) {
    if (!/^ *for .* in /.test(line)) continue
    for (let k = i + 1; k < lines.length && (!lines[k].trim() || depth(lines[k]) > depth(line)); k++) {
      const name = /^ *(?:(?:var|varip) )?(?:[\w<>.]+ )?(\w+) = /.exec(lines[k])
      if (name) names.add(name[1])
      for (const [, tuple] of lines[k].matchAll(/^ *\[([^\]]*)\] = /g)) for (const n of tuple.split(',')) names.add(n.trim())
    }
  }
  return names
}

/** A variable of the engines' own that a block with a value is written with
    (DESIGN.md §1.10.1): each numbers its own, and drops those it does not need. */
const MADE = /(^|_|\.)__stock_(value|first|switch|part|state)\d+$/
/** What a function keeps of a global whose past it reads: under this name in one
    place and not in another. */
const KEPT = /\.\$argument_(let|var)\./

/**
 * Compares the L2 traces (the global variables after every bar, DESIGN.md
 * §3): undefined when identical, else the first difference {bar, name, js, rust}.
 * Of the variables of the script, each has to be there and to be the same; those
 * above are of the engines' own, and what they hold reaches the script's. In
 * JavaScript what the body of a `for … in` declares is the block's around it
 * (DESIGN.md §4 T261), so it is listed there; in Rust it is the loop's: `source`.
 */
export function compareTraces(jsTrace, rustTrace, source = '') {
  const looped = declaredInLoops(source)
  if (!jsTrace || !rustTrace) return {bar: -1, name: '(trace)', js: jsTrace ? 'trace' : 'none', rust: rustTrace ? 'trace' : 'none'}
  if (jsTrace.length !== rustTrace.length) return {bar: -1, name: '(bars)', js: jsTrace.length, rust: rustTrace.length}
  for (let bar = 0; bar < jsTrace.length; bar++) {
    // A variable named like a namespace is `size_$0` in the JavaScript text (T148).
    const a = jsTrace[bar].map(([name, ...rest]) => [name.replace(/_\$\d+$/, ''), ...rest]), b = rustTrace[bar]
    const names = [...new Set([...a.map(x => x[0]), ...b.map(x => x[0])])].sort()
    const of = (list, name) => list.find(x => x[0] === name)
    for (const name of names) {
      const x = of(a, name), y = of(b, name)
      if (MADE.test(name) || KEPT.test(name) && (!x || !y)) continue
      if (!y && looped.has(name.replace(/^(glb1_|@\d+\.(fn\d+_)?)/, ''))) continue
      if (!x || !y) return {bar, name, js: x ? show(x[1]) : '(absent)', rust: y ? show(y[1]) : '(absent)'}
      // A `display.*` value: a JavaScript symbol, compared where it is used.
      if (x[1] !== '<symbol>' && !Object.is(x[1], y[1])) return {bar, name, js: show(x[1]), rust: show(y[1])}
    }
  }
  return undefined
}

/** Compares the two engines' replies to `prepare` (settings and metadata). */
export function comparePrepare(js, rust) {
  if (rust.error?.startsWith(UNSUPPORTED)) return {status: 'unsupported'}
  if (js.error || rust.error) return js.error === rust.error ? {status: 'same'} : {status: 'different', detail: {field: 'prepare error', js: js.error, rust: rust.error}}
  const d = deepDiff(wire(js.value), wire(rust.value), 'prepare')
  return d ? {status: 'different', detail: d} : {status: 'same'}
}

// ---------------------------------------------------------------------------
// Engines.

export function engines({rustHost = defaultRustHost, runtime, rustArgs, raw = true, timing = true, trace = false, screen = true, strategy = false, now} = {}) {
  const js = new Oracle({engine: 'js', runtime, raw, trace, screen, strategy, now})
  const rust = new Oracle({engine: 'rust', rustHost, rustArgs, raw, timing, trace, screen, strategy, now})
  return {js, rust, close() { js.close(); rust.close() }}
}

/**
 * The `answer` of a run with the exchange's calendar (every weekday), which
 * time() reads, and no other outside resource: a script that asks for one ends
 * with the same error in both. A failed read of the calendar would stay with
 * the JavaScript worker.
 */
export function weekdayCalendar() {
  const years = new Map()
  return (resource, args) => {
    if (resource !== 'calendar') return {error: '測試行情未提供此外部資源 (' + [resource, ...(args ?? []).slice(0, 2).map(String)].join(' ') + ')'}
    const year = +args[0]
    if (!years.has(year)) {
      const days = []
      for (let t = Date.UTC(year, 0, 1); new Date(t).getUTCFullYear() === year; t += 86400000) days.push({date: new Date(t).toISOString().slice(0, 10), open: new Date(t).getUTCDay() % 6 !== 0})
      years.set(year, days)
    }
    return {value: years.get(year)}
  }
}

/** Runs one script on both engines and compares. */
export async function diffScript(pair, source, bars, market = defaultMarket) {
  const js = await pair.js.run(source, bars, market)
  const rust = await pair.rust.run(source, bars, market)
  return {...compareRuns(js, rust, bars), jsMs: js.ms, rustMs: rust.ms, js, rust}
}

// ---------------------------------------------------------------------------
// Command line.

async function main() {
  const args = process.argv.slice(2)
  const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
  const flag = name => { const i = args.indexOf(name); return i >= 0 && !!args.splice(i, 1) }
  const rustHost = path.resolve(option('--rust-host') ?? defaultRustHost)
  const runtime = await runtimeOption(option('--runtime'))
  const spec = option('--bars') ?? 'synthetic:300:1'
  const verbose = flag('--show')
  if (!args.length) {
    process.stderr.write('usage: node pine-rs/tools/diff-run.mjs [--rust-host <exe>] [--bars <spec>] [--show] <script.pine>...\n')
    process.exit(2)
  }
  const bars = barsFromSpec(spec)
  const pair = engines({rustHost, runtime})
  let different = 0
  try {
    for (const file of args) {
      const source = readFileSync(file, 'utf8')
      const result = await diffScript(pair, source, bars)
      const line = `${result.status.padEnd(11)} ${path.basename(file)}  js ${result.jsMs.toFixed(1)} ms  rust ${result.rustMs.toFixed(1)} ms`
      console.log(line + (result.detail ? '\n    ' + JSON.stringify(result.detail) : '') + (result.error ? '\n    error: ' + result.error : ''))
      if (verbose) console.log(JSON.stringify({js: result.js.model, rust: result.rust.model}).slice(0, 4000))
      if (result.status === 'different') different++
    }
  } finally { pair.close() }
  process.exitCode = different ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
