// SPDX-License-Identifier: AGPL-3.0-only
//
// A grammar-based generator of M2 phase-2 and phase-3 scripts (DESIGN.md §3
// phases 2 and 3): the phase-1 expressions plus the history operator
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
//   import {generateScript} from './gen-phase23.mjs'
//   const source = generateScript(random(seed), index)
//
//   node pine-rs/tools/gen-phase23.mjs [seed] [count]     print scripts

import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {typedNa} from './typed-na.mjs'

export function generateScript(r, index = 0, {maxDepth = 4} = {}) {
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

  const intLiterals = ['0', '1', '2', '3', '7', '10', '100', '5000', '86400000', '12']
  const floatLiterals = ['0.1', '0.5', '1.5', '2.5', '-0.5', '1e-7', '1e-10', '1.0000000001', '1e300', '-0.0', '3.14159', '0.0', '2.0']
  const floatSeries = ['open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']
  const intSeries = ['bar_index', 'time', 'time_close', 'last_bar_index']
  const barstates = ['isfirst', 'islast', 'ishistory', 'isrealtime', 'isnew', 'isconfirmed', 'islastconfirmedhistory']
  const strings = ['"a"', '""', '"1.5"', '"abc"', '"b"', '"é"']
  const colors = ['color.red', 'color.green', 'color.blue', '#FF0000', '#00ff00', '#12345678']
  const unaryMath = ['abs', 'ceil', 'floor', 'round', 'sign', 'sqrt', 'exp', 'log', 'sin', 'cos', 'atan']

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
    if (k < 0.82 && type !== 'string') return `(${recordExpr(type, d + 1)})[${pick(['1', '2', '0', 'bar_index % 3', '4'])}]`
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
        if (k < 0.92) return `int(${gen('float', d)})`
        return leaf(type)
      }
      case 'bool': {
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
        if (k < 0.82) return `(${gen('bool', d)} ? ${gen('bool', d)} : ${gen('bool', d)})`
        return leaf('bool')
      }
      case 'string': {
        const k = r()
        if (k < 0.35) return `${gen('string', d)} + ${gen('string', d)}`
        if (k < 0.5) return `(${gen('bool', d)} ? ${chance(0.2) ? 'na' : gen('string', d)} : ${chance(0.2) ? 'na' : gen('string', d)})`
        if (k < 0.6) {
          const slots = visible().filter(v => v.kind === 'slot' && v.type === 'string')
          if (slots.length) return `${pick(slots).name}[${pick(['1', '0', '2'])}]`
        }
        return leaf('string')
      }
      case 'color':
        if (chance(0.4)) return `(${gen('bool', d)} ? ${gen('color', d)} : ${gen('color', d)})`
        return leaf('color')
    }
  }
  const wrap = e => /^[\w.#"]+$/.test(e) ? e : `(${e})`

  // ---------------------------------------------------------------------
  // Statements.

  const lines = []
  const emit = (indent, text) => lines.push('    '.repeat(indent) + text)
  const numberType = () => pick(['float', 'float', 'int'])
  const anyType = () => pick(['float', 'float', 'float', 'int', 'int', 'bool', 'bool', 'string'])

  function declare(name, type, kind, extra = {}) {
    const v = {name, type, kind, ...extra}
    scopes.at(-1).vars.push(v)
    if (scopes.length === 1 && kind === 'slot') globals.push(v)
    return v
  }

  // A small, terminating loop bound.
  function bound() {
    return pick(['0', '1', '2', '3', '4', '5', 'bar_index % 4', 'bar_index % 6', 'int(math.abs(close - open)) % 4',
      '3 - bar_index % 4', 'na', '2.5'])
  }

  function assignable(types = ['float', 'int', 'bool', 'string']) {
    return visible().filter(v => v.kind !== 'counter' && types.includes(v.type) && !(v.kind === 'local' && !inLocal()))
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
    // Loops always write a global (they would be dead code otherwise).
    const targets = globals.filter(v => v.type === 'float' && visible().includes(v))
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
    emit(indent, `while ${w} < ${pick(['3', '5', 'bar_index % 4'])}${chance(0.3) ? ' and ' + gen('bool', 2) : ''}`)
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
    if (k < 0.69 && loopDepth < 2) return forStatement(indent)
    if (k < 0.72 && loopDepth < 2 && !noDecl) return whileStatement(indent)
    if (k < 0.82 && !noDecl) {
      // An if/switch value, declared or assigned.
      const type = pick(['float', 'float', 'int', 'bool', 'string'])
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
    if (k < 0.93 && top) {
      emit(indent, 'once')
      scopes.push({vars: [], local: false})
      if (!assignment(indent + 1)) emit(indent + 1, gen('float', 1))
      scopes.pop()
      return
    }
    if (!assignment(indent)) emit(indent, gen('float', 1))
  }

  lines.push('//@version=6')
  lines.push(`indicator("G${index}")`)
  // Seed globals of every type.
  for (const type of ['float', 'int', 'bool', 'string']) {
    const name = fresh('v')
    emit(0, `${type === 'float' && chance(0.3) ? 'var ' : ''}${name} = ${gen(type, 1)}`)
    declare(name, type, 'slot')
  }
  const count = 4 + int(10)
  for (let i = 0; i < count; i++) statement(0, true)
  // Plot every global (no dead code), at most 60.
  for (const v of globals.slice(0, 60)) lines.push(`plot(${v.name})`)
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
