// SPDX-License-Identifier: AGPL-3.0-only
//
// How long the Rust engine takes to compile a large script: some 200 KB, 150
// small functions in layers that call each other (each called from many
// places), dozens of requests at the script's level, in functions and in `if`
// blocks, and labels, lines and a table. The tables of bench-m3.mjs measure the
// run; its scripts are too small to show a check that walks every call path.
//
//   node pine-rs/tools/bench-compile.mjs [--rust-host a.exe,b.exe] [--runs 5] [--functions 150]
//        [--layers 5] [--calls 3] [--requests 30] [--size 200] [--knot 7] [--shapes plain,drawings,loops,library]
//        [--limit 1.1] [--print <shape>]
//
// plain: no drawings; drawings: with them; loops: as that, with the requests of
// blocks and half of the functions' in `for` loops (what each of them asks for is
// then followed through the functions it calls); library: as drawings, half of
// the functions from a library. The executables take turns; each figure is the median of the
// runs, in milliseconds. The first executable is the one the others are held
// against: slower than --limit times as long ends with exit code 1.
import path from 'node:path'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {defaultRustHost} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] }

/**
 * The script and its library. Function `i` of layer `k` calls `calls` functions
 * of the layer below; `size` is the least length in KB, reached by statements
 * at the script's level that use the functions of all layers. The lowest layer
 * calls `state()`, whose `knot` variables are each written from all the others.
 */
