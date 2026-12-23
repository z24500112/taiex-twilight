// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts for DESIGN-M3.md §M14: requests made on the bars of other requests
// (two and three deep, in functions, blocks, tuples and conditions, through
// variables and parameters), objects and collections as requested values,
// calc_bars_count, the clock (time(tf), timenow, timeframe.*) and tables. Each
// script takes one of these in turn as its subject and one or two others along
// with it, among `var` counters, helper functions and statements that fail on a
// certain bar of a certain timeframe.
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts
// them.
//
//   import {generateScript, tags} from './gen-m3c.mjs'
//   node pine-rs/tools/gen-m3c.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m3c.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m3c.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

const SUBJECTS = ['nest', 'object', 'window', 'clock', 'table']
const NEST = ['direct', 'function', 'if', 'tuple', 'variable', 'parameter', 'condition', 'shared', 'loop', 'three', 'switch', 'lookahead']
const OBJECT = ['new', 'var', 'history', 'na', 'tuple', 'collection', 'mutated', 'parameter', 'inner', 'method']
const WINDOW = ['shared', 'zero', 'negative', 'variable', 'huge', 'chart', 'declared', 'nested', 'lookahead', 'growing']
const CLOCK = ['time', 'time_close', 'session', 'zone', 'back', 'timenow', 'seconds', 'change']
const TABLE = ['dashboard', 'function', 'setters', 'merge', 'clear', 'outside', 'delete', 'operand']
const MINUTES = {'1': 1, '5': 5, '15': 15, '30': 30, '60': 60, '240': 240, D: 1440, '1D': 1440, W: 10080, '1W': 10080, M: 43200}

