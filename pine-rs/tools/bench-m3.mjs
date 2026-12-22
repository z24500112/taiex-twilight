// SPDX-License-Identifier: AGPL-3.0-only
//
// The time of request.security() in both engines (DESIGN-M3.md §M8.6, §M9 phase
// A): a daily chart asking for 1, 2 or 4 values on 60,000 one-minute bars (or
// the same days on 5, 15 and 60 minutes), with 0, 8 or 26 calls of helper
// functions above the requests that the requests do not need. The JavaScript
// engine is the server's; Rust runs with and without the calls that cannot fail
// (--keep-calls). The values of all three are compared.
//
//   node pine-rs/tools/bench-m3.mjs [--rust-host <exe>] [--runs 3] [--frames 1,5,15,60] [--sites 1,2,4]
//        [--helpers 0,8,26] [--bars 60000] [--profile] [--json <file>]
//
// On a processor with efficiency cores pin it to the others (PowerShell:
// `$p = Start-Process node … -PassThru; $p.ProcessorAffinity = 0xFFF`): at night,
// with nobody at the computer, both engines were half as fast without.
//
// Every figure is the median of the runs, in milliseconds. `rust` is the whole
// answer as the host sees it, `run` the engine's own time without waiting for the
// data; its parts: `read` (parsing the answers, building the columns),
// `slices` (the requested bars), `chart` (the chart's bars), `compile`,
// `model` (the model and its text).
import {writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {compareRuns, defaultRustHost, runtimeOption} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const list = (name, fallback) => option(name, fallback).split(',')
const runs = +option('--runs', 3), wanted = +option('--bars', 60000)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const runtime = await runtimeOption(option('--runtime', 'server'))
const engines = option('--engines', 'js,rust,kept').split(',')

/**
 * The script: `helpers` calls of three small functions (a counter, histories,
 * moving averages), then `sites` requests, each needing two of its own.
 */
export function script(frame, sites, helpers) {
  const lines = ['//@version=6', 'indicator("bench", overlay = true)',
    'trend(x, len) =>', '    var n = 0', '    n += 1', '    a = ta.ema(x, len)', '    b = ta.sma(x, len)', '    c = a > b ? a - a[1] : b - b[1]', '    c + n * 0',
    'range_(h, l, len) =>', '    top = ta.highest(h, len)', '    low_ = ta.lowest(l, len)', '    top == low_ ? 0.5 : (close - low_) / (top - low_)',
    'power(x) =>', '    var last = 0.0', '    d = x - nz(x[1], x)', '    last := d > 0 ? last + d : last * 0.5', '    math.round(last * 100) / 100']
  for (let i = 0; i < helpers; i++) lines.push(`u${i} = ${['trend(close, ' + (5 + i) + ')', 'range_(high, low, ' + (9 + i) + ')', 'power(hlc3)'][i % 3]}`)
  for (let i = 0; i < sites; i++) lines.push(`r${i} = request.security(syminfo.tickerid, "${frame}", ta.sma(close, ${5 + i}) - ta.ema(open, ${10 + i}))`)
  for (let i = 0; i < sites; i++) lines.push(`plot(r${i})`)
  for (let i = 0; i < helpers; i++) lines.push(`plot(u${i})`)
  return lines.join('\n') + '\n'
}

const days = Math.ceil(wanted / 265)
const from = new Date(Date.parse('2026-02-11') - Math.ceil(days * 7 / 5 + 3) * 86400000).toISOString().slice(0, 10)
const m = market({from, to: '2026-02-11', noise: 5})
// The chart's days: the request reads from 30 days before them.
const minutes = m.bars('1').slice(-wanted), first = minutes[0].time + 30 * 86400000
const chart = m.chart('1D').filter(b => b.time >= first)
const answer = answers(m)
const median = v => [...v].sort((a, b) => a - b)[v.length >> 1]
const show = x => x === undefined ? '-' : x < 10 ? x.toFixed(1) : Math.round(x).toString()

const start = {js: () => new Oracle({engine: 'js', runtime, raw: true}),
  rust: () => new Oracle({engine: 'rust', rustHost, raw: true, timing: true}),
  kept: () => new Oracle({engine: 'rust', rustHost, rustArgs: ['--keep-calls'], raw: true, timing: true})}
const live = Object.fromEntries(engines.map(e => [e, start[e]()]))
const results = []
console.log(`圖表 ${chart.length} 根日 K；一分鐘 ${m.bars('1').filter(b => b.time >= chart[0].time - 30 * 86400000).length} 根；每項 ${runs} 次取中位數（毫秒）`)
console.log('週期 根數  點 輔助 |     JS |   Rust 倍數 | 等待 讀取 切片 圖表 編譯 模型 |  Rust 保留呼叫 倍數 切片')
for (const frame of list('--frames', '1,5,15,60')) for (const sites of list('--sites', '1,2,4').map(Number)) for (const helpers of list('--helpers', '0,8,26').map(Number)) {
  const source = script(frame, sites, helpers), row = {frame, sites, helpers}
  const taken = {}
  let reference
  for (const [name, engine] of Object.entries(live)) {
    // One run ahead: the code, the caches and the answers are warm.
    const all = []
    for (let i = 0; i <= runs; i++) {
      const run = await engine.run(source, chart, m.at('1D'), {answer, timeout: 600_000})
      if (run.error) throw Error(`${name}: ${run.error}`)
      if (i) all.push(run)
      if (i) continue
      if (!reference) reference = run
      else { const c = compareRuns(reference, run, chart); if (c.status !== 'same') throw Error(JSON.stringify(c)) }
    }
    taken[name] = {ms: median(all.map(r => r.ms))}
    if (all[0].timing) for (const k of ['compile', 'run', 'wait', 'read', 'secondary', 'chart', 'model']) taken[name][k] = median(all.map(r => r.timing[k])) / 1000
  }
  row.bars = answer('bars', ['TWSE:2330', frame, {from: chart[0].time - 30 * 86400000, to: chart.at(-1).closeTime}]).value.length
  Object.assign(row, taken)
  results.push(row)
  const {js, rust, kept} = taken
  console.log(`${frame.padStart(4)} ${String(row.bars).padStart(5)} ${String(sites).padStart(3)} ${String(helpers).padStart(4)} | ${show(js?.ms).padStart(6)} | ${show(rust?.ms).padStart(6)} ${js && rust ? (js.ms / rust.ms).toFixed(1).padStart(4) : '-'} | ` +
    `${[rust?.wait, rust?.read, rust?.secondary, rust?.chart, rust?.compile, rust?.model].map(x => show(x).padStart(4)).join(' ')} | ${show(kept?.ms).padStart(6)} ${js && kept ? (js.ms / kept.ms).toFixed(1).padStart(4) : '-'} ${show(kept?.secondary).padStart(5)}`)
}
for (const e of Object.values(live)) e.close()
if (option('--json')) writeFileSync(option('--json'), JSON.stringify({rustHost, runtime, chart: chart.length, runs, results}, null, 1))
