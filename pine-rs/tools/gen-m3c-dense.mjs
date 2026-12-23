// SPDX-License-Identifier: AGPL-3.0-only
//
// Small scripts in which everything may lead to everything (DESIGN-M3.md
// §M14): four to eight variables, functions, blocks, switches, loops, tuples
// and objects, each made of the ones before it, half of them requests. The names
// are few (`a`, `b`, `c`, `d` in every function, `i` in every loop), since what
// an operand needs is decided by names (R51). gen-m3c.mjs writes longer
// scripts whose names are all different: it found none of what these did.
//
//   import {generateScript} from './gen-m3c-dense.mjs'
//   node pine-rs/tools/gen-m3c-dense.mjs [seed] [count]      print scripts
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m3c-dense.mjs --charts 60:40,1D:25 --count 1000 --seed 1
//   node pine-rs/tools/slices-m3.mjs --generator gen-m3c-dense.mjs --count 500
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export function generateScript(r) {
  const int = n => Math.floor(r() * n), pick = a => a[int(a.length)], chance = p => r() < p
  const out = ['//@version=6', `indicator("dense"${chance(0.12) ? `, calc_bars_count = ${pick([15, 30])}` : ''})`, 'type T', '    float a', '    float b = 2', '    string s = "x"']
  const given = ['close', 'bar_index', 'volume', 'hl2'], values = [...given], functions = [], objects = []
  const frame = () => pick(['60', '240', '1D', '', '15', 'W', 'D'])
  const ticker = () => pick(['syminfo.tickerid', 'syminfo.tickerid', '""', '"TWSE:2317"', '"TWSE:2330"'])
  const num = (own = []) => {
    const all = [...own, ...values, ...functions.map(f => `${f}(${pick(values.slice(0, 6))})`), ...objects.map(o => `(na(${o}) ? 0 : ${o}.a)`)]
    const x = pick(all), y = pick(all), past = /^\w+$/.test(x) ? `nz(${x}[${1 + int(3)}]) + 1` : x
    return pick([`nz(${x}) + ${y}`, `${x} + 0`, `ta.cum(nz(${x}))`, `(${y} > ${x} ? ${x} : 1)`, past, past, `ta.change(${x})`, `ta.sma(${x}, 3)`, `math.max(nz(${x}), 0) + ta.cum(1)`])
  }
  const rest = () => pick(['', '', '', '', '', `, calc_bars_count = ${pick([6, 11, 25])}`, ', lookahead = barmerge.lookahead_on'])
  const request = e => `request.security(${ticker()}, "${frame()}", ${e}${rest()})`
  const value = own => chance(0.65) ? request(num(own)) : num(own)
  for (let i = 0, n = 4 + int(5); i < n; i++) {
    const v = `v${i}`, k = r()
    if (k < 0.2) { out.push(`${pick(['', 'float '])}${v} = ${value()}`); values.push(v) }
    else if (k < 0.3) {
      const over = chance(0.5)
      out.push(`${v} = switch${over ? ' bar_index % 2' : ''}`, `    ${over ? '0' : `${pick(values)} > ${pick(values)}`} => ${value()}`,
        `    ${over ? '1' : 'close > open'} =>`, `        q = ${num()}`, `        ${value(['q'])}`, '    => 1.0')
      values.push(v)
    } else if (k < 0.4) {
      out.push(`${v} = 0.0`, `for i = 0 to ${chance(0.5) ? '2' : `int(nz(${request(num())})) % 3`}`, '    if i == 1', `        ${pick(['continue', 'break'])}`, `    ${v} += nz(${value()})`)
      values.push(v)
    } else if (k < 0.5) {
      out.push(`float ${v} = 0.0`, `if ${num()} > ${pick(values)}`, `    ${v} := ${value()}`, `else if ${pick(values)} > 1`, `    ${v} := ${value()}`)
      values.push(v)
    } else if (k < 0.6) {
      const [a, b] = [`x${i}`, `y${i}`]
      out.push(`[${a}, ${b}] = ${request(`[${num()}, ${num()}]`)}`)
      values.push(a, b)
    } else if (k < 0.7) { out.push(`o${i} = ${request(`T.new(${num()}, ${num()})`)}`); objects.push(`o${i}`) }
    else if (k < 0.75) { out.push(`var ${v} = 0.0`, `${v} += nz(${num()})`); values.push(v) }
    else {
      const [a, b, c] = ['a', 'b', 'c', 'd'].sort(() => r() - 0.5), kind = r(), f = `f${i}`
      out.push(kind < 0.15 ? `method ${f}(float p) =>` : kind < 0.4 ? `${f}(float p) =>` : `${f}(p) =>`,
        `    var ${a} = 0`, `    ${a} += 1`, `    ${b} = ${value([a, 'p'])}`)
      if (chance(0.35)) out.push(`    if ${num([b])} > 1`, `        ${b} := ${value([a, b, 'p'])}`)
      if (chance(0.3)) out.push(`    [${c}, z] = ${request(`[${num([a, b])}, ${num(['p'])}]`)}`)
      else out.push(`    ${c} = ${num([a, b, 'p'])}`)
      out.push(`    ${pick([c, `nz(${b}) + nz(${c})`, `nz(${b}) + nz(${c})`, `${a} + p`])}`)
      functions.push(f)
    }
  }
  for (const v of values.slice(given.length)) out.push(`plot(${v})`)
  for (const f of functions) if (chance(0.8)) out.push(`plot(${f}(${pick(values.slice(0, 6))}))`)
  for (const o of objects) out.push(`plot(na(${o}) ? -1 : ${o}.a + ${o}.b)`)
  return out.join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const seed = +(process.argv[2] ?? 1), count = +(process.argv[3] ?? 3)
  for (let i = 0; i < count; i++) console.log(`// ---- ${i}\n${generateScript(random(seed * 100003 + i))}`)
}