export function generateScript(r, index = 0) {
  const int = n => Math.floor(r() * n), pick = a => a[int(a.length)], chance = p => r() < p
  const out = [], plots = []
  let serial = 0
  const id = p => `${p}_${++serial}`
  const tag = (subject, form, detail) => out.push(`//@ ${subject} ${form} ${detail}`)
  const plot = e => { if (plots.length < 24) plots.push(e) }
  const say = text => out.push(...text.split('\n'))

  const SMALL = ['5', '15', '30', '60', '240'], WIDE = ['D', '1D', 'W', '1W', 'M']
  const frame = () => chance(0.55) ? pick(SMALL) : pick(WIDE)
  const relation = (a, b) => MINUTES[a] === MINUTES[b] ? 'same' : MINUTES[a] < MINUTES[b] ? 'lower' : 'higher'
  const own = 'syminfo.tickerid'
  const ticker = () => pick([own, own, own, '""', '"TWSE:2330"', '"TWSE:2317"', '"TPEX:6488"'])
  const look = () => chance(0.12) ? ', barmerge.gaps_off, barmerge.lookahead_on' : chance(0.3) ? ', barmerge.gaps_off, barmerge.lookahead_off' : ''
  const request = (tf, e, rest = look()) => `request.security(${ticker()}, "${tf}", ${e}${rest})`

  // Names of number variables and functions of the script so far.
  const names = ['close', 'open', 'high', 'volume'], calls = []
  const num = (depth = 2) => {
    if (depth <= 0 || chance(0.25)) return pick([...names, 'bar_index', '1.5', 'close[1]'])
    switch (int(9)) {
      case 0: return `${num(depth - 1)} + ${num(depth - 1)}`
      case 1: return `nz(${num(depth - 1)}, ${1 + int(9)}) * ${1 + int(4)}`
      case 2: return `ta.sma(${num(depth - 2)}, ${2 + int(4)})`
      case 3: return 'ta.cum(1)'
      case 4: return `ta.ema(${pick(names)}, ${2 + int(5)})`
      case 5: return `(${bool(depth - 1)} ? ${num(depth - 1)} : ${num(depth - 1)})`
      case 6: return calls.length ? pick(calls)() : pick(names)
      case 7: return `math.max(${num(depth - 1)}, ${num(depth - 2)})`
      default: return `${pick(names)}[${int(4)}]`.replace(/^(.*)\[0\]$/, '$1')
    }
  }
  const bool = (depth = 1) => {
    switch (int(6)) {
      case 0: return 'close > open'
      case 1: return `bar_index % ${2 + int(4)} == ${int(2)}`
      case 2: return `ta.crossover(close, ta.sma(close, ${2 + int(4)}))`
      case 3: return `${num(depth - 1)} > ${num(depth - 1)}`
      case 4: return 'timeframe.isintraday'
      default: return 'high > high[1]'
    }
  }
  const variable = (value, kind = '') => {
    const v = id('v')
    out.push(`${kind}${v} = ${value}`)
    names.push(v)
    return v
  }
  // A counter: what runs too often or not at all shows.
  const count = () => {
    const c = id('c')
    say(`var ${c} = 0\n${c} += ${1 + int(9)}`)
    names.push(c)
    return c
  }
  const more = () => {
    const c = names.filter(n => n.startsWith('c_'))
    if (c.length) out.push(`${pick(c)} += ${1 + int(9)}`)
  }
  const helper = () => {
    const f = id('f')
    say(pick([
      `${f}(x) =>\n    var n = 0\n    n += 1\n    x * 0 + n`,
      `${f}(x) => ta.sma(x, ${2 + int(3)}) + nz(x[1])`,
      `${f}(x) =>\n    var float m = 0.0\n    if x > nz(x[1])\n        m := x\n    m`,
      `${f}(x) =>\n    s = 0.0\n    for i = 0 to 2\n        s += nz(x[i])\n    s`,
    ]))
    calls.push(() => `${f}(${pick(names)})`)
  }
  // Fails on a certain bar, in some of the contexts only.
  const failing = () => {
    const at = pick([8, 20, 45, 100, 300])
    if (chance(0.5)) variable(`close[bar_index > ${at} ? ${pick([-1, 20000])} : 1]`)
    else {
      const f = id('f')
      say(`${f}(x) =>\n    a = array.from(1.0, 2.0)\n    a.get(bar_index > ${at} ? 5 : 1) + x`)
      variable(`${f}(close)`)
    }
  }
  const around = () => {
    for (let n = int(4); n > 0; n--) pick([count, more, more, helper, () => variable(num())])()
    if (chance(0.06)) failing()
  }

  // ---- requests on the bars of requests
  const nest = (form = pick(NEST)) => {
    const outer = frame(), inner = frame()
    tag('nest', form, relation(inner, outer))
    const g = id('g'), v = id('r')
    const take = e => { out.push(`${v} = ${e}`); names.push(v); plot(v) }
    switch (form) {
      case 'direct':
        take(request(outer, `${request(inner, num())} ${pick(['+', '*', '-'])} ${num(1)}`))
        break
      case 'function':
        say(`${g}(x) =>\n    var n = 0\n    n += 1\n    a = ${request(inner, `${num()} + n`)}\n    a + x * ${int(2)}`)
        take(request(outer, `${g}(${num(1)})`))
        if (chance(0.4)) take2(`${g}(${num(1)})`)
        break
      case 'if':
        say(`${g}(x) =>\n    var n = 0\n    a = 0.0\n    if ${bool()}\n        n += 1\n        a := ${request(inner, `${num(1)} + n`)}\n    else if ${bool()}\n        n += 10\n        a := ${chance(0.5) ? request(frame(), `n + ${num(1)}`) : 'x'}\n    nz(a) + n`)
        take(request(outer, `${g}(${num(1)})`))
        break
      case 'tuple': {
        const [p, q] = [id('p'), id('q')]
        say(`${g}() =>\n    [a, b] = ${request(inner, `[${num()}, ${num(1)}]`)}\n    [a, b, nz(a) + nz(b)]`)
        const s = id('s')
        out.push(`[${p}, ${q}, ${s}] = ${request(outer, `${g}()`)}`)
        names.push(p, q, s)
        for (const n of [p, q, s]) plot(n)
        break
      }
      case 'variable': {
        const x = variable(request(inner, num()))
        if (chance(0.5)) variable(`${x} + ${num(1)}`)
        take(request(outer, `${names.at(-1)} + ${num(1)}`))
        plot(x)
        break
      }
      case 'parameter': {
        const x = variable(request(inner, num()))
        say(`${g}(x) => ${request(outer, `nz(x) * 2 + ${num(1)}`)}`)
        take(`${g}(${x})`)
        break
      }
      case 'condition':
        take(request(outer, `${request(inner, bool())} ? ${num(1)} : ${num(1)}`))
        break
      case 'shared':
        say(`${g}(tf) =>\n    var n = 0\n    n += 1\n    ${request('@', `${num(1)} + n`).replace('"@"', 'tf')}`)
        plot(variable(`${g}("${inner}")`))
        take(request(outer, `${g}("${frame()}") + ${g}("${inner}")`))
        break
      case 'loop':
        say(`${g}(x) =>\n    s = 0.0\n    for i = 0 to ${1 + int(3)}\n        if ${bool()}\n            continue\n        s += nz(${request(inner, num(1))}) + i\n    s + x`)
        take(request(outer, `${g}(${num(1)})`))
        break
      case 'three': {
        const h = id('h')
        say(`${g}() => ${request(frame(), num())}`)
        say(`${h}(x) =>\n    a = ${request(inner, `${g}() + ${num(1)}`)}\n    nz(a) + x`)
        take(request(outer, `${h}(${num(1)})`))
        break
      }
      case 'switch':
        say(`${g}(x) =>\n    a = switch ${chance(0.5) ? 'bar_index % 3' : ''}\n        ${chance(0) ? '' : ''}@0 => ${request(inner, num(1))}\n        @1 => ${chance(0.5) ? request(frame(), num(1)) : 'x'}\n        => 1.0\n    nz(a) + x`)
        {
          const plain = / switch \n/.test(out.slice(-6).join('\n') + '\n')
          for (let i = out.length - 6; i < out.length; i++) out[i] = out[i].replace('@0', plain ? 'close > open' : '0').replace('@1', plain ? 'bar_index % 2 == 0' : '1').replace('switch ', plain ? 'switch' : 'switch ')
        }
        take(request(outer, `${g}(${num(1)})`))
        break
      default:
        take(request(outer, request(inner, num(1), ', barmerge.gaps_off, barmerge.lookahead_on'), ', barmerge.gaps_off, barmerge.lookahead_on'))
    }
    function take2(e) { const w = variable(e); plot(w) }
  }

  // ---- objects and collections
  let type
  const object = (form = pick(OBJECT)) => {
    if (!type) {
      type = id('T')
      const inner = id('P')
      say(`enum E${type}\n    up\n    down\ntype ${inner}\n    float v = 1.5\n    int k`)
      say(`type ${type}\n    float f\n    int n = 3\n    bool b\n    string s = "s"\n    color c = color.red\n    E${type} e = E${type}.up\n    ${inner} p\n    array<float> a`)
      type = {name: type, inner}
    }
    const T = type.name, P = type.inner, tf = frame(), v = id('o'), g = id('g')
    tag('object', form, chance(0.5) ? 'field' : 'whole')
    const read = o => {
      plot(`na(${o}) ? -1 : ${o}.f`)
      const field = pick([`na(${o}) ? na : ${o}.n + (${o}.b ? 1 : 0)`, `na(${o}) ? 0 : str.length(${o}.s)`, `na(${o}) ? 0 : color.r(${o}.c)`, `na(${o}) ? 0 : ${o}.e == E${T}.up ? 1 : 2`,
        `na(${o}) or na(${o}.p) ? 0 : ${o}.p.v`])
      const n = variable(field)
      plot(n)
    }
    const made = () => `${T}.new(${num(1)}, ${pick(['bar_index', '7', 'na'])}, ${bool()}, ${pick(['"up"', 'str.tostring(close)', 'timeframe.period'])}, ${pick(['color.blue', 'color.new(color.green, 40)', 'na'])}, p = ${pick([`${P}.new(${num(1)}, bar_index)`, 'na'])})`
    switch (form) {
      case 'new':
        out.push(`${v} = ${request(tf, made())}`)
        read(v)
        break
      case 'var':
        say(`var ${T} ${g} = ${T}.new(0.0, 1, false)\n${g}.f += close\n${g}.n += 1\nif ${bool()}\n    ${g}.b := not ${g}.b\n    ${g}.s += "x"\n    ${g}.s := str.substring(${g}.s, 0, math.min(5, str.length(${g}.s)))`)
        out.push(`${v} = ${request(tf, g)}`)
        out.push(`${g}.f += 1000`)
        read(v)
        break
      case 'history':
        say(`${g}() =>\n    ${T} o = ${made()}\n    ${T} p = o[1]\n    na(p) ? o : p`)
        out.push(`${v} = ${request(tf, chance(0.5) ? `${g}()` : `${g}()`)}`)
        read(v)
        plot(`na(${v}[1]) ? -5 : ${v}[1].f`)
        break
      case 'na':
        say(`${g}(x) =>\n    var ${T} o = na\n    if ${bool()}\n        o := ${T}.new(x, bar_index)\n    else if ${bool()}\n        o := na\n    o`)
        out.push(`${T} ${v} = ${request(tf, `${g}(${num(1)})`)}`)
        read(v)
        break
      case 'tuple': {
        const [a, b] = [id('a'), id('b')]
        say(`${g}() =>\n    ${T} o = ${made()}\n    [o, o.f + 1, o.s]`)
        out.push(`[${v}, ${a}, ${b}] = ${request(tf, `${g}()`)}`)
        read(v)
        plot(a); plot(`str.length(${b})`)
        break
      }
      case 'collection': {
        const what = int(3)
        if (what === 0) {
          say(`${g}(x) =>\n    var array<float> a = array.new<float>()\n    a.push(x)\n    if a.size() > 4\n        a.shift()\n    a`)
          out.push(`${v} = ${request(tf, `${g}(${num(1)})`)}`)
          plot(`na(${v}) ? -1 : ${v}.size() + nz(${v}.sum())`)
        } else if (what === 1) {
          say(`${g}(x) =>\n    var map<string, float> m = map.new<string, float>()\n    m.put(str.tostring(bar_index % 3), x)\n    m`)
          out.push(`${v} = ${request(tf, `${g}(${num(1)})`)}`)
          plot(`na(${v}) ? -1 : nz(${v}.get("1")) + ${v}.size()`)
        } else {
          say(`${g}(x) =>\n    ${T} o = ${T}.new(x, 1, a = array.from(x, x + 1))\n    o.a.push(3)\n    o`)
          out.push(`${v} = ${request(tf, `${g}(${num(1)})`)}`)
          plot(`na(${v}) ? -1 : ${v}.a.size() + nz(${v}.a.get(0))`)
        }
        break
      }
      case 'mutated':
        out.push(`${v} = ${request(tf, made())}`)
        say(`if not na(${v})\n    ${v}.f += 1\n    ${v}.n := bar_index`)
        read(v)
        plot(`na(${v}[1]) ? -5 : ${v}[1].f`)
        break
      case 'parameter':
        say(`${g}(${T} o, float x) =>\n    na(o) ? x : o.f + x`)
        out.push(`${v} = ${request(tf, made())}`)
        plot(variable(`${g}(${v}, ${num(1)})`))
        plot(variable(request(frame(), `${g}(${T}.new(${num(1)}), 1)`)))
        break
      case 'inner':
        say(`${g}() =>\n    ${T} o = ${request(frame(), made())}\n    na(o) ? ${T}.new(1.0, 2) : o`)
        out.push(`${v} = ${request(tf, `${g}()`)}`)
        read(v)
        break
      default:
        say(`method ${g}(${T} this, float x) =>\n    this.f += x\n    this`)
        say(`var ${T} ${v}o = ${T}.new(1.0, 1)`)
        out.push(`${v} = ${request(tf, `${v}o.${g}(${pick(['1', 'close'])})`)}`)
        read(v)
        plot(`${v}o.f`)
    }
  }

  // ---- calc_bars_count
  const counter = () => pick(['bar_index', 'ta.cum(1)', 'ta.sma(close, 3)', num(1), ...names.filter(n => n.startsWith('c_'))])
  const few = () => pick([1, 2, 3, 5, 8, 12, 20, 33, 60, 200])
  let declared
  const windows = (form = pick(WINDOW)) => {
    const tf = frame()
    tag('window', form, tf)
    const ask = (frame, e, n, rest = '') => { const v = variable(`request.security(${own}, "${frame}", ${e}${rest}${n === undefined ? '' : `, calc_bars_count = ${n}`})`); plot(v); return v }
    switch (form) {
      case 'shared':
        for (let k = 2 + int(2); k > 0; k--) { ask(chance(0.8) ? tf : frame(), counter(), chance(0.25) ? undefined : few()); if (chance(0.3)) more() }
        break
      case 'zero':
        ask(tf, counter(), pick([0, 0, 'int(0.5)', 'bar_index % 2 * 0']))
        break
      case 'negative':
        ask(tf, counter(), pick(['-1', '-5', 'bar_index > 3 ? -2 : 5', 'int(close) * -1']))
        break
      case 'variable': {
        const n = id('n')
        out.push(`${n} = input.int(${few()}, "${n}")`)
        ask(tf, counter(), n)
        if (chance(0.5)) ask(tf, counter(), `${n} * 2`)
        break
      }
      case 'huge':
        ask(tf, counter(), pick([100000, 5000000, 1999999]))
        break
      case 'chart': {
        const v = variable(`request.security(${pick([own, '""'])}, ${pick(['timeframe.period', '""'])}, ${counter()}, calc_bars_count = ${few()})`)
        plot(v)
        if (chance(0.5)) plot(variable(`request.security(${own}, timeframe.period, ${counter()})`))
        break
      }
      case 'declared':
        declared ??= few()
        ask(tf, counter(), chance(0.5) ? few() : undefined)
        plot('bar_index')
        break
      case 'nested': {
        const g = id('g')
        say(`${g}() => request.security(${own}, "${tf}", ${counter()}, calc_bars_count = ${few()})`)
        ask(frame(), `${g}()`, chance(0.5) ? few() : undefined)
        if (chance(0.5)) ask(tf, counter(), few())
        break
      }
      case 'lookahead':
        ask(tf, counter(), few(), ', lookahead = barmerge.lookahead_on')
        break
      default:
        ask(tf, counter(), pick(['bar_index + 1', 'bar_index > 9 ? 30 : 10', '3 + bar_index % 4']))
    }
  }

  // ---- the clock
  const clock = (form = pick(CLOCK)) => {
    const tf = pick(['"D"', '"1D"', '"60"', '"15"', '"5"', '"W"', '"M"', '"240"', '"30"', 'timeframe.period', '""'])
    const e = {
      time: `time(${tf})`,
      time_close: `time_close(${tf})`,
      session: `time(${tf}, "${pick(['0900-1100', '1000-1330:23456', '0900-1330:135'])}")`,
      zone: `time(${tf}, "${pick(['0900-1200', '0100-0400'])}", "${pick(['Asia/Taipei', 'UTC'])}")`,
      back: `time(${tf}, bars_back = ${pick([0, 1, 2, -1])})`,
      timenow: pick(['timenow', 'math.min(timenow, nz(time_close, timenow))', '(barstate.islast ? timenow - time : na)']),
      seconds: `timeframe.in_seconds(${pick(['', tf])})`,
      change: `(timeframe.change(${pick(['"D"', '"W"', '"60"', '"M"'])}) ? 1 : 0)`,
    }[form]
    const where = pick(['chart', 'request', 'inner', 'function'])
    tag('clock', form, where)
    const v = where === 'chart' ? variable(e) : where === 'request' ? variable(request(frame(), e)) : (() => {
      const g = id('g')
      say(where === 'inner' ? `${g}() => ${request(frame(), e)}` : `${g}() =>\n    a = ${e}\n    nz(a) - nz(a[1])`)
      return variable(where === 'inner' ? request(frame(), `${g}()`) : chance(0.5) ? request(frame(), `${g}()`) : `${g}()`)
    })()
    plot(`${v} / 1000`)
    if (chance(0.3)) { const c = id('c'); say(`var ${c} = 0\nif ta.change(${form === 'timenow' ? 'time("D")' : v}) != 0\n    ${c} += 1`); names.push(c); plot(c) }
  }

  // ---- tables
  let board
  const table = (form = pick(TABLE)) => {
    if (!board) {
      board = id('t')
      out.push(`var ${pick(['table ', ''])}${board} = table.new(${pick(['position.top_right', 'position.bottom_left'])}, 3, 6${pick([', color.new(color.black, 20), color.gray, 1', ', border_width = 1', ''])})`)
    }
    const t = board
    const when = chance(0.6) ? 'if barstate.islast' : `if ${bool()}`
    tag('table', form, when === 'if barstate.islast' ? 'last' : 'any')
    const text = () => pick([`str.tostring(${num(1)})`, '"a"', 'timeframe.period', `str.tostring(${pick(names)}, "#.##")`])
    const col = () => pick(['color.red', 'color.new(color.blue, 60)', 'na', '(close > open ? color.red : color.green)'])
    const option = () => pick(['', `, text_color = ${col()}`, `, bgcolor = ${col()}, text_size = size.small`, ', width = 10, height = 5', `, text_halign = text.align_left, tooltip = ${text()}`])
    switch (form) {
      case 'dashboard':
        say(`${when}\n    table.cell(${t}, 0, ${int(6)}, ${text()}${option()})\n    table.cell(${t}, ${int(3)}, ${int(6)}, ${text()}${option()})\n    ${t}.cell(1, 1, ${text()})`)
        break
      case 'function': {
        const f = id('w')
        say(`${f}(table x, int row, string s, color c) =>\n    table.cell(x, 0, row, s, text_color = c)\n    table.cell(x, 1, row, s + "!", bgcolor = color.new(c, 80))\n    row + 1`)
        say(`${when}\n    ${f}(${t}, ${int(6)}, ${text()}, ${pick(['color.red', 'close > open ? color.red : color.green'])})`)
        break
      }
      case 'setters':
        say(`${when}\n    table.cell(${t}, 0, 0, ${text()})\n    table.cell_set_text(${t}, 0, 0, ${text()})\n    ${t}.cell_set_bgcolor(0, 0, ${col()})\n    table.${pick(['set_position(' + t + ', position.middle_center)', 'set_bgcolor(' + t + ', color.navy)', 'set_border_width(' + t + ', 2)', 'set_frame_color(' + t + ', color.red)'])}`)
        break
      case 'merge':
        say(`${when}\n    table.cell(${t}, 0, 0, ${text()})\n    table.merge_cells(${t}, 0, 0, ${int(3)}, ${int(3)})`)
        break
      case 'clear':
        say(`table.cell(${t}, bar_index % 3, bar_index % 6, ${text()})\n${when}\n    table.clear(${t}, 0, 0${pick(['', ', 1, 1', ', 2, 5'])})`)
        break
      case 'outside':
        say(`if bar_index == ${pick([5, 25, 500])}\n    table.cell(${t}, ${pick([3, 2, -1])}, ${pick([6, 5, 0])}, ${text()})`)
        break
      case 'delete':
        say(`if ${bool()}\n    table.delete(${t})\n    ${t} := table.new(position.top_left, 3, 6)\ntable.cell(${t}, 0, 0, ${text()})`)
        break
      default: {
        // A function that writes to a table and is asked for elsewhere.
        const f = id('w')
        say(`${f}(x) =>\n    var n = 0\n    n += 1\n    table.cell(${t}, 2, n % 6, str.tostring(x))\n    n + x`)
        plot(variable(`${f}(${num(1)})`))
        plot(variable(request(frame(), num(1))))
      }
    }
  }

  const subject = SUBJECTS[index % SUBJECTS.length], turn = Math.floor(index / SUBJECTS.length)
  const make = {nest, object, window: windows, clock, table}
  const forms = {nest: NEST, object: OBJECT, window: WINDOW, clock: CLOCK, table: TABLE}
  around()
  if (chance(0.3)) make[pick(SUBJECTS)]()
  make[subject](forms[subject][turn % forms[subject].length])
  around()
  for (let k = int(3); k > 0 && out.length < 60; k--) { make[pick(SUBJECTS)](); if (chance(0.5)) more() }
  if (chance(0.4)) { const f = id('v'); out.push(`${f} = ${request(frame(), num())}`); plot(f) }
  const head = ['//@version=6', `indicator("t", overlay = true${declared === undefined ? '' : `, calc_bars_count = ${declared}`})`]
  const c = names.filter(n => n.startsWith('c_'))
  return [...head, ...out, ...plots.map(e => `plot(${e})`), ...c.slice(0, 4).map(n => `plot(${n})`)].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 1000003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form, detail] of tags(script)) for (const k of [`${subject} ${form}`, `${subject} ${form} ${detail}`]) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k.split(' ').length === 2 ? '' : '    '}${k}: ${n}`)
}
