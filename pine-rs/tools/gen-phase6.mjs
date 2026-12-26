// SPDX-License-Identifier: AGPL-3.0-only
//
// A grammar-based generator of M2 phase-6 scripts (DESIGN.md §3 phase 6):
// the scripts of gen-phase5.mjs with calls of the stateful built-ins
// (`ta.*`, `fixnan`) wherever a number or a condition can be: random
// lengths (small ints mostly; 0, 1, negative, fractional, na, above 5000,
// computed), sources with runs of na and ±Infinity (seed globals), history
// arguments (`close[1]`), named arguments; inside `?:` branches and the
// right side of `and`/`or` (a call that misses bars), in loops (the same
// site evaluated several times a bar), in functions called from several
// places (one state per call path); error paths (`ta.change`/`mom`/`roc`
// lengths: RE10001, RE10003, RE10004; `Invalid array length`).
//
// gen-order.mjs adds statements about the order of the calls at the end,
// gen-history.mjs histories of calls that give strings and objects.
//
// The phase-5 part:
// A grammar-based generator of M2 phase-5 scripts (DESIGN.md §3 phase 5):
// the scripts of gen-phase4.mjs (user functions) with strings and colours
// everywhere: `str.*` (tostring with and without format patterns, format,
// length, pos, contains, startswith, endswith, upper, lower, trim,
// substring, repeat, replace, replace_all, tonumber), `color.*` (new with
// constant and computed shades and transparencies — the constant ones are
// folded, §4 T46 —, rgb with out-of-range components, from_gradient, r, g,
// b, t, the constants and literals), string and colour variables, history
// of strings, `?:` and if/switch values of both types, functions taking
// and returning strings and colours (one expression or a body ending in
// one), and error paths: str.substring out of range (RE10124), str.repeat
// with a negative or huge count (RE10126, the size limit, `Invalid array
// length`), inside functions too (the frames `at f():L at #main():L`).
// Arrays (float, int and string): `array.new<float>`, `array.new_*`,
// `array.from` (of ints: an int array), `array.copy`, `str.split`; method
// calls and namespace calls (get with negative and out-of-range indices,
// set, push, unshift, pop, shift, insert, remove, clear, reverse, sort,
// fill, concat, first, last, size, sum, avg, min, max, indexof, includes,
// join), `str.tostring`/`str.format` of arrays, `for x in a` and
// `for [i, x] in a` (never writing the iterated array), na arrays (RE10052).
// User-defined types (`type T` with and without defaults of every field
// type, `T.new` positional and named, field reads and assignments `:=`
// and `+=` — guarded where the type checker types the object, plain on a
// `copy()` —, `copy()`, the history of objects and fields, na objects) and
// enums (titled and untitled members, `str.tostring`, `==`, switch),
// user methods (`method m(T this, float d)`), maps (`map.new<K, V>`, put,
// get, contains, remove, clear, keys, values, `for [k, v] in m` with
// removals inside the loop).
// Every global is plotted: strings and colours as the plot's value (the raw
// plots carry the text), some colours as a plot's colour, arrays through
// str.tostring.
//
// The phase-4 part:
// the scripts of gen-phase23.mjs plus user functions. Functions are declared
// after the seed globals, with one to three parameters (int, float, bool;
// some annotated, trailing ones with literal defaults), bodies built from the
// same statements (var and plain declarations, history references of the
// parameters, of the globals and of bar_index — captured at entry —, if,
// switch, loops) and a last statement returning a value of the function's
// type: an expression, a declaration, an assignment, an if/else chain (else
// omitted for numbers: NaN), a switch, or a tuple. Calls appear wherever an
// expression of the function's type can: in declarations, in ?: branches
// (conditional calls), in if blocks and loops (a loop's calls share one
// path), inside other functions (wrappers), as arguments of calls, with
// named and defaulted arguments; tuple functions in tuple declarations.
//
// Built on gen-phase23.mjs (phases 2 and 3): the phase-1 expressions plus the history operator
// (literal, dynamic, fractional, na, negative and too-large offsets, on
// variables, built-ins, expression records, loop counters and locals, inside
// and outside conditional blocks), var/varip with re-assignment patterns,
// tuple declarations, and the control flow: if/else if/else statements,
// if-expressions of every form (one expression, statements, declaration and
// assignment, else-less bool/string/number), switch with and without
// discriminant (values and statements, with and without default), for loops
// with literal and dynamic bounds and steps, while loops, break/continue,
// loops used as values (var included), loop-carried values, once.
//
// Every global variable is plotted at the end, so the JavaScript engine's
// dead-code removal (DESIGN.md §1.11.4) has nothing observable to remove;
// loops always write a global.
//
//   import {generateScript} from './gen-phase6.mjs'
//   const source = generateScript(random(seed), index)
//
//   node pine-rs/tools/gen-phase6.mjs [seed] [count]     print scripts
//   node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase6.mjs --trace ...

import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {typedNa} from './typed-na.mjs'
import {historyTail} from './gen-history.mjs'
import {scopeTail} from './gen-scopes.mjs'
import {orderTail} from './gen-order.mjs'

