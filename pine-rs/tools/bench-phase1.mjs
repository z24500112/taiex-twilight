// SPDX-License-Identifier: AGPL-3.0-only
//
// A first timing of the Rust engine against the JavaScript engine on one
// heavy-ish phase-1 script over the 7,859 daily bars of the math probe's
// capture: wall time from `execute` to `done` in an engine that is already
// running (no process or worker start), several rounds, plus the Rust
// host's own split (compile, bar loop, model).
//
//   node pine-rs/tools/bench-phase1.mjs [--rounds 7] [--rust-host <exe>] [--script <file.pine>]
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {captureBars, compareRuns, defaultRustHost, engines, root} from './diff-run.mjs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {defaultMarket} = require('./engine-oracle.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }
const rounds = +option('--rounds', 7)
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const scriptFile = option('--script')

// 40 declarations over every operator family, 12 plots.
function heavyScript() {
  const lines = ['//@version=6', 'indicator("bench", overlay=true)']
  const series = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']
  for (let i = 0; i < 40; i++) {
    const a = series[i % series.length], b = series[(i * 7 + 3) % series.length]
    const prev = i ? `v${i - 1}` : 'close'
    switch (i % 8) {
      case 0: lines.push(`v${i} = (${a} + (${b} - ${prev})) * 0.5 + math.abs(${a} - ${b}) / (1 + math.max(${a}, ${b}, ${prev}))`); break
      case 1: lines.push(`v${i} = math.round(${prev} * 1.0001, 4) + math.sqrt(math.abs(${a})) - math.log(1 + math.abs(${b}))`); break
      case 2: lines.push(`v${i} = ${a} > ${b} and ${prev} >= ${a} ? math.pow(${a} / (${b} + 1e-9), 2) : nz(${prev}, ${a}) % 7`); break
      case 3: lines.push(`v${i} = math.sin(${prev} / 100) + math.cos(${a} / 50) * math.exp(-math.abs(${b}) / 1000)`); break
      case 4: lines.push(`v${i} = math.avg(${a}, ${b}, ${prev}, bar_index) + (barstate.isfirst ? 0 : 1) * (${prev} - ${a})`); break
      case 5: lines.push(`v${i} = int(${prev}) + float(${a}) - math.floor(${b}) + math.ceil(${prev} / 3)`); break
      case 6: lines.push(`v${i} = na(${prev}) or ${prev} == ${a} ? ${b} : math.min(${prev}, ${a} * (${b} * 0.999))`); break
      default: lines.push(`v${i} = math.todegrees(math.atan(${prev} / (${a} + 1))) + math.sign(${a} - ${b}) * math.log10(1 + ${b})`)
    }
  }
  for (let i = 0; i < 12; i++) lines.push(`plot(v${i * 3 + 2}, "p${i}", ${i % 2 ? 'color.red' : 'close > open ? color.green : color.red'})`)
  return lines.join('\n') + '\n'
}

const source = scriptFile ? readFileSync(scriptFile, 'utf8') : heavyScript()
const bars = captureBars(path.join(root, 'testdata', 'pine-tv-taiwan-v6-math-20261203-1D.json.gz')).bars
// Without the raw plots: they would double what the Rust host writes; and
// without the host's questions after `done` (screener, context): the time
// is the execution's.
const pair = engines({rustHost, raw: false, screen: false})
const js = [], rust = [], split = []
let check
for (let i = 0; i < rounds; i++) {
  const a = await pair.js.run(source, bars, defaultMarket)
  const b = await pair.rust.run(source, bars, defaultMarket)
  js.push(a.ms); rust.push(b.ms); split.push(b.timing)
  check ??= compareRuns(a, b, bars)
}
pair.close()
const median = xs => [...xs].sort((x, y) => x - y)[xs.length >> 1]
const r = x => +x.toFixed(1)
console.log(JSON.stringify({bars: bars.length, lines: source.split('\n').length, result: check.status, detail: check.detail,
  jsMs: js.map(r), rustMs: rust.map(r), jsMedianMs: r(median(js)), rustMedianMs: r(median(rust)),
  rustSplitMedianMs: {compile: +(median(split.map(s => s.compile)) / 1000).toFixed(2), run: +(median(split.map(s => s.run)) / 1000).toFixed(2), model: +(median(split.map(s => s.model)) / 1000).toFixed(2)},
  speedup: r(median(js) / median(rust))}, null, 2))
