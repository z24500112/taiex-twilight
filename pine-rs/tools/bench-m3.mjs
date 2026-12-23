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
//        [--helpers 0,8,26] [--bars 60000] [--days 0] [--print] [--json <file>]
//   node pine-rs/tools/bench-m3.mjs --rule 1,mixed,60 [--helpers 0,10,26] [--days 60,240] ...
//
// --rule: a script with eight requests as a rule has them (§M13): two at the
// script's level, three in functions, three in `if` blocks, each giving 2 to 6
// numbers and bools of a function; all of one timeframe, or of 1, 5, 15, 60
// minutes and the day (`mixed`). --days: how many days the chart has at the end.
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
const MIXED = ['1', '5', '15', '60', 'D']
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

/** Eight requests, on `frames` in turn. */
export function rule(frames, helpers) {
  const lines = script(frames[0], 0, helpers).trimEnd().split('\n'), plots = lines.filter(l => l.startsWith('plot('))
  let n = 0
  const ask = operand => `request.security(syminfo.tickerid, "${frames[n++ % frames.length]}", ${operand}, barmerge.gaps_off, barmerge.lookahead_off)`
  lines.splice(lines.length - plots.length, plots.length,
    'var bars = 0', 'bars += 1',
    // What the requests give: averages, a channel, a count, a state.
    'averages(len) =>', '    fast = ta.ema(close, len)', '    slow = ta.sma(close, len * 3)', '    up = fast > slow', '    [fast, slow, up]',
    'channel(len) =>', '    top = ta.highest(high, len)', '    low_ = ta.lowest(low, len)', '    mid = (top + low_) / 2', '    [top, low_, mid, close > top[1], close < low_[1], close > mid]',
    'state(len) =>', '    var side = 0', '    var since = 0', '    since += 1', '    a = ta.atr(len)', '    d = close - close[1]', '    if d > a', '        if side < 1', '            since := 0', '        side := 1', '    else if d < -a', '        if side > -1', '            since := 0', '        side := -1', '    kind = switch side', '        1 => 2.0', '        -1 => -2.0', '        => 0.0', '    [kind, since, side > 0]',
    'pressure(len) =>', '    s = 0.0', '    for i = 0 to 4', '        s += close[i] > open[i] ? volume[i] : -volume[i]', '    [s, s > 0]',
    `[f1, s1, w1] = ${ask('averages(8)')}`, `[t1, l1, m1, bu, bd, ab] = ${ask('channel(20)')}`,
    'higher(len) =>', `    [f, s, u] = ${ask('averages(len)')}`, '    u ? f : s',
    'sided(len) =>', '    var turns = 0', `    [k, since, long] = ${ask('state(len)')}`, '    if long and not long[1]', '        turns += 1', '    k * 100 + turns',
    'flow(len) =>', `    [p, more] = ${ask('pressure(len)')}`, '    [p, more]',
    'h1 = higher(5)', 'h2 = higher(13)', 'g1 = sided(14)', '[p1, more1] = flow(3)',
    'float c1 = 0', 'bool c1b = false', 'if bars > 5', `    [t, l, m, x, y, z] = ${ask('channel(55)')}`, '    c1 := t - l', '    c1b := x or y',
    'float c2 = 0', 'if close > open', `    [k, since, long] = ${ask('state(10)')}`, '    c2 := long ? since : -since',
    'float c3 = 0', 'if bars > 10', `    [f, s, u] = ${ask('averages(21)')}`, '    c3 := u ? f - s : s - f',
    ...['f1', 's1', 'w1 ? 1 : 0', 't1 - l1', 'm1', 'bu ? 1 : bd ? -1 : ab ? 0.5 : 0', 'h1', 'h2', 'g1', 'more1 ? p1 : 0', 'c1', 'c1b ? 1 : 0', 'c2', 'c3'].map(x => `plot(${x})`), ...plots)
  return lines.join('\n') + '\n'
}

// The scripts alone, to look at or to profile.
if (args.includes('--print')) {
  const frames = option('--rule', option('--frames', '1')), helpers = +option('--helpers', 10)
  console.log(args.includes('--rule') ? rule(frames === 'mixed' ? MIXED : [frames], helpers) : script(frames, +option('--sites', 1), helpers))
  process.exit()
}

const days = Math.ceil(wanted / 265)
const from = new Date(Date.parse('2026-02-11') - Math.ceil(days * 7 / 5 + 3) * 86400000).toISOString().slice(0, 10)
const m = market({from, to: '2026-02-11', noise: 5})
// The chart's days: the request reads from 30 days before them.
const minutes = m.bars('1').slice(-wanted), first = minutes[0].time + 30 * 86400000
const whole = m.chart('1D').filter(b => b.time >= first)
const answer = answers(m)
const median = v => [...v].sort((a, b) => a - b)[v.length >> 1]
const show = x => x === undefined ? '-' : x < 10 ? x.toFixed(1) : Math.round(x).toString()

const start = {js: () => new Oracle({engine: 'js', runtime, raw: true}),
  rust: () => new Oracle({engine: 'rust', rustHost, raw: true, timing: true}),
  kept: () => new Oracle({engine: 'rust', rustHost, rustArgs: ['--keep-calls'], raw: true, timing: true})}
const live = Object.fromEntries(engines.map(e => [e, start[e]()]))
const results = []
console.log('日K    週期 根數  點 輔助 |     JS |   Rust 倍數 | 等待 讀取 切片 圖表 編譯 模型 |  Rust 保留呼叫 倍數 切片')
const ruled = args.includes('--rule')
for (const length of list('--days', '0').map(Number)) for (const frame of ruled ? list('--rule') : list('--frames', '1,5,15,60')) for (const sites of ruled ? [8] : list('--sites', '1,2,4').map(Number)) for (const helpers of list('--helpers', ruled ? '0,10,26' : '0,8,26').map(Number)) {
  const chart = length ? whole.slice(-length) : whole
  const source = ruled ? rule(frame === 'mixed' ? MIXED : [frame], helpers) : script(frame, sites, helpers), row = {days: chart.length, frame, sites, helpers}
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
  row.bars = answer('bars', ['TWSE:2330', frame === 'mixed' ? '1' : frame, {from: chart[0].time - 30 * 86400000, to: chart.at(-1).closeTime}]).value.length
  Object.assign(row, taken)
  results.push(row)
  const {js, rust, kept} = taken
  console.log(`${String(chart.length).padStart(4)} ${frame.padStart(5)} ${String(row.bars).padStart(5)} ${String(sites).padStart(3)} ${String(helpers).padStart(4)} | ${show(js?.ms).padStart(6)} | ${show(rust?.ms).padStart(6)} ${js && rust ? (js.ms / rust.ms).toFixed(1).padStart(4) : '-'} | ` +
    `${[rust?.wait, rust?.read, rust?.secondary, rust?.chart, rust?.compile, rust?.model].map(x => show(x).padStart(4)).join(' ')} | ${show(kept?.ms).padStart(6)} ${js && kept ? (js.ms / kept.ms).toFixed(1).padStart(4) : '-'} ${show(kept?.secondary).padStart(5)}`)
}
for (const e of Object.values(live)) e.close()
if (option('--json')) writeFileSync(option('--json'), JSON.stringify({rustHost, runtime, runs, results}, null, 1))
