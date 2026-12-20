// SPDX-License-Identifier: AGPL-3.0-only
//
// A grammar-based generator of M2 phase-1 scripts (DESIGN.md §3 phase 1):
// global declarations (some typed), := and compound assignments, and plots
// of expressions of depth ≤ 6 mixing int, float, na, bool, strings and
// colours, every operator (with right-nested groups that PineTS
// re-associates), comparisons with values within 1e-10, and/or/not, ?:, the
// built-in series and barstate, na/nz/int/float/bool and the stateless
// math.* functions. A few mixed-type expressions exercise JavaScript's
// coercions; a few constant divisions by zero and out-of-range
// math.round precisions exercise the compile checks.
//
//   import {generateScript} from './gen-phase1.mjs'
//   const source = generateScript(random(seed), index)
//
//   node pine-rs/tools/gen-phase1.mjs [seed] [count]     print scripts

import path from 'node:path'
import {fileURLToPath} from 'node:url'

export function generateScript(r, index = 0, {maxDepth = 6} = {}) {
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const vars = []
  const varsOf = type => vars.filter(v => v.type === type || (type === 'float' && v.type === 'int'))

  const intLiterals = ['0', '1', '2', '3', '7', '10', '100', '5000', '2147483647', '9007199254740993', '86400000', '12']
  const floatLiterals = ['0.1', '0.2', '0.3', '0.5', '1.5', '2.5', '-0.5', '1e-7', '1e-10', '5e-11', '1.0000000001', '1e300', '-0.0',
    '1.7976931348623157e308', '3.14159', '123456789.123456789', '0.0', '1e21', '2.0', '1.005', '0.045', '1e-320']
  const floatSeries = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']
  const intSeries = ['bar_index', 'time', 'time_close', 'last_bar_index', 'last_bar_time']
  const barstates = ['isfirst', 'islast', 'ishistory', 'isrealtime', 'isnew', 'isconfirmed', 'islastconfirmedhistory']
  const strings = ['"a"', '""', '"1.5"', '" 2 "', '"abc"', '"0x1F"', '"-Infinity"', '"1e3"', '"NaN"', '"b"', '"A"', '"é"', '"😀"']
  const colors = ['color.red', 'color.green', 'color.blue', 'color.aqua', 'color.black', 'color.white', 'color.yellow',
    'color.gray', 'color.orange', 'color.teal', '#FF0000', '#00ff00', '#12345678', '#abcdef00', '#ABCDEF80']
  const unaryMath = ['abs', 'ceil', 'floor', 'round', 'sign', 'sqrt', 'exp', 'log', 'log10', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'todegrees', 'toradians']

  // A "near" pair: two numbers within 1e-10 for the comparison tolerance.
  const near = () => pick([['1', '1.0000000001'], ['0.1 + 0.2', '0.3'], ['close', 'close + 1e-10'], ['close', 'close + 1.5e-10'], ['1e-10', '0'], ['open', 'open - 5e-11']])

  function leaf(type) {
    switch (type) {
      case 'int': {
        const own = varsOf('int').filter(v => v.type === 'int')
        if (own.length && chance(0.3)) return pick(own).name
        if (chance(0.35)) return pick(intSeries)
        return pick(intLiterals)
      }
      case 'float': {
        const own = varsOf('float')
        if (own.length && chance(0.3)) return pick(own).name
        const k = r()
        if (k < 0.35) return pick(floatSeries)
        if (k < 0.45) return pick(intSeries)
        if (k < 0.5) return 'na'
        if (k < 0.55) return pick(['math.pi', 'math.e', 'math.phi', 'math.rphi'])
        if (k < 0.75) return pick(floatLiterals)
        return pick(intLiterals)
      }
      case 'bool': {
        const own = varsOf('bool')
        if (own.length && chance(0.3)) return pick(own).name
        if (chance(0.3)) return 'barstate.' + pick(barstates)
        return pick(['true', 'false'])
      }
      case 'string': {
        const own = varsOf('string')
        if (own.length && chance(0.3)) return pick(own).name
        return pick(strings)
      }
      case 'color': {
        const own = varsOf('color')
        if (own.length && chance(0.3)) return pick(own).name
        return chance(0.08) ? 'na' : pick(colors)
      }
    }
  }

  function gen(type, depth) {
    if (depth >= maxDepth || chance(depth === 0 ? 0.1 : 0.25 + depth * 0.08)) return leaf(type)
    const d = depth + 1
    switch (type) {
      case 'int':
      case 'float': {
        const k = r()
        if (k < 0.32) {
          const op = pick(type === 'int' ? ['+', '-', '*', '%', '+', '-'] : ['+', '-', '*', '/', '%', '+', '*', '/'])
          const a = gen(type, d), b = gen(type, d)
          // A right-nested group of the same precedence: PineTS re-associates it.
          if (chance(0.3)) {
            const op2 = pick(['+', '-', '*', '/', '%'])
            return `${a} ${op} (${b} ${op2} ${gen(type, d)})`
          }
          if (op === '/' && chance(0.03)) return `${a} / ${pick(['0', '(1 - 1)', '0.0', '(2 * 0)', 'int(0.5)', 'math.max(0, -1)'])}`
          return chance(0.5) ? `(${a} ${op} ${b})` : `${a} ${op} ${b}`
        }
        if (k < 0.4) return chance(0.85) ? `-${wrap(gen(type, d))}` : `+${wrap(gen(type, d))}`
        if (k < 0.5) return `(${gen('bool', d)} ? ${gen(type, d)} : ${gen(type, d)})`
        if (k < 0.72) {
          const f = type === 'int' ? pick(['abs', 'ceil', 'floor', 'round']) : pick(unaryMath)
          if (type === 'int' && f === 'abs') return `math.abs(${gen('int', d)})`
          if (f === 'round' && type === 'float' && chance(0.5)) {
            const precision = chance(0.9) ? pick(['0', '1', '2', '3', '5', '10', '100']) : pick(['101', '-1', '1.5', '2.5', 'na'])
            return `math.round(${gen('float', d)}, ${precision})`
          }
          return `math.${f}(${gen(type === 'int' && ['ceil', 'floor', 'round', 'abs'].includes(f) ? 'float' : 'float', d)})`
        }
        if (k < 0.8) {
          const f = type === 'int' ? pick(['max', 'min']) : pick(['max', 'min', 'avg', 'pow'])
          if (f === 'pow') return `math.pow(${gen('float', d)}, ${chance(0.5) ? pick(['2', '0.5', '3', '-1', '0', '1e3', '0.1']) : gen('float', d)})`
          const n = 2 + Math.floor(r() * 3)
          return `math.${f}(${Array.from({length: n}, () => gen(type, d)).join(', ')})`
        }
        if (k < 0.86) return chance(0.5) ? `nz(${gen(type, d)})` : `nz(${gen(type, d)}, ${gen(type, d)})`
        if (k < 0.9) return `int(${gen('float', d)})`
        if (k < 0.93 && type === 'float') return `float(${gen(type, d)})`
        if (k < 0.96 && type === 'float') {
          // JavaScript coercions: a bool or a string in arithmetic.
          return pick([`(${gen('bool', d)} ? 1 : 0) + ${gen(type, d)}`, `(true + ${gen(type, d)})`, `(${gen(type, d)} * false)`, `(-true)`])
        }
        return leaf(type)
      }
      case 'bool': {
        const k = r()
        if (k < 0.35) {
          const op = pick(['==', '!=', '<', '<=', '>', '>='])
          if (chance(0.15)) { const [a, b] = near(); return `${a} ${op} ${b}` }
          if (chance(0.08)) return `${gen('string', d)} ${op} ${gen('string', d)}`
          if (chance(0.05)) return `${gen('bool', d)} ${pick(['==', '!='])} ${gen('bool', d)}`
          if (chance(0.03)) return `${gen('float', d)} ${op} ${pick(['true', 'false', 'barstate.isfirst'])}`
          if (chance(0.04)) return `${gen('color', d)} ${pick(['==', '!='])} ${gen('color', d)}`
          if (chance(0.06)) return `${gen('float', d)} ${op} (${gen('float', d)} ${pick(['==', '!=', '<', '>='])} ${gen('float', d)})`
          return `${gen('float', d)} ${op} ${gen('float', d)}`
        }
        if (k < 0.6) {
          const op = pick(['and', 'or'])
          if (chance(0.3)) return `${gen('bool', d)} ${op} (${gen('bool', d)} ${pick(['and', 'or'])} ${gen('bool', d)})`
          return `(${gen('bool', d)} ${op} ${gen('bool', d)})`
        }
        if (k < 0.7) return `not ${wrap(gen('bool', d))}`
        if (k < 0.8) return `na(${chance(0.8) ? gen('float', d) : gen('string', d)})`
        if (k < 0.85) return `bool(${gen('float', d)})`
        if (k < 0.92) return `(${gen('bool', d)} ? ${gen('bool', d)} : ${gen('bool', d)})`
        return leaf('bool')
      }
      case 'string': {
        const k = r()
        if (k < 0.4) return `${gen('string', d)} + ${gen('string', d)}`
        // A literal na branch of a string ?: is written "" by the engine.
        if (k < 0.55) return `(${gen('bool', d)} ? ${chance(0.2) ? 'na' : gen('string', d)} : ${chance(0.2) ? 'na' : gen('string', d)})`
        if (k < 0.62) return `nz(${gen('string', d)}, ${gen('string', d)})`
        return leaf('string')
      }
      case 'color': {
        if (chance(0.4)) return `(${gen('bool', d)} ? ${gen('color', d)} : ${gen('color', d)})`
        return leaf('color')
      }
    }
  }
  const wrap = e => /^[\w.#"]+$/.test(e) ? e : `(${e})`

  const lines = ['//@version=6']
  const declArgs = [`"G${index}"`]
  if (chance(0.3)) declArgs.push(`overlay=${pick(['true', 'false'])}`)
  if (chance(0.2)) declArgs.push(`format=format.${pick(['price', 'volume', 'percent', 'inherit', 'mintick'])}`)
  if (chance(0.2)) declArgs.push(`precision=${pick(['0', '2', '4', '8'])}`)
  if (chance(0.1)) declArgs.splice(1, 0, `"S${index}"`)
  lines.push(`indicator(${declArgs.join(', ')})`)

  const types = ['float', 'float', 'float', 'int', 'bool', 'bool', 'string', 'color']
  const declarations = 2 + Math.floor(r() * 7)
  for (let i = 0; i < declarations; i++) {
    const type = pick(types)
    const name = `v${i}`
    // string/colour variables declared na (PineTS writes "" for a string one).
    const value = (type === 'string' || type === 'color') && chance(0.08) ? 'na' : gen(type, 0)
    const annotation = value === 'na' || chance(0.25) ? {int: 'int ', float: pick(['float ', 'series float ']), bool: 'bool ', string: 'string ', color: 'color '}[type] : ''
    // An int-annotated variable holds an int expression; a float one may hold an int.
    lines.push(`${annotation}${name} = ${value}`)
    vars.push({name, type})
    // Reassignments of the same type, compound operators on numbers and strings.
    if (chance(0.35)) {
      if (type === 'int' || type === 'float') {
        const op = pick([':=', '+=', '-=', '*=', '/=', '%='])
        lines.push(`${name} ${op} ${gen(op === '/=' || type === 'float' ? 'float' : 'int', 1)}`)
        if (op === '/=' || (op === '*=' && type === 'int')) vars[vars.length - 1].type = 'float'
      } else if ((type === 'string' || type === 'color') && chance(0.3)) lines.push(`${name} := na`)
      else if (type === 'string' && chance(0.5)) lines.push(`${name} += ${gen('string', 2)}`)
      else lines.push(`${name} := ${gen(type, 1)}`)
    }
  }
  const plots = 1 + Math.floor(r() * 5)
  const titles = ['"A"', '"B"', '"1"', '"10"', '" T "', '""', '"t"', '"Plot A"', '"x  y"']
  for (let i = 0; i < plots; i++) {
    const seriesType = chance(0.85) ? pick(['float', 'int']) : pick(['bool', 'string', 'mixed'])
    const series = seriesType === 'mixed' ? pick([`${gen('string', 2)} * ${gen('float', 2)}`, `${gen('string', 2)} + ${gen('float', 2)}`, `-${wrap(gen('string', 2))}`, `${gen('float', 2)} - ${gen('string', 2)}`, `${gen('string', 2)} / ${gen('bool', 2)}`])
      : chance(0.5) && vars.length ? pick(vars.filter(v => v.type !== 'color').length ? vars.filter(v => v.type !== 'color') : vars).name : gen(seriesType, 1)
    const args = [series]
    const title = chance(0.6) ? pick(titles) : undefined
    const color = chance(0.5) ? gen('color', 3) : undefined
    const width = chance(0.2) ? pick(['1', '2', '3', '2.5', '0']) : undefined
    if (chance(0.5)) {
      if (title) args.push(title)
      if (color) { if (!title) args.push(`color=${color}`); else args.push(color) }
      if (width) args.push(title && color ? width : `linewidth=${width}`)
    } else {
      if (title) args.push(`title=${title}`)
      if (color) args.push(`color=${color}`)
      if (width) args.push(`linewidth=${width}`)
    }
    lines.push(`plot(${args.join(', ')})`)
  }
  return lines.join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const [seed = '1', count = '3'] = process.argv.slice(2)
  for (let i = 0; i < +count; i++) {
    console.log(`// ---- script ${i}`)
    console.log(generateScript(random(+seed * 100003 + i), i))
  }
}