export function generateScript(r, index = 0, {maxDepth = 4} = {}) {
  let noTa = false
  let taDepth = 0
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const int = n => Math.floor(r() * n)

  // Scopes: each {vars: [{name, type, kind}], local: bool}. kind: 'slot',
  // 'local' (a JavaScript let inside an IIFE), 'counter'.
  const scopes = [{vars: [], local: false}]
  const globals = []
  let serial = 0
  const fresh = prefix => `${prefix}${serial++}`
  const visible = () => scopes.flatMap(s => s.vars)
  const varsOf = (type, kinds = ['slot', 'local', 'counter']) => visible().filter(v => kinds.includes(v.kind) &&
    (v.type === type || (type === 'float' && v.type === 'int')))
  const inLocal = () => scopes.some(s => s.local)
  let loopDepth = 0
  let iifeLoop = false
  // User functions declared so far: {name, params: [{name, type, annotated,
  // def}], ret: 'float'|'int'|'bool'|'tuple2'}; the one being generated.
  const functions = []
  let current = null
  const callable = type => functions.filter(f => f !== current && (f.ret === type || (type === 'float' && f.ret === 'int')))

  const intLiterals = ['0', '1', '2', '3', '7', '10', '100', '5000', '86400000', '12']
  const floatLiterals = ['0.1', '0.5', '1.5', '2.5', '-0.5', '1e-7', '1e-10', '1.0000000001', '1e300', '-0.0', '3.14159', '0.0', '2.0']
  const floatSeries = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']
  const intSeries = ['bar_index', 'time', 'time_close', 'last_bar_index']
  const barstates = ['isfirst', 'islast', 'ishistory', 'isrealtime', 'isnew', 'isconfirmed', 'islastconfirmedhistory']
  const strings = ['"a"', '""', '"1.5"', '"abc"', '"b"', '"é"', '" 7 "', '"-3"', '"12.50"', '".5"', '"5."', '"1e3"',
    '"a,b"', '"中文"', '"x y"', '"AbC"', '"\'q\'"', '"{0}"', '"l"']
  const colors = ['color.red', 'color.green', 'color.blue', '#FF0000', '#00ff00', '#12345678', 'color.white', 'color.black',
    'color.teal', '#00000000', '#ABCDEF80']
  const tostringFormats = ['"#.##"', '"0.000"', '"#,###.##"', 'format.percent', 'format.volume', 'format.price',
    'format.inherit', 'format.mintick', '"#"', '"0.00%"', '"$#,##0.00"', '"\'x\'#.#"', '""', '"#.#####"', '"0"', '"#,##0"', '"000.0"', '"#.#E0"']
  const formatPatterns = ['"{0}"', '"{0} {1}"', '"{0,number,#.##}"', '"{0,number,integer}"', '"{1,number,percent}"',
    '"\'{0}\' {0}"', '"{0,number,currency}"', '"{2}"', '"{0,number,0.0}|{1}"', '"a{0}b{1}c"', '"{1} {0,number}"', '"{0,date,yyyy-MM-dd HH:mm}"', '"{0,time,HH:mm:ss.SSS}|{1,date}"']
  const unaryMath = ['abs', 'ceil', 'floor', 'round', 'sign', 'sqrt', 'exp', 'log', 'sin', 'cos', 'atan']

  // ---------------------------------------------------------------------
  // The stateful built-ins (M2 phase 6).

  // A length: small ints mostly; sometimes computed, 0, negative,
  // fractional, na or beyond 5000.
  function taLength(kind = 'any') {
    const k = r()
    if (k < 0.68) return pick(['1', '2', '2', '3', '3', '4', '5', '7', '10', '14', '20'])
    if (kind === 'const') return pick(['1', '2', '5', 'na', '2.5', '0', '-1'])
    if (k < 0.8) {
      const own = varsOf('int').filter(v => v.type === 'int' && v.kind !== 'counter')
      if (own.length && chance(0.5)) return `math.abs(${pick(own).name}) % 8 + 1`
      return pick(['bar_index % 5 + 1', 'bar_index % 3', '(bar_index % 4 + 1) * 2'])
    }
    if (k < 0.84 && kind !== 'int') return pick(['2.5', '1.5', '0.5', '3.0'])
    if (k < 0.97) return pick(['0', '-1', 'na', '6000', '5001', '5000', '300'])
    const counters = varsOf('int', ['counter'])
    return counters.length ? `${pick(counters).name} + 1` : '2'
  }

  // A source: a price series (sometimes a history of one), the seed
  // globals with na and ±Infinity runs, or any number.
  function taSource(d) {
    const k = r()
    if (k < 0.28) return pick(floatSeries)
    if (k < 0.45) return pick(['srcNa', 'srcInf', 'srcFlat', 'srcNa', 'srcInf'])
    if (k < 0.55) return `${pick(floatSeries)}[${pick(['1', '2', '1'])}]`
    if (k < 0.62) {
      const own = visible().filter(v => v.kind === 'slot' && (v.type === 'float' || v.type === 'int'))
      if (own.length) return chance(0.7) ? pick(own).name : `${pick(own).name}[1]`
    }
    if (k < 0.66) return 'bar_index'
    // `time` and the right edge's series are refused as sources (§4 T114).
    const g = gen('float', d + 1)
    return /^(time|time_close|last_bar_index|last_bar_time)(\[.*\])?$/.test(g) ? 'hl2' : g
  }

  const taBiased = () => chance(0.5) ? '' : `, ${chance(0.3) ? 'biased = ' : ''}${pick(['true', 'false', 'close > open'])}`

  // A call of a stateful built-in returning `type`.
  function taCall(type, d) {
    taDepth++
    try {
      const src = () => taSource(d)
      const n = kind => taLength(kind)
      const named = (f, a, b) => chance(0.12) ? `${f}(source = ${a}, length = ${b})` : `${f}(${a}, ${b})`
      if (type === 'bool') {
        const k = r()
        if (k < 0.5) return `ta.${pick(['crossover', 'crossunder', 'cross'])}(${src()}, ${chance(0.3) ? pick(['100', '0', 'open', 'srcNa']) : src()})`
        return named(`ta.${pick(['rising', 'falling'])}`, src(), n('int'))
      }
      if (type === 'int') {
        const k = r()
        if (k < 0.6) return `ta.${pick(['highestbars', 'lowestbars'])}(${chance(0.3) ? '' : src() + ', '}${n('int')})`
        return `ta.barssince(${gen('bool', d + 1)})`
      }
      // The second set of built-ins.
      if (chance(0.35)) {
        const j = r()
        if (j < 0.08) return named(`ta.${pick(['vwma', 'hma'])}`, src(), n())
        if (j < 0.12) return `ta.swma(${src()})`
        if (j < 0.18) return `ta.alma(${src()}, ${n()}, ${pick(['0.85', '0', '1', '0.5', 'na'])}, ${pick(['6', '1', '0', '2.5'])}${chance(0.3) ? ', ' + pick(['true', 'false']) : ''})`
        if (j < 0.25) return `ta.linreg(${src()}, ${n()}, ${pick(['0', '1', '2', '-1'])})`
        if (j < 0.3) return `ta.${pick(['bbw', 'kcw'])}(${src()}, ${n()}, ${pick(['2', '1.5', '0', '-1'])}${chance(0.2) ? ', false' : ''})`.replace('bbw(' , 'bbw(').replace(/ta\.bbw\((.*), false\)$/, 'ta.bbw($1)')
        if (j < 0.36) return `ta.stoch(${src()}, ${pick(['high', 'srcNa', 'close'])}, ${pick(['low', 'srcInf', 'open'])}, ${n()})`
        if (j < 0.42) return named(`ta.${pick(['cci', 'cog', 'median'])}`, src(), n())
        if (j < 0.46) return `ta.mfi(${src()}, ${n()})`
        if (j < 0.5) return pick(['ta.obv', 'ta.obv * 2', 'ta.obv', 'ta.sma(ta.obv, 3)'])
        if (j < 0.55) return `ta.sar(${pick(['0.02', '0.1', '0', '-0.1'])}, ${pick(['0.02', '0.05', '0'])}, ${pick(['0.2', '0.5', '0.01'])})`
        if (j < 0.62) return `ta.${pick(['pivothigh', 'pivotlow'])}(${chance(0.4) ? '' : src() + ', '}${pick(['1', '2', '3', '0', '5'])}, ${pick(['1', '2', '0', '3', '-1'])})`
        if (j < 0.7) return named(`ta.${pick(['percentrank', 'range'])}`, src(), chance(0.9) ? n() : pick(['0', 'na', '-2']))
        if (j < 0.76) return `ta.correlation(${src()}, ${src()}, ${n()})`
        if (j < 0.82) return `ta.tsi(${src()}, ${pick(['5', '13', '1', '2'])}, ${pick(['10', '25', '1', '3'])})`
        if (j < 0.87) return `ta.wpr(${n()})`
        if (j < 0.94) return `ta.change(${gen('bool', d + 1)}${chance(0.3) ? ', 2' : ''}) + 0`
      }
      // The third set.
      if (chance(0.2)) {
        const j = r()
        if (j < 0.15) return `ta.mode(${chance(0.5) ? `math.round(${src()})` : src()}, ${n()})`
        if (j < 0.35) return `ta.${pick(['percentile_linear_interpolation', 'percentile_nearest_rank'])}(${src()}, ${chance(0.9) ? n() : pick(['0', 'na', '-1'])}, ${pick(['0', '30', '50', '75', '100', '120', '-5', 'na', '33.3'])})`
        if (j < 0.45) return `ta.cmo(${src()}, ${n()})`
        if (j < 0.55) return `ta.${pick(['max', 'min'])}(${src()})`
        if (j < 0.65) return pick(['ta.iii', 'ta.wvad', 'ta.accdist', 'ta.nvi', 'ta.pvi', 'ta.pvt', 'ta.wad', 'ta.vwap'])
        if (j < 0.7) return `ta.${pick(['sma', 'ema'])}(${pick(['ta.accdist', 'ta.nvi', 'ta.pvt', 'ta.wad', 'ta.vwap', 'ta.iii', 'ta.iii', 'ta.wvad'])}, ${n()})`
        if (j < 0.9) return `ta.vwap(${src()}${chance(0.5) ? ', ' + gen('bool', d + 1) : ''})`
        if (j < 0.93) return `ta.rci(${src()}, ${n('const')})`
        if (j < 0.95) return `math.sum(${src()}, ${chance(0.85) ? n() : pick(['2.5', '1.5', '0', 'na'])})`
        return pick(['ta.accdist * 2', 'ta.vwap - close', 'ta.nvi + ta.pvi'])
      }
      const k = r()
      if (k < 0.3) return named(`ta.${pick(['sma', 'ema', 'rma', 'wma', 'sma', 'ema'])}`, src(), n())
      if (k < 0.42) {
        const f = pick(['change', 'mom', 'roc', 'change'])
        const len = chance(0.92) ? pick(['1', '2', '3', '5', '10', 'bar_index % 3 + 1']) : pick(['0', '-1', 'na', '6000', '5001', 'bar_index % 4'])
        if (f === 'change' && chance(0.3)) return `ta.change(${src()})`
        return named(`ta.${f}`, src(), len)
      }
      if (k < 0.52) return `ta.${pick(['highest', 'lowest'])}(${chance(0.3) ? '' : src() + ', '}${n()})`
      if (k < 0.62) return `ta.${pick(['stdev', 'variance'])}(${src()}, ${n()}${taBiased()})`
      if (k < 0.67) return named('ta.dev', src(), n())
      if (k < 0.73) return `ta.valuewhen(${gen('bool', d + 1)}, ${src()}, ${pick(['0', '1', '2', '0', '1', '1.5', '-1', 'na', 'bar_index % 3'])})`
      if (k < 0.77) return `ta.cum(${src()})`
      if (k < 0.82) return `ta.rsi(${src()}, ${n('const')})`
      if (k < 0.86) return pick(['ta.tr', 'ta.tr(true)', 'ta.tr(false)', `ta.tr(${gen('bool', d + 1)})`])
      if (k < 0.9) return `ta.atr(${n()})`
      if (k < 0.95) return `fixnan(${src()})`
      return `ta.${pick(['sma', 'ema', 'wma', 'rma'])}(${src()}, ${n()}) - ${src()}`
    } finally {
      taDepth--
    }
  }

  // A history offset: mostly small literals; sometimes dynamic, fractional,
  // na, or out of range (RE10008/RE10007).
  function offset(builtin = false) {
    const k = r()
    if (k < 0.55) return pick(['0', '1', '1', '2', '3', '5', '10'])
    if (k < 0.62) return pick(['1.5', '2.9', '(1)', '0.0'])
    if (k < 0.72) return pick(['bar_index % 4', 'bar_index % 7', 'int(bar_index / 3) % 5'])
    if (k < 0.78) {
      const counters = varsOf('int', ['counter'])
      if (counters.length) return pick(counters).name
      return 'bar_index % 3'
    }
    if (k < 0.82) {
      const own = varsOf('int', ['slot'])
      if (own.length) return `math.abs(${pick(own).name}) % 6`
      return '2'
    }
    if (k < 0.86) return pick(['na', 'int(na)'])
    if (k < 0.9) return pick(['300', '399', '400', '1000'])
    if (k < 0.93) return builtin ? pick(['4999', '5000', '5001', '9999', '10000']) : pick(['4999', '5000'])
    // Errors: rare, they end the run.
    if (k < 0.935) return builtin ? pick(['10001', '-1', 'bar_index - 3']) : pick(['5001', '-1', 'bar_index % 3 - 1', '-0.5'])
    return pick(['1', '2'])
  }

  // A history read of something of `type`.
  function history(type, d, argument = false) {
    const k = r()
    const slots = visible().filter(v => v.kind === 'slot' && v.type === type)
    // Strings and colours: the history of their variables only.
    if (type === 'string' || type === 'color') return slots.length ? `${pick(slots).name}[${pick(['1', '0', '2', 'bar_index % 3'])}]` : leaf(type)
    if (k < 0.45 && slots.length) return `${pick(slots).name}[${offset()}]`
    if (k < 0.6 && (type === 'float' || type === 'int')) {
      const s = type === 'int' ? pick(['bar_index', 'time']) : pick(floatSeries)
      return `${s}[${offset(true)}]`
    }
    if (k < 0.7 && argument) {
      // A loop counter or a local in an argument: a record (`$.param(i, n)`).
      const locals = visible().filter(v => (v.kind === 'counter' || v.kind === 'local') && v.type === type)
      if (locals.length) return `${pick(locals).name}[${pick(['0', '1', '2'])}]`
    }
    if (k < 0.82 && type !== 'string') {
      // The past of an expression with `(o[1]).f` in it is an error in JavaScript (DESIGN.md §4.17).
      const e = recordExpr(type, d + 1), n = pick(['1', '2', '0', 'bar_index % 3', '4'])
      return /\]\)?\.\w/.test(e) ? `(${e})` : `(${e})[${n}]`
    }
    // The history of a literal (DESIGN.md §4 T58), rare.
    if (k < 0.84 && type !== 'string') {
      const literal = type === 'bool' ? pick(['true', 'false']) : pick(['5', '1.5', '-2'])
      // The end of the script since M7 (CE10167).
      return chance(0.04) ? `(${literal})[${pick(['0', '1', '2'])}]` : literal
    }
    if (slots.length) return `${pick(slots).name}[${pick(['1', '2'])}]`
    return type === 'bool' ? `(close > open)[1]` : type === 'string' ? '"s"' : `close[1]`
  }

  // An expression recorded by `(expr)[n]`: a binary operation (a literal, a
  // name or a conditional are not records).
  function recordExpr(type, d) {
    if (type === 'bool') return `${gen('float', d)} ${pick(['>', '<', '>=', '!='])} ${gen('float', d)}`
    return `${gen(type, d)} ${pick(['+', '-', '*'])} ${gen(type, d)}`
  }

  // A near pair for the comparison tolerance.
  const near = () => pick([['1', '1.0000000001'], ['0.1 + 0.2', '0.3'], ['close', 'close + 1e-10'], ['open', 'open - 5e-11']])

  function leaf(type) {
    switch (type) {
      case 'int': {
        const own = varsOf('int').filter(v => v.type === 'int')
        if (own.length && chance(0.4)) return pick(own).name
        if (chance(0.35)) return pick(intSeries)
        return pick(intLiterals)
      }
      case 'float': {
        const own = varsOf('float')
        if (own.length && chance(0.4)) return pick(own).name
        const k = r()
        if (k < 0.4) return pick(floatSeries)
        if (k < 0.48) return pick(intSeries)
        if (k < 0.53) return 'na'
        if (k < 0.75) return pick(floatLiterals)
        return pick(intLiterals)
      }
      case 'bool': {
        const own = varsOf('bool')
        if (own.length && chance(0.4)) return pick(own).name
        if (chance(0.3)) return 'barstate.' + pick(barstates)
        return pick(['true', 'false'])
      }
      case 'string': {
        const own = varsOf('string')
        if (own.length && chance(0.4)) return pick(own).name
        return pick(strings)
      }
      case 'color': {
        const own = varsOf('color')
        if (own.length && chance(0.3)) return pick(own).name
        return pick(colors)
      }
    }
  }

  function gen(type, depth = 0) {
    if (depth >= maxDepth || chance(depth === 0 ? 0.15 : 0.3 + depth * 0.1)) return leaf(type)
    const d = depth + 1
    switch (type) {
      case 'int':
      case 'float': {
        if (taDepth < 2 && !noTa && chance(0.22)) { const t = taCall(type, d); if (t) return t }
        const k = r()
        if (k < 0.28) {
          const op = pick(type === 'int' ? ['+', '-', '*', '%', '+'] : ['+', '-', '*', '/', '%', '+'])
          if (chance(0.2)) return `${gen(type, d)} ${op} (${gen(type, d)} ${pick(['+', '-', '*'])} ${gen(type, d)})`
          return chance(0.5) ? `(${gen(type, d)} ${op} ${gen(type, d)})` : `${gen(type, d)} ${op} ${gen(type, d)}`
        }
        if (k < 0.5) return history(type, d)
        if (k < 0.55) return `-${wrap(gen(type, d))}`
        if (k < 0.63) return `(${gen('bool', d)} ? ${gen(type, d)} : ${gen(type, d)})`
        if (k < 0.72) {
          if (type === 'int') return `math.${pick(['abs', 'ceil', 'floor', 'round'])}(${gen(pick(['int', 'float']), d)})`
          return `math.${pick(unaryMath)}(${gen('float', d)})`
        }
        if (k < 0.77) return `math.${pick(['max', 'min'])}(${gen(type, d)}, ${gen(type, d)})`
        if (k < 0.88) {
          const inner = chance(0.6) ? history(type, d, true) : gen(type, d)
          return chance(0.6) ? `nz(${inner})` : `nz(${inner}, ${gen(type, d)})`
        }
        if (k < 0.9) return `int(${gen('float', d)})`
        if (k < 0.91) { const a = arrayRead(type, d); if (a) return a }
        if (k < 0.92) { const f = fieldRead(type, d); if (f) return f }
        if (k < 0.925) { const m = mapRead(type, d); if (m) return m }
        if (k < 0.93) { const m = matrixRead(type, d); if (m) return m }
        if (k < 0.95) {
          // String and colour measures.
          if (type === 'int') return chance(0.6) ? `str.length(${gen('string', d)})` : `str.pos(${gen('string', d)}, ${pick(['"a"', '"b"', '""', '"l"', '"5"'])})`
          return chance(0.4) ? `str.tonumber(${gen('string', d)})` : `color.${pick(['r', 'g', 'b', 't'])}(${gen('color', d)})`
        }
        if (k < 0.99) { const c = call(type, d); if (c) return c }
        return leaf(type)
      }
      case 'bool': {
        if (taDepth < 2 && !noTa && chance(0.18)) { const t = taCall('bool', d); if (t) return t }
        const k = r()
        if (k < 0.35) {
          const op = pick(['==', '!=', '<', '<=', '>', '>='])
          if (chance(0.12)) { const [a, b] = near(); return `${a} ${op} ${b}` }
          return `${gen('float', d)} ${op} ${gen('float', d)}`
        }
        if (k < 0.5) return `(${gen('bool', d)} ${pick(['and', 'or'])} ${gen('bool', d)})`
        if (k < 0.57) return `not ${wrap(gen('bool', d))}`
        if (k < 0.65) return `na(${gen('float', d)})`
        if (k < 0.75) return history('bool', d)
        if (k < 0.8) return `(${gen('bool', d)} ? ${gen('bool', d)} : ${gen('bool', d)})`
        if (k < 0.815) { const a = arrayRead('bool', d); if (a) return a }
        if (k < 0.82) { const f = fieldRead('bool', d); if (f) return f }
        if (k < 0.822) { const m = mapRead('bool', d); if (m) return m }
        if (k < 0.83 && enums.length) { const e = pick(enums); return `${e.name}.${pick(e.members)} ${pick(['==', '!='])} ${e.name}.${pick(e.members)}` }
        if (k < 0.85) return `str.${pick(['contains', 'startswith', 'endswith'])}(${gen('string', d)}, ${pick(['"a"', '""', '"b"', '"1"', '"é"'])})`
        if (k < 0.88) return chance(0.5) ? `${gen('string', d)} ${pick(['==', '!='])} ${gen('string', d)}` : `${gen('color', d)} ${pick(['==', '!='])} ${gen('color', d)}`
        if (k < 0.93) { const c = call('bool', d); if (c) return c }
        return leaf('bool')
      }
      case 'string': {
        const k = r()
        if (k < 0.18) return `${gen('string', d)} + ${gen('string', d)}`
        if (k < 0.26) return `(${gen('bool', d)} ? ${chance(0.2) ? 'na' : gen('string', d)} : ${chance(0.2) ? 'na' : gen('string', d)})`
        if (k < 0.32) {
          const slots = visible().filter(v => v.kind === 'slot' && v.type === 'string')
          if (slots.length) return `${pick(slots).name}[${pick(['1', '0', '2'])}]`
        }
        if (k < 0.5) {
          const x = chance(0.8) ? gen(pick(['float', 'float', 'int']), d) : chance(0.5) ? gen('bool', d) : gen('string', d)
          return chance(0.5) ? `str.tostring(${x})` : `str.tostring(${x}, ${pick(tostringFormats)})`
        }
        if (k < 0.58) {
          const n = 1 + int(3)
          const args = Array.from({length: n}, () => gen(pick(['float', 'int', 'string', 'bool', 'float']), d))
          return `str.format(${pick(formatPatterns)}, ${args.join(', ')})`
        }
        if (k < 0.64) return `str.${pick(['upper', 'lower', 'trim'])}(${gen('string', d)})`
        if (k < 0.72) {
          // Positions: mostly valid, sometimes out of range (RE10124).
          const pos = () => chance(0.95) ? pick(['0', '0', '1', 'bar_index % 2', '1.5', 'na']) : pick(['-1', '9', 'bar_index % 5 - 1'])
          const src = () => chance(0.8) ? `${gen('string', d)} + "abcdef"` : gen('string', d)
          return chance(0.4) ? `str.substring(${src()}, ${pos()})` : `str.substring(${src()}, ${pos()}, ${pick(['2', '3', '5', 'bar_index % 4 + 2', '100', 'na'])})`
        }
        if (k < 0.78) {
          const count = chance(0.95) ? pick(['0', '1', '2', '3', 'bar_index % 3', '2.0']) : pick(['-1', 'bar_index % 4 - 2', '2.5', 'na', '60000'])
          return chance(0.5) ? `str.repeat(${gen('string', d)}, ${count})` : `str.repeat(${gen('string', d)}, ${count}, ${pick(['","', '""', '" "', '"-"'])})`
        }
        if (k < 0.84) return `str.replace(${gen('string', d)}, ${pick(['"a"', '""', '"b"', '"l"', '","'])}, ${pick(['"_"', '""', '"xy"'])}${chance(0.5) ? ', ' + pick(['0', '1', '2', '-1', '1.5', 'na', 'bar_index % 3']) : ''})`
        if (k < 0.9) return `str.replace_all(${gen('string', d)}, ${pick(['"a"', '""', '"b"', '" "', '","'])}, ${pick(['"_"', '""', '"$&"', '"zz"'])})`
        if (k < 0.93) { const a = arrayRead('string', d); if (a) return a }
        if (k < 0.935) { const f = fieldRead('string', d); if (f) return f }
        if (k < 0.94) { const m = mapRead('string', d); if (m) return m }
        if (k < 0.945) { const m = matrixRead('string', d); if (m) return m }
        if (k < 0.95) { const e = enumValue(); if (e) return `str.tostring(${e})` }
        if (k < 0.97) {
          // `str.format_time` in the zones the engine models.
          const t = pick(['time', 'time_close', 'time[1]', 'int(na)', 'time + 123', 'na'])
          const p = pick(['"yyyy-MM-dd"', '"yyyy-MM-dd HH:mm"', '"EEE dd MMM yy a hh:mm"', '"yyyy-MM-dd\'T\'HH:mm:ss.SSSXXX"', '"w W D F u k K z zzzz Z X"', '"yyyyMMdd"', '"Y YY G L LLLL"', '"HH:mm \'h\'\'s\'"', 'na'])
          const z = pick(['', '', '"Asia/Taipei"', '"UTC"', '"UTC+0"', '"UTC-3"', '"GMT+0530"', '"Z"', '"UTC+8"', '"GMT-11:30"'])
          return chance(0.15) ? `str.format_time(${t})` : `str.format_time(${t}, ${p}${z ? ', ' + z : ''})`
        }
        { const c = call('string', d); if (c) return c }
        return leaf('string')
      }
      case 'color': {
        const k = r()
        if (k < 0.2) return `(${gen('bool', d)} ? ${gen('color', d)} : ${gen('color', d)})`
        if (k < 0.45) {
          const t = chance(0.6) ? pick(['0', '30', '50', '50.5', '90', '100', '-5', '120', '33.3', 'na', '99.9']) : gen(pick(['float', 'int']), d)
          return `color.new(${gen('color', d)}, ${t})`
        }
        if (k < 0.6) {
          const c = () => chance(0.6) ? pick(['0', '255', '128', '300', '-2.5', '17.9', 'na']) : gen(pick(['float', 'int']), d)
          return `color.rgb(${c()}, ${c()}, ${c()}${chance(0.6) ? ', ' + pick(['0', '50', '33.3', 'na', '100', '-10']) : ''})`
        }
        if (k < 0.72) {
          const lo = pick(['0', '95', 'low', '10', 'na', 'close'])
          const hi = pick(['100', '110', 'high', '10', 'na', 'open'])
          return `color.from_gradient(${gen('float', d)}, ${lo}, ${hi}, ${gen('color', d)}, ${gen('color', d)})`
        }
        if (k < 0.78) { const f = fieldRead('color', d); if (f) return f }
        { const c = call('color', d); if (c) return c }
        return leaf('color')
      }
    }
  }
  const wrap = e => /^[\w.#"]+$/.test(e) ? e : `(${e})`
  // A constant getter returned by a function is mostly avoided (§4 T86).
  const ungetter = e => /^\(*(color\.[a-z]+|math\.(pi|e|phi|rphi))\)*$/.test(e) && chance(0.95) ? `color.new(${e}, 0)` : e

  // A call of a user function returning `type`: positional arguments, then
  // maybe named ones; trailing defaulted parameters sometimes omitted.
  function call(type, d) {
    const candidates = callable(type)
    if (!candidates.length) return null
    return callText(pick(candidates), d)
  }

  function callText(f, d) {
    const n = f.params.length
    let positional = n
    while (positional > 0 && f.params[positional - 1].def !== undefined && chance(0.4)) positional--
    const parts = []
    const argument = p => {
      if (p.type === 'farr') {
        const list = arrays('farr')
        return list.length ? pick(list).name : 'array.from(1.5, close)'
      }
      return chance(0.25) && p.type !== 'bool' ? history(p.type, d + 1, true) : gen(p.type, d + 1)
    }
    for (let i = 0; i < positional; i++) parts.push(argument(f.params[i]))
    // Named arguments for some of the rest (any order).
    const rest = f.params.slice(positional).filter(p => p.def === undefined || chance(0.5))
    if (chance(0.5)) rest.reverse()
    for (const p of rest) parts.push(`${p.name} = ${argument(p)}`)
    return `${f.name}(${parts.join(', ')})`
  }

  // ---------------------------------------------------------------------
  // Arrays.

  const arrays = kind => visible().filter(v => v.kind === 'slot' && (kind ? v.type === kind : /arr$/.test(v.type) && v.type !== 'oarr'))
  const elemType = kind => kind === 'sarr' ? 'string' : kind === 'iarr' ? 'int' : 'float'
  // An index: mostly in range, sometimes negative (v6), rarely out of range.
  const arrayIndex = a => chance(0.95) ? pick(['0', '1', '-1', `${a}.size() - 1`, 'bar_index % 2', '0.0']) : pick(['5', '-9', '1.5', 'na'])

  // A new array expression of kind.
  function newArray(kind) {
    if (kind === 'sarr') {
      const k = r()
      if (k < 0.4) return `str.split(${gen('string', 2)}, ${pick(['","', '""', '" "', '"a"'])})`
      if (k < 0.7) return `array.new_string(${pick(['0', '1', '2'])}${chance(0.5) ? ', ' + gen('string', 2) : ''})`
      if (k < 0.85) return `array.from(${Array.from({length: 1 + int(3)}, () => gen('string', 2)).join(', ')})`
      return `array.new<string>(${pick(['0', '2'])})`
    }
    if (kind === 'iarr') {
      const k = r()
      if (k < 0.5) return `array.from(${Array.from({length: 1 + int(4)}, () => pick(['1', '2', '-3', '0', '7', 'bar_index % 5'])).join(', ')})`
      if (k < 0.8) return `array.new_int(${pick(['0', '1', '3'])}${chance(0.5) ? ', ' + pick(['0', '5', 'bar_index % 4']) : ''})`
      return `array.new<int>(${pick(['0', '2'])}, ${pick(['1', '-1'])})`
    }
    const k = r()
    if (k < 0.3) return `array.new<float>(${pick(['0', '1', '3'])}${chance(0.6) ? ', ' + gen('float', 2) : ''})`
    if (k < 0.5) return `array.new_float(${pick(['0', '2', '4'])}${chance(0.5) ? ', ' + pick(['0.5', 'na', 'close', '1.0']) : ''})`
    if (k < 0.8) return `array.from(${Array.from({length: 1 + int(4)}, () => gen('float', 2)).join(', ')})`
    const same = arrays('farr')
    if (same.length) return chance(0.5) ? `array.copy(${pick(same).name})` : `${pick(same).name}.copy()`
    return 'array.from(1.5, 2.5)'
  }

  // An array mutation statement (not on `except`, the array a loop is
  // iterating).
  function arrayStatement(indent, except = null) {
    const list = arrays().filter(v => v.name !== except)
    if (!list.length) return false
    const a = pick(list)
    const e = elemType(a.type)
    const value = () => e === 'int' ? pick(['1', '2', 'bar_index % 7', '-4', chance(0.05) ? '1.5' : '3']) : gen(e, 2)
    const ns = chance(0.3)
    const k = r()
    // Growth stays bounded (a 7,859-bar run prints the array every bar).
    const grow = text => { emit(indent, `if ${a.name}.size() < 40`); emit(indent + 1, text) }
    if (k < 0.3) grow(ns ? `array.push(${a.name}, ${value()})` : `${a.name}.push(${value()})`)
    else if (k < 0.4) grow(`${a.name}.unshift(${value()})`)
    else if (k < 0.5) {
      // Bounded growth.
      emit(indent, `if ${a.name}.size() > ${pick(['3', '5', '8'])}`)
      emit(indent + 1, chance(0.5) ? `${a.name}.shift()` : `array.pop(${a.name})`)
    }
    else if (k < 0.6) {
      emit(indent, `if ${a.name}.size() > 1`)
      emit(indent + 1, ns ? `array.set(${a.name}, ${arrayIndex(a.name)}, ${value()})` : `${a.name}.set(${arrayIndex(a.name)}, ${value()})`)
    }
    else if (k < 0.66) grow(`${a.name}.insert(${pick(['0', '1', '-1', `${a.name}.size()`])}, ${value()})`)
    else if (k < 0.72) emit(indent, `if ${a.name}.size() > 0\n${'    '.repeat(indent + 1)}${a.name}.remove(${pick(['0', '-1'])})`)
    else if (k < 0.76) emit(indent, chance(0.4) ? `${a.name}.reverse()` : chance(0.5) ? `array.sort(${a.name}${chance(0.5) ? ', order.descending' : ''})` : `${a.name}.sort(${pick(['order.ascending', 'order.descending', ''])})`)
    else if (k < 0.8) emit(indent, `${a.name}.${pick(['clear', 'sort', 'reverse'])}()`)
    else if (k < 0.85) emit(indent, `${a.name}.fill(${value()}${chance(0.4) ? ', ' + pick(['0', '1']) : ''})`)
    else if (k < 0.9) {
      const other = arrays(a.type).filter(v => v !== a)
      if (!other.length) return false
      grow(`array.concat(${a.name}, ${pick(other).name})`)
    }
    else if (!(current && a.global) && !a.param) emit(indent, `${a.name} := ${newArray(a.type)}`)
    else return false
    return true
  }

  // A read of an array as a value of `type` (null when there is no array).
  function arrayRead(type, d) {
    const k = r()
    if (type === 'string') {
      const list = arrays()
      if (!list.length) return null
      const a = pick(list)
      if (k < 0.3) return `str.tostring(${a.name}${chance(0.3) ? ', "#.##"' : ''})`
      if (k < 0.6) return `${a.name}.join(${pick(['","', '""', '" | "'])})`
      if (k < 0.7) return `str.format("{0}", ${a.name})`
      if (k < 0.75 && a.type !== 'sarr') return `str.tostring(${a.name}.${pick(['standardize()', 'sort_indices()', 'sort_indices(order.descending)'])})`
      const s = arrays('sarr')
      if (s.length) { const sa = pick(s); return `(${sa.name}.size() > 1 ? ${sa.name}.get(${arrayIndex(sa.name)}) : "")` }
      return `array.join(${a.name}, "-")`
    }
    if (type === 'bool') {
      const list = arrays()
      if (!list.length) return null
      const a = pick(list)
      if (chance(0.2) && a.type !== 'sarr') return `${a.name}.${pick(['some', 'every'])}()`
      return `${a.name}.includes(${gen(elemType(a.type), d)})`
    }
    if (type === 'int') {
      const list = arrays()
      if (!list.length) return null
      const a = pick(list)
      return k < 0.5 ? `${a.name}.size()` : k < 0.7 ? `array.size(${a.name})` : `${a.name}.indexof(${gen(elemType(a.type), d)})`
    }
    const list = arrays().filter(v => v.type !== 'sarr')
    if (!list.length) return null
    const a = pick(list)
    const sized = (e, n = 0) => chance(0.92) ? `(${a.name}.size() > ${n} ? ${e} : 0.0)` : e
    if (k < 0.35) return sized(`${a.name}.get(${arrayIndex(a.name)})`, 1)
    if (k < 0.45) return sized(`array.get(${a.name}, ${arrayIndex(a.name)})`, 1)
    if (k < 0.55) return `(${a.name}.size() > 0 ? ${a.name}.${pick(['first', 'last'])}() : 0.0)`
    if (k < 0.65) return `${a.name}.${pick(['sum', 'avg', 'max', 'min'])}()`
    if (k < 0.75) {
      // Statistics (a bad percentage is a rare error).
      const f = pick(['stdev()', 'stdev(false)', 'variance()', 'variance(false)', 'range()', 'median()', 'mode()',
        `percentrank(${pick(['0', '1'])})`, `percentile_nearest_rank(${chance(0.97) ? pick(['0', '40', '100', '55.5']) : '101'})`,
        `percentile_linear_interpolation(${pick(['0', '30', '50', '100'])})`, 'binary_search(1.0)', 'binary_search_leftmost(close)',
        'binary_search_rightmost(2.0)'])
      return chance(0.85) ? `nz(${a.name}.${f})` : `${a.name}.${f}`
    }
    if (k < 0.85) return `array.${pick(['sum', 'avg', 'max', 'min'])}(${a.name})`
    return `nz(${a.name}.max(${pick(['0', '1', '2'])}))`
  }

  // A loop over an array: reads only (writing the iterated array is
  // pruned by the transformer, refused by the compiler).
  function forInStatement(indent) {
    const list = arrays()
    if (!list.length) return false
    const a = pick(list)
    const e = elemType(a.type)
    const x = fresh('x')
    const tuple = chance(0.4)
    const i = tuple ? fresh('k') : null
    emit(indent, tuple ? `for [${i}, ${x}] in ${a.name}` : `for ${x} in ${a.name}`)
    scopes.push({vars: [], local: inLocal()})
    declare(x, e, 'counter')
    if (i) declare(i, 'int', 'counter')
    loopDepth++
    if (chance(0.15)) { emit(indent + 1, `if ${gen('bool', 2)}`); emit(indent + 2, pick(['break', 'continue'])) }
    if (chance(0.3)) arrayStatement(indent + 1, a.name)
    const targets = (current ? current.sinks : globals).filter(v => v.type === 'float' && visible().includes(v))
    if (targets.length) emit(indent + 1, `${pick(targets).name} += ${e === 'string' ? `str.length(${x})` : x}${i ? ` * ${i}` : ''}`)
    else emit(indent + 1, gen('float', 2))
    loopDepth--
    scopes.pop()
    return true
  }

  // ---------------------------------------------------------------------
  // User-defined types and enums.

  const types = []   // {name, fields: [{name, type}], methods: [name]}
  const usedMethodNames = new Set()
  const enums = []   // {name, members: [name]}
  const objects = () => visible().filter(v => v.kind === 'slot' && v.type === 'obj')

  function declareType() {
    const name = fresh('T')
    const fields = []
    lines.push(`type ${name}`)
    const n = 2 + int(4)
    for (let i = 0; i < n; i++) {
      const type = pick(['float', 'float', 'int', 'string', 'bool', 'color'])
      const fname = fresh('f')
      const def = chance(0.5) ? (type === 'float' ? pick(['1.5', 'na', '-2.0', '0.0']) : type === 'int' ? pick(['3', '-1', '0']) :
        type === 'string' ? pick(['"a"', '""']) : type === 'bool' ? pick(['true', 'false']) : pick(['color.red', '#11223344'])) : null
      lines.push(`    ${type} ${fname}${def !== null ? ' = ' + def : ''}`)
      fields.push({name: fname, type})
    }
    // A collection field (`array<float>`, na by default).
    if (chance(0.35)) {
      const fname = fresh('f')
      lines.push(`    array<float> ${fname}`)
      fields.push({name: fname, type: 'farr'})
    }
    types.push({name, fields, methods: []})
  }

  // `method m(T this, float d) => ...`: changes a number field, returns a
  // number (called on objects of T).
  function declareMethod(t) {
    const num = t.fields.filter(f => f.type === 'float' || f.type === 'int')
    if (!num.length) return
    // Sometimes a built-in method's name (each once: no overloads).
    const builtin = ['clear', 'set_v', 'get_v', 'is_up', 'update_v', 'last'].filter(n => !usedMethodNames.has(n))
    // Or another type's method name (an overload).
    const others = types.filter(o => o !== t).flatMap(o => o.methods).filter(n => !t.methods.includes(n))
    const name = chance(0.4) && others.length ? pick(others) : chance(0.3) && builtin.length ? pick(builtin) : fresh('m')
    usedMethodNames.add(name)
    const f = pick(num)
    lines.push(`method ${name}(${t.name} this, float d${chance(0.4) ? ' = 1.0' : ''}) =>`)
    if (chance(0.6)) lines.push(`    this.${f.name} ${f.type === 'int' ? '+= 1' : '+= d'}`)
    if (chance(0.3)) lines.push(`    s = str.substring("abcdef", ${pick(['0', '2', 'bar_index % 9'])})`)
    lines.push(`    ${chance(0.5) ? `nz(this.${f.name}) * d` : `d - nz(this.${f.name})`}`)
    t.methods.push(name)
  }

  function declareEnum() {
    const name = fresh('E')
    const members = []
    lines.push(`enum ${name}`)
    const n = 2 + int(3)
    for (let i = 0; i < n; i++) {
      const m = fresh('m')
      lines.push(`    ${m}${chance(0.5) ? ` = "${pick(['Up', 'Down', 'A b', '中'])}${i}"` : ''}`)
      members.push(m)
    }
    enums.push({name, members})
  }

  // `T.new(...)`: positional or named arguments.
  function newObject(t, d = 2) {
    const value = f => f.type === 'farr' ? pick(['array.new<float>()', 'array.from(1.5, close)', 'na', 'array.from(2.0)']) :
      f.type === 'int' ? gen('int', d) : gen(f.type, d)
    if (chance(0.5)) {
      const k = int(t.fields.length + 1)
      return `${t.name}.new(${t.fields.slice(0, k).map(value).join(', ')})`
    }
    const named = t.fields.filter(() => chance(0.5))
    return `${t.name}.new(${named.map(f => `${f.name} = ${value(f)}`).join(', ')})`
  }

  // Arrays of objects: {name, udt}.
  const objectArrays = () => visible().filter(v => v.kind === 'slot' && v.type === 'oarr')

  function objectArrayStatement(indent) {
    const list = objectArrays()
    if (!list.length) return false
    const a = pick(list)
    const k = r()
    if (k < 0.5) { emit(indent, `if ${a.name}.size() < 40`); emit(indent + 1, `${a.name}.push(${newObject(a.udt)})`) }
    else if (k < 0.75) { emit(indent, `if ${a.name}.size() > ${pick(['2', '4'])}`); emit(indent + 1, `${a.name}.${pick(['shift', 'pop'])}()`) }
    else {
      const num = a.udt.fields.filter(f => f.type === 'float' || f.type === 'int')
      const targets = (current ? current.sinks : globals).filter(v => v.type === 'float' && visible().includes(v))
      if (!num.length || !targets.length) return false
      const o = fresh('x')
      emit(indent, `for ${o} in ${a.name}`)
      emit(indent + 1, `${pick(targets).name} += nz(${o}.${pick(num).name})`)
    }
    return true
  }

  // A field read of `type` from a visible object (null if none).
  function fieldRead(type, d) {
    const arrs = objectArrays().filter(a => a.udt.fields.some(f => f.type === type || (type === 'float' && f.type === 'int')))
    if (arrs.length && chance(0.3)) {
      const a = pick(arrs)
      const f = pick(a.udt.fields.filter(f => f.type === type || (type === 'float' && f.type === 'int')))
      const fallback = type === 'string' ? '""' : type === 'bool' ? 'false' : type === 'color' ? 'color.red' : '0'
      return `(${a.name}.size() > 0 ? ${a.name}.${pick(['get(0)', 'last()', 'first()', 'get(-1)'])}.${f.name} : ${fallback})`
    }
    const withArrays = objects().filter(o => o.udt.fields.some(f => f.type === 'farr'))
    if (type === 'float' && withArrays.length && chance(0.25)) {
      const o = pick(withArrays)
      const f = pick(o.udt.fields.filter(f => f.type === 'farr'))
      return `(na(${o.name}) or na(${o.name}.${f.name}) ? 0 : ${o.name}.${f.name}.${pick(['size()', 'sum()', 'avg()', 'max()'])})`
    }
    const list = objects().filter(o => o.udt.fields.some(f => f.type === type || (type === 'float' && f.type === 'int')))
    if (!list.length) return null
    const o = pick(list)
    const f = pick(o.udt.fields.filter(f => f.type === type || (type === 'float' && f.type === 'int')))
    const k = r()
    if (k < 0.75) return `${o.name}.${f.name}`
    if (k < 0.8 && type === 'float' && o.udt.methods.length) return `${o.name}.${pick(o.udt.methods)}(${chance(0.3) ? '' : gen('float', d)})`
    // The history of an object is na on the first bars (a guarded field
    // of na is an error): mostly read after them.
    const fallback = type === 'string' ? '""' : type === 'bool' ? 'false' : type === 'color' ? 'color.red' : '0'
    const late = h => chance(0.9) ? `(bar_index > 2 ? ${h} : ${fallback})` : h
    // An object the transformer does not type by name (`o.copy()`, a
    // function's local): its field history is refused.
    if (o.untyped) return `${o.name}.${f.name}`
    // `o.f[1]` is an error since M7 (CE10290).
    if (k < 0.92 && type !== 'color') return late(chance(0.03) ? `${o.name}.${f.name}[${pick(['1', '2'])}]` : `(${o.name}[${pick(['1', '2'])}]).${f.name}`)
    return late(`${o.name}[1].${f.name}`)
  }

  // Maps: {name, key: 'string'|'int', value: 'float'|'string'}.
  const maps = () => visible().filter(v => v.kind === 'slot' && v.type === 'map')
  const mapKey = m => m.key === 'int' ? pick(['0', '1', 'bar_index % 4', '7']) : pick(['"a"', '"b"', 'str.tostring(bar_index % 3)', '"zz"'])
  const mapValue = (m, d) => m.value === 'string' ? gen('string', d) : gen('float', d)

  function mapStatement(indent) {
    const list = maps()
    if (!list.length) return false
    const m = pick(list)
    const k = r()
    if (k < 0.5) emit(indent, chance(0.7) ? `${m.name}.put(${mapKey(m)}, ${mapValue(m, 2)})` : `map.put(${m.name}, ${mapKey(m)}, ${mapValue(m, 2)})`)
    else if (k < 0.7) emit(indent, `${m.name}.remove(${mapKey(m)})`)
    else if (k < 0.8) { emit(indent, `if ${m.name}.size() > ${pick(['3', '5'])}`); emit(indent + 1, `${m.name}.clear()`) }
    else {
      const kv = fresh('k'), vv = fresh('v')
      emit(indent, `for [${kv}, ${vv}] in ${m.name}`)
      const targets = (current ? current.sinks : globals).filter(v => v.type === 'float' && visible().includes(v))
      if (chance(0.3)) { emit(indent + 1, `if ${m.key === 'int' ? `${kv} == 1` : `${kv} == "a"`}`); emit(indent + 2, `${m.name}.remove(${mapKey(m)})`) }
      emit(indent + 1, targets.length ? `${pick(targets).name} += ${m.value === 'string' ? `str.length(${vv})` : `nz(${vv})`}` : '0')
    }
    return true
  }

  function mapRead(type, d) {
    const list = maps()
    if (!list.length) return null
    const m = pick(list)
    if (type === 'float' && m.value === 'float') return chance(0.5) ? `nz(${m.name}.get(${mapKey(m)}))` : `${m.name}.get(${mapKey(m)})`
    if (type === 'string' && m.value === 'string') return `${m.name}.get(${mapKey(m)})`
    if (type === 'string') return `str.tostring(${chance(0.5) ? `${m.name}.keys()` : `map.values(${m.name})`})`
    if (type === 'int') return chance(0.6) ? `${m.name}.size()` : chance(0.5) ? `map.size(${m.name})` : `${m.name}.${pick(['keys', 'values'])}().size()`
    if (type === 'bool') return `${m.name}.contains(${mapKey(m)})`
    return null
  }

  // Matrices: {name, elem: 'float'|'int'|'string'}.
  const matrices = () => visible().filter(v => v.kind === 'slot' && v.type === 'mat')
  const matValue = (m, d) => m.elem === 'string' ? gen('string', d) : m.elem === 'int' ? gen('int', d) : gen('float', d)
  const matIndex = (m, axis) => chance(0.9) ? `bar_index % math.max(${m.name}.${axis}(), 1)` : pick(['0', '1', '2', '-1', '1.5', 'na'])
  const matLine = (m, size) => `array.from(${Array.from({length: size}, () => m.elem === 'string' ? pick(['"a"', '"b"', 'str.tostring(bar_index)']) : m.elem === 'int' ? pick(['1', '2', 'bar_index']) : pick(['close', '1.5', 'na', 'high - low'])).join(', ')})`

  function matrixStatement(indent) {
    const list = matrices()
    if (!list.length) return false
    const m = pick(list)
    const k = r()
    if (k < 0.3) {
      emit(indent, `if ${m.name}.rows() > 0 and ${m.name}.columns() > 0`)
      emit(indent + 1, chance(0.7) ? `${m.name}.set(${matIndex(m, 'rows')}, ${matIndex(m, 'columns')}, ${matValue(m, 2)})` : `matrix.set(${m.name}, ${matIndex(m, 'rows')}, ${matIndex(m, 'columns')}, ${matValue(m, 2)})`)
    } else if (k < 0.45) {
      emit(indent, `if ${m.name}.rows() < ${pick(['4', '6'])}${chance(0.9) ? ` and (${m.name}.rows() == 0 or ${m.name}.columns() == ${m.cols})` : ''}`)
      emit(indent + 1, `${m.name}.add_row(${chance(0.8) ? `${m.name}.rows()` : '0'}${chance(0.85) ? `, ${matLine(m, chance(0.9) ? m.cols : m.cols + 1)}` : ''})`)
    } else if (k < 0.55) {
      emit(indent, `if ${m.name}.rows() > ${pick(['2', '3'])}`)
      emit(indent + 1, `${m.name}.remove_row(${pick(['0', '-1', '1'])})`)
    } else if (k < 0.65) {
      emit(indent, `if ${m.name}.rows() > 0 and ${m.name}.columns() > 0`)
      emit(indent + 1, `${m.name}.fill(${matValue(m, 1)}${chance(0.6) ? `, ${pick(['0', '1'])}, ${pick(['1', '2', '9'])}` : ''}${chance(0.3) ? `, 0, ${pick(['1', '2'])}` : ''})`)
    } else if (k < 0.66) emit(indent, `${m.name}.reverse()`)
    else if (k < 0.69) emit(indent, `${m.name}.sort(${chance(0.5) ? '' : `0${chance(0.5) ? ', order.descending' : ''}`})`)
    else if (k < 0.72) {
      const targets = (current ? current.sinks : globals).filter(v => v.type === 'float' && visible().includes(v))
      if (!targets.length) return false
      const row = fresh('row'), i = chance(0.4) ? fresh('i') : null
      emit(indent, i ? `for [${i}, ${row}] in ${m.name}` : `for ${row} in ${m.name}`)
      emit(indent + 1, `${pick(targets).name} += ${m.elem === 'string' ? `${row}.size()` : `nz(${row}.${pick(['sum', 'max', 'avg'])}())`}${i ? ` * ${i}` : ''}`)
    }
    else if (k < 0.8) {
      emit(indent, `if ${m.name}.rows() > 1`)
      emit(indent + 1, `${m.name}.swap_rows(0, ${m.name}.rows() - 1)`)
    } else if (k < 0.87) {
      emit(indent, `if ${m.name}.columns() > 1 and ${m.name}.rows() > 0`)
      emit(indent + 1, `${m.name}.swap_columns(0, 1)`)
    } else if (k < 0.93) {
      emit(indent, `if ${m.name}.columns() < 5`)
      emit(indent + 1, `${m.name}.add_col(${m.name}.columns()${chance(0.6) ? `, ${matLine(m, 3)}` : ''})`)
    } else {
      emit(indent, `if ${m.name}.columns() > 2 and ${m.name}.rows() > 0`)
      emit(indent + 1, `${m.name}.remove_col(${pick(['0', '-1'])})`)
    }
    return true
  }

  function matrixRead(type, d) {
    const list = matrices()
    if (!list.length) return null
    const m = pick(list)
    const guard = e => `(${m.name}.rows() > 0 and ${m.name}.columns() > 0 ? ${e} : ${type === 'string' ? '""' : '0'})`
    if (type === 'float' && m.elem !== 'string') {
      const k = r()
      if (k < 0.4) return guard(`${m.name}.get(${matIndex(m, 'rows')}, ${matIndex(m, 'columns')})`)
      if (k < 0.6) return `nz(${m.name}.${pick(['avg', 'max', 'min', 'median', 'mode', 'trace'])}())`
      if (k < 0.7) return chance(0.5) ? `(${m.name}.rows() == ${m.name}.columns() ? nz(${m.name}.det()) : 0)` : `${m.name}.rank()`
      return guard(`matrix.get(${m.name}.${pick(['sum', 'diff'])}(${gen('float', d)}), 0, 0)`)
    }
    if (type === 'int') return chance(0.8) ? `${m.name}.${pick(['rows', 'columns', 'elements_count'])}()` : `${m.name}.${pick(['transpose', 'copy'])}().${pick(['rows', 'columns'])}()`
    if (type === 'string') {
      const k = r()
      if (k < 0.3) return `str.tostring(${m.name})`
      if (k < 0.4) return m.elem === 'string' ? `str.tostring(${m.name})` : `str.tostring(${m.name}.${pick(['is_square', 'is_zero', 'is_binary', 'is_symmetric', 'is_diagonal', 'is_identity', 'is_triangular', 'is_stochastic', 'is_antisymmetric', 'is_antidiagonal'])}())`
      if (k < 0.5) return `str.tostring(${m.name}.transpose())`
      if (k < 0.6 && m.elem !== 'string') return `str.tostring(${m.name}.${pick([`mult(${gen('float', d)})`, 'pow(2)', `kron(${m.name})`, `mult(${m.name}.transpose())`, 'inv()'])})`
      if (k < 0.8) return guard(`str.tostring(${m.name}.${chance(0.5) ? 'row' : 'col'}(0))`)
      if (m.elem === 'string') return guard(`${m.name}.get(0, 0)`)
      return `str.tostring(${m.name}.copy()${chance(0.5) ? ', "#.##"' : ''})`
    }
    return null
  }

  function enumValue() {
    if (!enums.length) return null
    const e = pick(enums)
    return `${e.name}.${pick(e.members)}`
  }

  function objectStatement(indent) {
    const list = objects()
    if (!list.length || current) return false
    const o = pick(list)
    const f = pick(o.udt.fields)
    const k = r()
    if (f.type === 'farr') {
      // A collection field's methods (checked on an object typed by name).
      if (k < 0.3) emit(indent, `${o.name}.${f.name} := ${pick(['array.new<float>()', 'array.from(close)', 'na'])}`)
      else {
        emit(indent, `if not na(${o.name}) and not na(${o.name}.${f.name})`)
        const m = r()
        if (m < 0.5) emit(indent + 1, `${o.name}.${f.name}.push(${gen('float', 2)})`)
        else if (m < 0.7) { emit(indent + 1, `if ${o.name}.${f.name}.size() > 3`); emit(indent + 2, `${o.name}.${f.name}.shift()`) }
        else if (m < 0.8) {
          const targets = globals.filter(v => v.type === 'float' && visible().includes(v))
          if (!targets.length) { emit(indent + 1, `${o.name}.${f.name}.clear()`); return true }
          const x = fresh('x')
          emit(indent + 1, `for ${x} in ${o.name}.${f.name}`)
          emit(indent + 2, `${pick(targets).name} += nz(${x})`)
        }
        else emit(indent + 1, `array.push(${o.name}.${f.name}, ${gen('float', 2)})`)
      }
      return true
    }
    if (k < 0.55) emit(indent, `${o.name}.${f.name} := ${f.type === 'int' ? gen('int', 2) : gen(f.type, 2)}`)
    else if (k < 0.8 && (f.type === 'float' || f.type === 'int' || f.type === 'string')) emit(indent, `${o.name}.${f.name} += ${f.type === 'string' ? gen('string', 2) : f.type === 'int' ? pick(['1', '2']) : gen('float', 2)}`)
    else emit(indent, `${o.name} := ${chance(0.15) ? 'na' : newObject(o.udt)}`)
    return true
  }

  // ---------------------------------------------------------------------
  // Statements.

  const lines = []
  const emit = (indent, text) => lines.push('    '.repeat(indent) + text)
  const numberType = () => pick(['float', 'float', 'int'])
  const anyType = () => pick(['float', 'float', 'int', 'int', 'bool', 'string', 'string', 'string', 'color', 'color'])

  function declare(name, type, kind, extra = {}) {
    const v = {name, type, kind, ...extra}
    scopes.at(-1).vars.push(v)
    if (scopes.length === 1 && kind === 'slot') { v.global = true; globals.push(v) }
    // A function's own top-level variables take the writes of its loops.
    if (current && scopes.length === 2 && kind === 'slot' && !extra.param) current.sinks.push(v)
    return v
  }

  // A small, terminating loop bound.
  function bound() {
    return pick(['0', '1', '2', '3', '4', '5', 'bar_index % 4', 'bar_index % 6', 'int(math.abs(close - open)) % 4',
      '3 - bar_index % 4', 'na', '2.5'])
  }

  function assignable(types = ['float', 'int', 'bool', 'string', 'color']) {
    return visible().filter(v => v.kind !== 'counter' && types.includes(v.type) && !(v.kind === 'local' && !inLocal()) &&
      !v.param && !(current && v.global))
  }

  // An assignment to a visible variable (globals mostly).
  function assignment(indent) {
    const targets = assignable()
    if (!targets.length) return false
    const v = pick(targets)
    if (v.type === 'int' || v.type === 'float') {
      const op = v.type === 'int' ? pick([':=', '+=', '-=', '*=']) : pick([':=', '+=', '-=', '*=', '/=', '%='])
      emit(indent, `${v.name} ${op} ${gen(v.type === 'int' ? 'int' : 'float', 1)}`)
    } else if (v.type === 'string') {
      emit(indent, chance(0.2) ? `${v.name} := na` : chance(0.5) ? `${v.name} += ${gen('string', 2)}` : `${v.name} := ${gen('string', 1)}`)
    } else if (v.type === 'color') {
      emit(indent, `${v.name} := ${chance(0.1) ? 'na' : gen('color', 1)}`)
    } else emit(indent, `${v.name} := ${gen('bool', 1)}`)
    return true
  }

  // A block of statements; returns nothing. `tail` makes its last
  // statement a value of `tail` type ('none' for plain blocks).
  function block(indent, count, tail = null, local = inLocal()) {
    scopes.push({vars: [], local})
    const n = Math.max(1, count)
    for (let i = 0; i < n - (tail ? 1 : 0); i++) statement(indent, false)
    if (tail) emit(indent, tailValue(tail))
    scopes.pop()
  }

  // The value an IIFE or branch ends with.
  function tailValue(type) {
    if (type === 'tuple2') return `[${unraw(gen('float', 1))}, ${unraw(gen('int', 2))}]`
    if (inLocal() && chance(0.05) && (type === 'float')) return pick(floatSeries) // a raw built-in series
    const v = gen(type, 1)
    return type === 'float' || type === 'int' ? unraw(v) : v
  }

  // A bare built-in series returned by an IIFE (or a ?: branch of it, a
  // tuple element) is the series object (DESIGN.md §4 T61): mostly avoided,
  // `time` always (a TimeHelper object even for `$.init`).
  function unraw(v) {
    const builtin = /(^|[?:(]\s*)(open|high|low|close|volume|hl2|hlc3|ohlc4|hlcc4|bar_index|time|time_close|last_bar_index)(\s*[:)]|$)/
    if (builtin.test(v) && (/\btime/.test(v) || chance(0.9))) return `(${v}) + 0`
    return v
  }

  function ifStatement(indent) {
    emit(indent, `if ${gen('bool', 1)}`)
    block(indent + 1, 1 + int(3))
    let more = chance(0.5)
    while (more) {
      if (chance(0.5)) {
        emit(indent, `else if ${gen('bool', 1)}`)
        block(indent + 1, 1 + int(2))
        more = chance(0.4)
      } else {
        emit(indent, 'else')
        block(indent + 1, 1 + int(2))
        more = false
      }
    }
  }

  function switchArms(indent, discriminant, tail, statementForm) {
    const arms = discriminant ? pick([['0', '1'], ['0', '1', '2'], ['1', '3']]) : Array.from({length: 1 + int(3)}, () => gen('bool', 2))
    const withDefault = chance(0.6)
    for (const test of arms) armBody(indent, test, tail, statementForm)
    if (withDefault) armBody(indent, null, tail, statementForm)
  }

  function armBody(indent, test, tail, statementForm) {
    const head = test === null ? '=>' : `${test} =>`
    if (tail === null) {
      // A switch statement's arm: statements.
      if (chance(0.5)) {
        // One assignment on the arm's line.
        const targets = assignable(['float', 'int']).filter(v => v.kind === 'slot')
        if (targets.length) { const v = pick(targets); emit(indent, `${head} ${v.name} := ${gen(v.type, 2)}`); return }
      }
      emit(indent, head)
      scopes.push({vars: [], local: inLocal(), arm: statementForm})
      const n = 1 + int(2)
      for (let i = 0; i < n; i++) statement(indent + 1, false, {noDecl: statementForm && chance(0.5)})
      // Arms end with an assignment or an expression.
      if (!assignment(indent + 1)) emit(indent + 1, gen('float', 2))
      scopes.pop()
      return
    }
    if (chance(0.5)) { emit(indent, `${head} ${tailValue(tail)}`); return }
    emit(indent, head)
    block(indent + 1, 1 + int(3), tail, true)
  }

  // `name = if …` / `name := if …` / `[a, b] = if …`. A declaration's
  // branches are blocks with slots (an `if` statement), the other forms
  // IIFEs with locals; an `else if` is always an IIFE.
  function ifValue(indent, type, prefix) {
    const multi = chance(0.6)
    const declaration = /^(var )?\w+ = $/.test(prefix)
    emit(indent, `${prefix}if ${gen('bool', 1)}`)
    if (multi) block(indent + 1, 1 + int(3), type, !declaration)
    else emit(indent + 1, tailValue(type))
    const k = r()
    if (k < 0.25) return // else-less
    if (k < 0.45) {
      emit(indent, `else if ${gen('bool', 1)}`)
      if (multi && chance(0.5)) block(indent + 1, 1 + int(2), type, true)
      else emit(indent + 1, tailValue(type))
      if (chance(0.5)) { emit(indent, 'else'); emit(indent + 1, tailValue(type)) }
      return
    }
    emit(indent, 'else')
    if (multi && chance(0.6)) block(indent + 1, 1 + int(2), type, !declaration)
    else emit(indent + 1, type === 'string' && chance(0.2) ? 'na' : tailValue(type))
  }

  function switchValue(indent, type, prefix) {
    const discriminant = chance(0.6)
    emit(indent, `${prefix}switch${discriminant ? ' ' + pick(['bar_index % 3', 'bar_index % 4', 'int(math.abs(close - open)) % 3']) : ''}`)
    switchArms(indent + 1, discriminant, type, false)
  }

  function forHeader() {
    const name = fresh('i')
    const from = pick(['0', '0', '1', 'bar_index % 3', '3'])
    const to = bound()
    const step = chance(0.25) ? ` by ${pick(['1', '2', '0.5', '1.5'])}` : ''
    return {name, text: `for ${name} = ${from} to ${to}${step}`}
  }

  function loopBody(indent, counter, tail) {
    scopes.push({vars: [], local: inLocal()})
    if (counter) declare(counter, 'int', 'counter')
    loopDepth++
    const n = 1 + int(3)
    for (let i = 0; i < n; i++) {
      if (chance(0.15)) {
        emit(indent, `if ${gen('bool', 2)}`)
        emit(indent + 1, pick(['break', 'continue']))
      }
      statement(indent, false)
    }
    // Loops always write a global (they would be dead code otherwise); in
    // a function, one of its own variables.
    const targets = (current ? current.sinks : globals).filter(v => v.type === 'float' && visible().includes(v))
    if (targets.length && !tail) emit(indent, `${pick(targets).name} += ${gen('float', 2)}`)
    if (tail) emit(indent, tailValue(tail))
    loopDepth--
    scopes.pop()
  }

  function forStatement(indent) {
    const h = forHeader()
    emit(indent, h.text)
    loopBody(indent + 1, h.name, null)
  }

  function whileStatement(indent) {
    const w = fresh('w')
    emit(indent, `${w} = 0`)
    declare(w, 'int', inLocal() ? 'local' : 'slot')
    noTa = true
    emit(indent, `while ${w} < ${pick(['3', '5', 'bar_index % 4'])}${chance(0.3) ? ' and ' + gen('bool', 2) : ''}`)
    noTa = false
    emit(indent + 1, `${w} += 1`)
    loopBody(indent + 1, null, null)
  }

  function loopValue(indent, type, prefix) {
    if (chance(0.7)) {
      const h = forHeader()
      emit(indent, `${prefix}${h.text}`)
      scopes.push({vars: [], local: true})
      loopBody(indent + 1, h.name, type)
      scopes.pop()
    } else {
      // A while loop as a value, counting with a global.
      const w = fresh('w')
      emit(indent, `${w} = 0`)
      declare(w, 'int', 'slot')
      emit(indent, `${prefix}while ${w} < ${pick(['2', '4', 'bar_index % 3'])}`)
      scopes.push({vars: [], local: true})
      emit(indent + 1, `${w} += 1`)
      if (chance(0.3)) { emit(indent + 1, `if ${gen('bool', 2)}`); emit(indent + 2, pick(['break', 'continue'])) }
      emit(indent + 1, tailValue(type))
      scopes.pop()
    }
  }

  // A statement in the current scope.
  function statement(indent, top, {noDecl = false} = {}) {
    const local = inLocal()
    const inArm = !!scopes.at(-1).arm
    const nested = scopes.length - 1
    const k = r()
    if (k < 0.26 && !noDecl) {
      // A declaration.
      const type = anyType()
      const name = fresh(local ? 't' : 'v')
      const mode = !local && chance(0.25) ? pick(['var ', 'varip ']) : ''
      const typed = chance(0.2) && type !== 'int' ? `${type} ` : ''
      let value = gen(type, 0)
      if (type === 'string' && chance(0.1)) value = 'na'
      // A JavaScript let keeps a bare built-in series object (refused).
      if (local && (type === 'float' || type === 'int')) value = unraw(value)
      emit(indent, `${mode}${typed}${name} = ${value}`)
      declare(name, type, local ? 'local' : 'slot')
      // var re-assignment patterns.
      if (mode && (type === 'float' || type === 'int') && chance(0.6)) emit(indent, `${name} ${pick(['+=', ':='])} ${gen(type, 1)}`)
      return
    }
    if (k < 0.33 && !noDecl && !local && chance(0.5)) {
      // An array declaration.
      const kind = pick(['farr', 'farr', 'farr', 'iarr', 'sarr'])
      const name = fresh('arr')
      const mode = chance(0.5) ? 'var ' : ''
      const typed = chance(0.15) ? (kind === 'farr' ? 'array<float> ' : kind === 'iarr' ? 'int[] ' : 'array<string> ') : ''
      emit(indent, `${mode}${typed}${name} = ${chance(0.03) ? 'na' : newArray(kind)}`)
      declare(name, kind, 'slot')
      return
    }
    if (k < 0.36 && !local) { if (arrayStatement(indent)) return }
    if (k < 0.385 && !local) { if (objectStatement(indent)) return }
    if (k < 0.388 && !local) { if (mapStatement(indent)) return }
    if (k < 0.39 && !local) { if (objectArrayStatement(indent)) return }
    if (k < 0.394 && !local) { if (matrixStatement(indent)) return }
    if (k < 0.4 && !noDecl && !local && types.length && !current) {
      const t = pick(types)
      const name = fresh('o')
      const form = r()
      let untyped = false
      if (form < 0.5) emit(indent, `${chance(0.5) ? 'var ' : ''}${name} = ${newObject(t)}`)
      else if (form < 0.6 && t.factories?.length) {
        const fac = pick(t.factories)
        emit(indent, `${chance(0.5) ? 'var ' : ''}${name} = ${fac.name}(${gen('float', 1)})`)
        untyped = !fac.typed
      } else if (form < 0.85 && objects().some(o => o.udt === t)) {
        emit(indent, `${name} = ${pick(objects().filter(o => o.udt === t)).name}.copy()`)
        untyped = true
      } else emit(indent, `${t.name} ${name} = ${chance(0.5) ? 'na' : newObject(t)}`)
      declare(name, 'obj', 'slot', {udt: t, untyped})
      return
    }
    if (k < 0.42) { if (!assignment(indent)) emit(indent, gen('float', 1)); return }
    if (nested >= 3) { if (!assignment(indent)) emit(indent, gen('float', 1)); return }
    if (k < 0.55) return ifStatement(indent)
    if (k < 0.62) {
      // A switch statement.
      if (chance(0.5)) {
        const ints = varsOf('int', ['slot', 'local'])
        emit(indent, `switch ${ints.length && chance(0.4) ? pick(ints).name + ' % 3' : pick(['bar_index % 3', 'bar_index % 4', 'bar_index'])}`)
        switchArms(indent + 1, true, null, true)
      } else {
        emit(indent, 'switch')
        switchArms(indent + 1, false, null, false)
      }
      return
    }
    if (k < 0.66 && loopDepth < 2 && !local) { if (forInStatement(indent)) return }
    if (k < 0.69 && loopDepth < 2) return forStatement(indent)
    if (k < 0.72 && loopDepth < 2 && !noDecl) return whileStatement(indent)
    if (k < 0.82 && !noDecl) {
      // An if/switch value, declared or assigned.
      const type = pick(['float', 'float', 'int', 'bool', 'string', 'string', 'color'])
      const targets = assignable([type]).filter(v => v.type === type)
      if (chance(0.4) && targets.length && !local) {
        const v = pick(targets)
        if (chance(0.6)) ifValue(indent, type, `${v.name} := `)
        else switchValue(indent, type, `${v.name} := `)
        return
      }
      if (local) { if (!assignment(indent)) emit(indent, gen('float', 1)); return }
      const name = fresh('x')
      const mode = !inArm && chance(0.15) ? 'var ' : ''
      if (chance(0.6)) ifValue(indent, type, `${mode}${name} = `)
      else switchValue(indent, type, `${mode}${name} = `)
      declare(name, type, 'slot')
      return
    }
    if (k < 0.88 && !local && !noDecl && loopDepth < 2) {
      const type = pick(['float', 'int'])
      const name = fresh('lv')
      loopValue(indent, type, `${chance(0.25) ? 'var ' : ''}${name} = `)
      declare(name, type, 'slot')
      return
    }
    if (k < 0.92 && !local && !noDecl && !scopes.some(s => s.arm)) {
      // A tuple.
      const a = fresh('a'), b = fresh('b')
      if (chance(0.6)) ifValue(indent, 'tuple2', `[${a}, ${b}] = `)
      else switchValue(indent, 'tuple2', `[${a}, ${b}] = `)
      declare(a, 'float', 'slot')
      declare(b, 'int', 'slot')
      return
    }
    if (k < 0.96 && !local && !noDecl && !scopes.some(s => s.arm)) {
      // A tuple from a user function.
      const tuples = functions.filter(f => f.ret === 'tuple2' && f !== current)
      if (tuples.length) {
        const a = fresh('a'), b = fresh('b')
        emit(indent, `[${a}, ${b}] = ${callText(pick(tuples), 1)}`)
        declare(a, 'float', 'slot')
        declare(b, 'int', 'slot')
        return
      }
    }
    if (k < 0.97 && top) {
      emit(indent, 'once')
      scopes.push({vars: [], local: false})
      if (!assignment(indent + 1)) emit(indent + 1, gen('float', 1))
      scopes.pop()
      return
    }
    if (!assignment(indent)) emit(indent, gen('float', 1))
  }

  // ---------------------------------------------------------------------
  // User functions.

  // The value a function returns, as its last statement.
  function functionTail(indent, f) {
    const type = f.ret
    // `na` in a returned tuple literal is the na helper object (T77).
    const element = t => { const v = gen(t, 1); return v === 'na' ? '0.5' : v }
    const value = () => type === 'tuple2' ? `[${element('float')}, ${element('int')}]` : gen(type, 1)
    const k = r()
    const own = current.sinks.filter(v => v.type === type || (type === 'float' && v.type === 'int'))
    // A string or colour function ends with an expression (the type
    // checker types such calls, `returnedType`/`stringReturns`); a bare
    // constant getter there is the getter function itself (refused, T86).
    if (type === 'string' || type === 'color') return emit(indent, ungetter(value()))
    if (k < 0.27 || type === 'tuple2' && k < 0.5) return emit(indent, value())
    if (k >= 0.7 && k < 0.82 && type !== 'tuple2' && type !== 'bool') return loopTail(indent, f, value)
    if (k < 0.37 && type !== 'tuple2') {
      // A declaration: `return $.get(slot, 0)`.
      const name = fresh('r')
      emit(indent, `${chance(0.3) ? 'var ' : ''}${name} = ${value()}`)
      return
    }
    if (k < 0.45 && own.length && type !== 'bool' && type !== 'tuple2') {
      const v = pick(own)
      return emit(indent, `${v.name} ${pick([':=', '+=', '-='])} ${gen(v.type, 1)}`)
    }
    if (k < 0.82) {
      // An if statement returning from its branches; numbers may fall off.
      const branches = 1 + int(3)
      for (let i = 0; i < branches; i++) {
        emit(indent, `${i ? 'else if' : 'if'} ${gen('bool', 1)}`)
        tailBlock(indent + 1, f, value)
      }
      if (type === 'bool' || type === 'tuple2' || chance(0.6)) {
        emit(indent, 'else')
        tailBlock(indent + 1, f, value)
      }
      return
    }
    // A switch (a value IIFE); bools and tuples keep a default arm.
    const discriminant = chance(0.5)
    emit(indent, `switch${discriminant ? ' ' + pick(['bar_index % 3', 'bar_index % 4']) : ''}`)
    const arms = discriminant ? pick([['0', '1'], ['0', '1', '2']]) : Array.from({length: 1 + int(2)}, () => gen('bool', 2))
    for (const test of arms) emit(indent + 1, `${test} => ${type === 'tuple2' ? value() : unraw(value())}`)
    if (type === 'bool' || type === 'tuple2' || chance(0.6)) emit(indent + 1, `=> ${type === 'tuple2' ? value() : unraw(value())}`)
  }

  // A loop ending a function: the value of its last iteration's last
  // statement (DESIGN.md §4 T76; NaN after zero iterations or a break).
  function loopTail(indent, f, value) {
    const own = () => current.sinks.filter(v => v.type === f.ret || (f.ret === 'float' && v.type === 'int'))
    let counter = null
    if (chance(0.7)) {
      const h = forHeader()
      emit(indent, h.text)
      counter = h.name
    } else {
      const w = fresh('w')
      emit(indent, `${w} = 0`)
      declare(w, 'int', 'slot')
      emit(indent, `while ${w} < ${pick(['2', '4', 'bar_index % 3'])}`)
      emit(indent + 1, `${w} += 1`)
    }
    scopes.push({vars: [], local: false})
    if (counter) declare(counter, 'int', 'counter')
    loopDepth++
    const n = int(3)
    for (let i = 0; i < n; i++) {
      if (chance(0.15)) { emit(indent + 1, `if ${gen('bool', 2)}`); emit(indent + 2, pick(['break', 'continue'])) }
      statement(indent + 1, false)
    }
    const k = r()
    const targets = own()
    if (k < 0.3 && targets.length) {
      const v = pick(targets)
      emit(indent + 1, `${v.name} ${pick([':=', '+=', '-='])} ${gen(v.type, 1)}`)
    } else if (k < 0.5) {
      const t = fresh('t')
      emit(indent + 1, `${t} = ${value()}`)
    } else if (k < 0.7) {
      emit(indent + 1, `if ${gen('bool', 2)}`)
      emit(indent + 2, value())
      if (chance(0.6)) { emit(indent + 1, 'else'); emit(indent + 2, value()) }
    } else emit(indent + 1, value())
    loopDepth--
    scopes.pop()
  }

  // A branch of a function's last `if`: statements, then a value or an
  // assignment of one of the function's variables.
  function tailBlock(indent, f, value) {
    scopes.push({vars: [], local: false})
    const n = int(3)
    for (let i = 0; i < n; i++) statement(indent, false)
    const own = current.sinks.filter(v => v.type === f.ret || (f.ret === 'float' && v.type === 'int'))
    if (chance(0.15) && own.length && f.ret !== 'bool' && f.ret !== 'tuple2') {
      const v = pick(own)
      emit(indent, `${v.name} ${pick([':=', '+='])} ${gen(v.type, 1)}`)
    } else if (f.ret !== 'tuple2' && chance(0.95)) {
      // A branch's `return` leaves built-in series raw inside operators
      // (DESIGN.md §4 T74): mostly return a variable holding the value.
      const t = fresh('t')
      emit(indent, `${t} = ${value()}`)
      emit(indent, chance(0.15) ? `${t}[${pick(['1', '0', '2'])}]` : t)
    } else emit(indent, value())
    scopes.pop()
  }

  function declareFunction() {
    const name = fresh('f')
    const ret = pick(['float', 'float', 'int', 'bool', 'tuple2', 'string', 'string', 'color', 'color'])
    const params = []
    const count = 1 + int(3)
    for (let i = 0; i < count; i++) {
      const type = pick(['float', 'float', 'int', 'bool', 'string', 'color', 'farr'])
      // int annotations are rare: the compiler's int/float split is finer
      // than the generator's.
      const p = {name: fresh('p'), type, annotated: chance(type === 'int' ? 0.05 : 0.3)}
      params.push(p)
    }
    // Trailing defaults (literals).
    for (let i = params.length - 1; i >= 0 && chance(0.35); i--) {
      const p = params[i]
      p.def = p.type === 'bool' ? pick(['true', 'false']) : p.type === 'int' ? pick(['1', '2', '-1', '0']) :
        p.type === 'string' ? pick(['"d"', '""', '"x y"']) : p.type === 'color' ? pick(['#FF0000', '#11223344']) : pick(['1.5', '0.0', 'na', '-2.5', '3'])
      if (p.def === 'na' && p.annotated === false) p.def = '1.0'
    }
    const f = {name, params, ret, sinks: []}
    for (const p of params) if (p.type === 'farr') p.def = undefined
    const head = params.map(p => `${p.annotated ? (p.type === 'farr' ? 'array<float>' : p.type) + ' ' : ''}${p.name}${p.def !== undefined ? ' = ' + p.def : ''}`).join(', ')
    const saved = {loopDepth}
    current = f
    scopes.push({vars: [], local: false})
    for (const p of params) declare(p.name, p.type, 'slot', {param: true})
    if (chance(0.25) && ret !== 'tuple2') {
      // A one-line function.
      emit(0, `${name}(${head}) => ${ungetter(gen(ret, 1))}`)
    } else {
      emit(0, `${name}(${head}) =>`)
      // Often a var the result depends on.
      if (chance(0.5)) {
        const v = fresh('n')
        const type = pick(['float', 'int'])
        emit(1, `var ${v} = ${pick(['0', '0.0', '1'])}`)
        declare(v, type === 'int' ? 'int' : 'float', 'slot')
        emit(1, `${v} ${pick(['+=', ':='])} ${gen(type, 1)}`)
      }
      const n = int(4)
      for (let i = 0; i < n; i++) statement(1, false)
      functionTail(1, f)
    }
    scopes.pop()
    current = null
    loopDepth = saved.loopDepth
    functions.push(f)
  }

  lines.push('//@version=6')
  lines.push(`indicator("G${index}")`)
  // Sources with runs of na, ±Infinity and flat stretches.
  emit(0, `srcNa = bar_index % ${pick(['7', '11', '23'])} < ${pick(['2', '3', '5'])} ? na : ${pick(floatSeries)}`)
  declare('srcNa', 'float', 'slot')
  emit(0, `srcInf = bar_index % ${pick(['13', '19'])} < 2 ? ${pick(['close', '-close', 'volume'])} / (bar_index % 2) : ${pick(floatSeries)}`)
  declare('srcInf', 'float', 'slot')
  emit(0, `srcFlat = bar_index % 10 < 5 ? 100.0 : ${pick(floatSeries)}`)
  declare('srcFlat', 'float', 'slot')
  // Seed globals of every type.
  for (const type of ['float', 'int', 'bool', 'string', 'color']) {
    const name = fresh('v')
    emit(0, `${type === 'float' && chance(0.3) ? 'var ' : ''}${name} = ${gen(type, 1)}`)
    declare(name, type, 'slot')
  }
  // Tuples of the stateful built-ins.
  for (let t = int(3); t > 0; t--) {
    const names = [fresh('tu'), fresh('tu'), fresh('tu')]
    const k = r()
    let text, n = 3
    if (k < 0.25) text = `ta.macd(${taSource(1)}, ${pick(['12', '3', '2', '1'])}, ${pick(['26', '5', '4'])}, ${pick(['9', '2', '3', '1'])})`
    else if (k < 0.45) text = `ta.bb(${taSource(1)}, ${taLength()}, ${pick(['2', '1.5', '0'])})`
    else if (k < 0.65) text = `ta.kc(${taSource(1)}, ${taLength()}, ${pick(['2', '1.5'])}${chance(0.3) ? ', false' : ''})`
    else if (k < 0.85) { n = 2; text = `ta.supertrend(${chance(0.92) ? pick(['3', '1.5', '2', '0.5']) : pick(['0', '-1'])}, ${chance(0.92) ? pick(['10', '3', '1', '14']) : '0'})` }
    else if (k < 0.92) text = `ta.vwap(${taSource(1)}, ${pick(['bar_index % 5 == 0', 'close > open', 'false', 'true'])}, ${pick(['1', '2.5', '0', '-1'])})`
    else text = `ta.dmi(${pick(['14', '3', '1'])}, ${pick(['14', '3', '2'])})`
    emit(0, `[${names.slice(0, n).join(', ')}] = ${text}`)
    for (const v of names.slice(0, n)) declare(v, 'float', 'slot')
  }
  // Types and enums, and an object of each type.
  if (chance(0.6)) {
    const nt = 1 + int(2)
    for (let i = 0; i < nt; i++) declareType()
    for (const t of types) if (chance(0.6)) declareMethod(t)
    // Functions returning an object: `=> T.new(...)` (typed by name) or a
    // local one changed first (untyped).
    for (const t of types) {
      if (!chance(0.5)) continue
      const name = fresh('mk')
      const typed = chance(0.5)
      const num = t.fields.filter(f => f.type === 'float')
      if (typed || !num.length) lines.push(`${name}(x) => ${newObject(t)}`)
      else {
        lines.push(`${name}(x) =>`)
        lines.push(`    t = ${newObject(t)}`)
        lines.push(`    t.${pick(num).name} += x`)
        lines.push('    t')
      }
      ;(t.factories ??= []).push({name, typed: typed || !num.length})
    }
    for (const t of types) {
      const name = fresh('o')
      const fac = t.factories?.length && chance(0.5) ? pick(t.factories) : null
      emit(0, `${chance(0.6) ? 'var ' : ''}${name} = ${fac ? `${fac.name}(${gen('float', 1)})` : newObject(t)}`)
      declare(name, 'obj', 'slot', {udt: t, untyped: fac ? !fac.typed : false})
      // A map of objects of the type.
      const num = t.fields.filter(f => f.type === 'float')
      if (num.length && chance(0.3)) {
        const mn = fresh('mo')
        const f = pick(num)
        emit(0, `var ${mn} = map.new<string, ${t.name}>()`)
        emit(0, `${mn}.put(str.tostring(bar_index % 3), ${newObject(t)})`)
        const target = fresh('mv')
        emit(0, `${target} = ${chance(0.5) ? `nz(${mn}.get("1").${f.name})` : `(${mn}.contains("0") ? ${mn}.get("0").${f.name} : 0)`}`)
        declare(target, 'float', 'slot')
      }
      if (chance(0.5)) {
        const an = fresh('oa')
        emit(0, `var ${an} = array.new<${t.name}>()`)
        declare(an, 'oarr', 'slot', {udt: t})
        emit(0, `if ${an}.size() < 40`)
        emit(1, `${an}.push(${newObject(t)})`)
      }
    }
  }
  if (chance(0.4)) {
    declareEnum()
    const e = enums[0]
    const name = fresh('en')
    emit(0, `${e.name} ${name} = ${gen('bool', 2)} ? ${e.name}.${pick(e.members)} : ${e.name}.${pick(e.members)}`)
    declare(name, 'enum', 'slot', {en: e})
    emit(0, `plot(str.tostring(${name}))`)
    const sw = fresh('sw')
    emit(0, `${sw} = switch ${name}`)
    emit(1, `${e.name}.${e.members[0]} => 1`)
    emit(1, `${e.name}.${e.members[1]} => 2`)
    emit(1, '=> 0')
    declare(sw, 'int', 'slot')
  }
  // Seed maps.
  if (chance(0.5)) {
    const name = fresh('mp')
    const m = {key: pick(['string', 'int']), value: pick(['float', 'float', 'string'])}
    emit(0, `${chance(0.7) ? 'var ' : ''}${name} = map.new<${m.key}, ${m.value}>()`)
    declare(name, 'map', 'slot', m)
    emit(0, `${name}.put(${mapKey(m)}, ${mapValue(m, 2)})`)
  }
  // Seed matrices.
  if (chance(0.45)) {
    const name = fresh('mx')
    const m = {elem: pick(['float', 'float', 'int', 'string']), cols: 1 + int(3)}
    const rows = pick(['0', '1', '2', '3'])
    const init = m.elem === 'string' ? pick(['"x"', '""']) : m.elem === 'int' ? pick(['0', '1', '7']) : pick(['0.0', '1.5', 'na', 'close'])
    emit(0, `${chance(0.6) ? 'var ' : ''}${name} = matrix.new<${m.elem}>(${rows}, ${m.cols}${chance(0.8) ? ', ' + init : ''})`)
    declare(name, 'mat', 'slot', m)
    for (let i = int(3); i > 0; i--) matrixStatement(0)
  }
  // Seed arrays.
  for (const kind of ['farr', 'iarr', 'sarr']) {
    if (!chance(kind === 'farr' ? 0.7 : 0.4)) continue
    const name = fresh('arr')
    emit(0, `${chance(0.6) ? 'var ' : ''}${name} = ${newArray(kind)}`)
    declare(name, kind, 'slot')
  }
  // An array a function returns (not typed by name: optional method calls).
  if (chance(0.25)) {
    const fa = fresh('fa')
    if (chance(0.5)) lines.push(`${fa}(x) => array.from(x, 1.5, x * 2)`)
    else {
      lines.push(`${fa}(x) =>`)
      lines.push(`    ${chance(0.5) ? 'var ' : ''}r = array.new<float>()`)
      lines.push('    r.push(x)')
      lines.push('    if r.size() > 3')
      lines.push('        r.shift()')
      lines.push('    r')
    }
    const name = fresh('arr')
    emit(0, `${name} = ${fa}(${gen('float', 1)})`)
    declare(name, 'farr', 'slot')
  }
  const fcount = 1 + int(4)
  for (let i = 0; i < fcount; i++) declareFunction()
  // Calls from several places: each function at least once.
  for (const f of functions) {
    if (f.ret === 'tuple2') {
      const a = fresh('a'), b = fresh('b')
      emit(0, `[${a}, ${b}] = ${callText(f, 1)}`)
      declare(a, 'float', 'slot')
      declare(b, 'int', 'slot')
    } else {
      const name = fresh('c')
      emit(0, `${name} = ${callText(f, 1)}`)
      declare(name, f.ret, 'slot')
    }
  }
  const count = 4 + int(10)
  for (let i = 0; i < count; i++) statement(0, true)
  // Plot every global (no dead code), at most 60 plots; a plot with a
  // computed colour counts twice in the budget (64).
  let budget = 60
  for (const v of globals) {
    if (budget <= 0) break
    if (/arr$/.test(v.type)) { lines.push(`plot(str.tostring(${v.name}))`); budget--; continue }
    // An object's JSON (only here: an object field holding the JSON of an
    // object grows exponentially, as in JavaScript).
    if (v.type === 'obj' && chance(0.3)) { lines.push(`plot(str.tostring(${v.name}))`); budget--; continue }
    if (v.type === 'obj') {
      const f = v.udt.fields.find(f => f.type !== 'color' && f.type !== 'farr') ?? v.udt.fields.find(f => f.type !== 'farr') ?? v.udt.fields[0]
      if (f.type === 'farr') { lines.push(`plot(na(${v.name}) or na(${v.name}.${f.name}) ? 0 : ${v.name}.${f.name}.size())`); budget--; continue }
      lines.push(`plot(${f.type === 'color' ? 'close, color = ' : ''}${v.name}.${f.name})`)
      budget -= f.type === 'color' ? 2 : 1
      continue
    }
    if (v.type === 'enum') continue
    if (v.type === 'oarr') { lines.push(`plot(${v.name}.size())`); budget--; continue }
    if (v.type === 'mat') { lines.push(`plot(str.tostring(${v.name}))`); budget--; continue }
    if (v.type === 'map') { lines.push(`plot(str.tostring(${v.name}.keys()) + str.tostring(${v.name}.values()))`); budget--; continue }
    if (v.type === 'color' && chance(0.4) && budget >= 2) { lines.push(`plot(close, color = ${v.name})`); budget -= 2 }
    else { lines.push(`plot(${v.name})`); budget-- }
  }
  // The order of a statement's calls (gen-order.mjs), drawn apart.
  lines.push(...orderTail(lines.join('\n')))
  // The history of calls that give strings and objects (gen-history.mjs).
  lines.push(...historyTail(lines.join('\n')))
  // Names and scopes (gen-scopes.mjs).
  lines.push(...scopeTail(lines.join('\n')))
  return typedNa(lines.join('\n') + '\n', index)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const [seed = '1', count = '3'] = process.argv.slice(2)
  for (let i = 0; i < +count; i++) {
    console.log(`// ---- script ${i}`)
    console.log(generateScript(random(+seed * 100003 + i), i))
  }
}