export function large({functions = 150, layers = 5, calls = 3, requests = 30, size = 200, knot = 7, shape = 'drawings'} = {}) {
  const drawn = shape !== 'plain', imported = shape === 'library'
  const wide = Math.ceil(functions / layers), layer = i => Math.floor(i / wide)
  const frames = ['5', '15', '60', 'D', '240']
  // The lower layers are the library's.
  const own = i => !imported || layer(i) >= layers / 2
  const name = (i, from) => (own(i) || !own(from) ? '' : 'lib.') + `f${i}`
  const code = i => {
    const k = layer(i), below = n => (k - 1) * wide + (i * 7 + n * 11 + 3) % wide
    const out = [`${own(i) ? '' : 'export '}f${i}(float a, simple int n) =>`, '    var float held = 0.0', `    float b = a > a[1] ? a : nz(a[${1 + i % 4}], a)`]
    for (let c = 0; c < calls; c++) {
      out.push(`    float c${c} = ${k ? `${name(below(c), i)}(${c ? `c${c - 1}` : 'b'}, n + ${c})` : c === 1 ? `state(c0, n)` : `ta.${c % 2 ? 'ema' : 'sma'}(${c ? `c${c - 1}` : 'b'}, n + ${c})`}`,
        `    if c${c} > held + ${(i + c) % 5} and not na(c${c}[1])`, `        held := c${c} * 0.5 + nz(b[${1 + c}])`, `    else if na(c${c})`, '        held := 0.0')
    }
    return [...out, `    ${Array.from({length: calls}, (_, c) => `c${c}`).join(' + ')} > held ? held : b`]
  }
  const lines = ['//@version=6', 'indicator("large", overlay = true, max_labels_count = 500, max_lines_count = 500)'], library = ['//@version=6', 'library("Large")']
  if (imported) lines.push('import Bench/Large/1 as lib')
  lines.push('int len = input.int(5, "len")', 'type Zone', '    float top', '    float bottom', '    int from')
  if (drawn) {
    lines.push('var table t = table.new(position.top_right, 4, 60)', 'cell(int row, string a, float v) =>', '    table.cell(t, 0, row, a, text_color = color.white)', '    table.cell(t, 1, row, str.tostring(v), text_color = v > 0 ? color.red : color.green)',
      'mark(float at, string text_, color c) =>', '    label l = label.new(bar_index, at, text_, color = c, textcolor = color.white)', '    line.new(bar_index - 1, at, bar_index, at, color = c)', '    l')
  }
  const vars = Array.from({length: knot}, (_, i) => `x${i}`)
  ;(imported ? library : lines).push(`state(float a, simple int n) =>`, ...vars.map((x, i) => `    var float ${x} = ${i}.0`),
    ...vars.flatMap((x, i) => [`    if a > ${x} + n`, `        ${x} := (${vars.filter(y => y !== x).join(' + ')}) / ${knot + i}`]), `    ${vars.join(' + ')}`)
  for (let i = 0; i < wide * layers; i++) (own(i) ? lines : library).push(...code(i))
  // A third of the requests each: at the level, in functions, in blocks.
  const top = (n, k = layers - 1) => k * wide + n % wide, plots = []
  const ask = (n, operand) => `request.security(syminfo.tickerid, "${frames[n % frames.length]}", ${operand})`
  for (let n = 0; n < requests; n++) {
    const f = name(top(n, layers - 1 - n % 3), Infinity)
    if (n % 3 === 0) lines.push(`float r${n} = ${ask(n, `${f}(close, 5)`)}`)
    else if (n % 3 === 1 && shape === 'loops' && n % 2) lines.push(`q${n}(simple int n) =>`, '    float sum = 0.0', '    for i = 1 to 2', `        [x, y] = ${ask(n, `[${f}(high, n), ta.rsi(close, n)]`)}`, '        sum += x + y * i', '    sum', `float r${n} = q${n}(5) + q${n}(9)`)
    else if (n % 3 === 1) lines.push(`q${n}(simple int n) =>`, `    [x, y] = ${ask(n, `[${f}(high, n), ta.rsi(close, n)]`)}`, '    x + y', `float r${n} = q${n}(5) + q${n}(9)`)
    else lines.push(`float r${n} = 0.0`, shape === 'loops' ? 'for i = 1 to 2' : 'if bar_index % 2 == 0', `    r${n} := nz(${ask(n, `${f}(low, 7)`)})`)
    plots.push(`r${n}`)
  }
  const least = size * 1024
  let length = lines.join('\n').length + library.join('\n').length
  for (let n = 0; length < least; n++) {
    const f = m => name(top(n * 5 + m, (n + m) % 3), Infinity)
    const block = [`float v${n} = ${f(0)}(close, 5) + ${f(1)}(hl2, 9)`, `if v${n} > ta.sma(close, 5) and v${n} > nz(v${n}[1])`, `    v${n} := v${n} * 0.5 + nz(r${n % requests})`,
      ...(drawn ? [`    if barstate.islast`, `        mark(high, "v${n} " + str.tostring(v${n}), color.new(color.red, ${n % 90}))`, `        cell(${n % 60}, "v${n}", v${n})`] : [`    if barstate.islast`, `        v${n} += 1`]),
      `else if v${n} < 0`, `    v${n} := math.abs(v${n}) + ${n}`]
    lines.push(...block)
    length += block.join('\n').length + 1
    if (n < 8) plots.push(`v${n}`)
  }
  lines.push(...plots.map(p => `plot(${p})`))
  // A library stands behind its script (libraries.cjs).
  return lines.join('\n') + '\n' + (imported ? '//=== library Bench/Large/1\n' + library.join('\n') + '\n' : '')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()

async function main() {
  const of = shape => large({functions: +option('--functions', 150), layers: +option('--layers', 5), calls: +option('--calls', 3), requests: +option('--requests', 30), size: +option('--size', 200), knot: +option('--knot', 7), shape})
  if (option('--print')) return console.log(of(option('--print')))
  const hosts = option('--rust-host', defaultRustHost).split(',').map(h => path.resolve(h)), runs = +option('--runs', 5), limit = +option('--limit', 1.1)
  const m = market({from: '2025-12-01', to: '2026-02-11', noise: 5}), everything = answers(m), chart = m.chart('1D').slice(-3), now = Date.parse('2026-02-11T18:00:00+08:00')
  const engines = hosts.map(host => new Oracle({engine: 'rust', rustHost: host, raw: true, timing: true, now}))
  const median = v => [...v].sort((a, b) => a - b)[v.length >> 1]
  let slow = false, texts = 0
  for (const shape of option('--shapes', 'plain,drawings,loops,library').split(',')) {
    const source = of(shape), taken = hosts.map(() => [])
    // Three bars of each timeframe: the run is not what is measured.
    const answer = (resource, asked) => {
      const reply = everything(resource, asked)
      return resource === 'bars' && reply.value ? {...reply, value: reply.value.slice(-3)} : reply
    }
    const refused = new Map()
    // One run ahead; then the executables in turn, every other time backwards.
    for (let run = 0; run <= runs; run++) for (const i of run % 2 ? hosts.keys() : [...hosts.keys()].reverse()) {
      if (refused.has(i)) continue
      // Another text every time: the host keeps the program of the last one.
      const r = await engines[i].run(`${source}\n// ${++texts}\n`, chart, m.at('1D'), {answer, timeout: 600_000})
      if (r.error) refused.set(i, r.error)
      else if (run) taken[i].push(r.timing.compile / 1000)
    }
    console.log(`${shape}：${Math.round(source.length / 1024)} KB`)
    hosts.forEach((host, i) => {
      if (refused.has(i)) return console.log(`  ${path.basename(host).padEnd(14)} ${refused.get(i).slice(0, 120)}`)
      const ms = median(taken[i]), first = taken[0].length ? median(taken[0]) : null, times = i && first ? ms / first : 1
      if (times > limit) slow = true
      console.log(`  ${path.basename(host).padEnd(14)} 編譯 ${ms.toFixed(0).padStart(6)} 毫秒，最小 ${Math.min(...taken[i]).toFixed(0).padStart(6)}${i && first ? `，${times.toFixed(2)} 倍${times > limit ? '（太慢）' : ''}` : ''}`)
    })
  }
  for (const e of engines) e.close()
  if (slow) process.exitCode = 1
}
