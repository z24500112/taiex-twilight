// SPDX-License-Identifier: AGPL-3.0-only
//
// Every combination of a few lists for M7: the compiler errors of TradingView
// (`front/calls.rs`, `front/shadows.rs`: web/src/pine-calls.ts, pine-shadows.ts)
// and the forms that ran on TradingView alone before. Most of the scripts of
// the first families end in an error; which one of several comes first, its
// text and its place are what is compared.
//
//   tuples     how many values each side has × what stands on the right × where
//   branches   an `if` or a `switch` whose branches give tuples of other sizes
//   arguments  the type of a parameter × what is given for it; too many, too
//              few, unknown names; a function, a method, a library's
//   methods    what a method is called on × its name × the script's own ones
//   constants  the history of literals and constants × where
//   fields     unknown fields, the history of a field × of what × where
//   shadows    a variable named like a built-in one × how it is declared ×
//              where the built-in is read, before and behind
//   getters    a function that gives a built-in value × how × how it is used
//   unnamed    the history of a field of a value without a name × what × where
//   past       the history of a `?:`, of a history, of na; a field of a field of a
//              call as an argument × where
//   defaults   a field's default × its type × where the object is made
//   loops      `for … in` over a collection × which overload its elements choose
//   enums      enums as the keys and the values of maps and arrays
//   blocks     an `if`, a `switch` or a loop with a value × what gives it × who
//              takes it
//   firsts     what a `var` starts with × where
//   ends       what a function ends with × a part with a past or a state × where
//   overlaps   a method of the script named like a collection's: the type and the
//              arguments it takes × which built-in is called × where
//
//   node pine-rs/tools/grid-m7.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:15,60:20
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
const {joinLibraries} = createRequire(import.meta.url)('./libraries.cjs')

const script = (body, imports = [], declared = 'indicator("t")') => ['//@version=6', declared, ...imports, body].join('\n') + '\n'
const text = (body, libraries, imports = ['import U/Lib/1 as a'], declared) => joinLibraries(script(body, imports, declared), libraries)
const lib = (body, name = 'Lib') => `//@version=6\nlibrary("${name}")\n${body}\n`
const indent = (body, n = 1) => body.split('\n').map(l => '    '.repeat(n) + l).join('\n')

const FAMILIES = {
  tuples(write) {
    const names = n => Array.from({length: n}, (_, i) => 'v' + i)
    const RIGHT = {}
    for (const n of [2, 3]) Object.assign(RIGHT, {
      [`function${n}`]: [`f() => [${names(n).map((_, i) => `close + ${i}`).join(', ')}]`, 'f()'],
      [`block${n}`]: [`f() =>\n    x = close\n    [${names(n).map(() => 'x').join(', ')}]`, 'f()'],
      [`request${n}`]: ['', `request.security(syminfo.tickerid, "W", [${names(n).map(() => 'close').join(', ')}])`],
      [`asked${n}`]: [`f() => [${names(n).map(() => 'close').join(', ')}]`, 'request.security(syminfo.tickerid, "W", f())'],
      [`if${n}`]: ['', `if close > open\n    [${names(n).map(() => 'close').join(', ')}]\nelse\n    [${names(n).map(() => 'open').join(', ')}]`],
      [`switch${n}`]: ['', `switch\n    close > open => [${names(n).map(() => 'close').join(', ')}]\n    => [${names(n).map(() => 'open').join(', ')}]`],
      [`for${n}`]: ['', `for i = 0 to 1\n    [${names(n).map(() => 'close * i').join(', ')}]`],
      [`last${n}`]: [`f() =>\n    if close > open\n        [${names(n).map(() => '1').join(', ')}]\n    else\n        [${names(n).map(() => '2').join(', ')}]`, 'f()'],
      [`through${n}`]: [`g() => [${names(n).map(() => 'close').join(', ')}]\nf() => g()`, 'f()'],
    })
    Object.assign(RIGHT, {macd: ['', 'ta.macd(close, 3, 5, 2)'], bb: ['', 'ta.bb(close, 5, 2)'], supertrend: ['', 'ta.supertrend(2, 3)'], vwap: ['', 'ta.vwap(hlc3, timeframe.change("W"))'], vwap3: ['', 'ta.vwap(hlc3, timeframe.change("W"), 1)'],
      scalar: ['f() => close', 'f()'], close: ['', 'close'], number: ['', '5'], sum: ['', 'close + 1'], sma: ['', 'ta.sma(close, 2)'], typed: ['f() =>\n    float x = close\n    x', 'f()'], ternary: ['', 'close > open ? 1 : 2'], object: ['type T\n    float v', 'T.new(1)'], array: ['', 'array.from(1, 2)'], input: ['', 'input.int(3)'], na: ['', 'na']})
    const place = {global: (left, right) => `[${left.join(', ')}] = ${right}\n${left.filter(x => x !== '_').map(x => `plot(${x})`).join('\n')}`,
      function: (left, right) => `z() =>\n${indent(`[${left.join(', ')}] = ${right}`)}\n    ${left[0]}\nplot(z())`,
      block: (left, right) => `if bar_index > 2\n${indent(`[${left.join(', ')}] = ${right}`)}\n    log.info(str.tostring(${left[0]}))\nplot(close)`}
    for (const [r, [before, right]] of Object.entries(RIGHT)) for (const n of [1, 2, 3, 4]) for (const [p, of] of Object.entries(place)) write(`${r}-${n}-${p}`, script(`${before}\n${of(names(n), right)}`))
    // Where one value is wanted.
    const ONE = {declared: x => `v = ${x}\nplot(close)`, typed: x => `float v = ${x}\nplot(v)`, var: x => `var v = ${x}\nplot(close)`, assigned: x => `v = 1.0\nv := ${x}\nplot(v)`, untyped: x => `float v = na\nv := ${x}\nplot(close)`, plot: x => `plot(${x})`, named: x => `plot(series = ${x})`, argument: x => `h(k) => close\nplot(h(${x}))`, sma: x => `plot(ta.sma(${x}, 2))`, sum: x => `plot(${x} + 1)`, statement: x => `${x}\nplot(close)`}
    for (const [r, [before, right]] of Object.entries(RIGHT)) if (!right.includes('\n')) for (const [o, of] of Object.entries(ONE)) write(`one-${r}-${o}`, script(`${before}\n${of(right)}`))
  },
  branches(write) {
    const GIVES = {two: '[close, 1]', three: '[close, 1, true]', one: 'close', na: 'na', call: 'g()', texts: '["a", close]', unknown: '[k, 1]', literal: '[1, 2.5]'}
    const SHAPES = {if: (a, b) => `if close > open\n    ${a}\nelse\n    ${b}`, ifs: (a, b) => `if close > open\n    q = close\n    ${a}\nelse\n    ${b}`, elseif: (a, b) => `if close > open\n    ${a}\nelse if close > 5\n    ${b}\nelse\n    ${a}`, switch: (a, b) => `switch\n    close > open => ${a}\n    => ${b}`, arms: (a, b) => `switch bar_index % 3\n    0 => ${a}\n    1 =>\n        q = close\n        ${b}\n    => ${a}`, noelse: a => `if close > open\n    ${a}`}
    for (const [x, a] of Object.entries(GIVES)) for (const [y, b] of Object.entries(GIVES)) for (const [s, of] of Object.entries(SHAPES)) {
      if (s === 'noelse' && y !== 'two') continue
      write(`${x}-${y}-${s}`, script(`u(x) => x\nk = u(close)\ng() => [close, open]\n[p, q0] = ${of(a, b)}\nplot(p)`))
      write(`${x}-${y}-${s}-function`, script(`u(x) => x\nk = u(close)\ng() => [close, open]\nf() =>\n${indent(of(a, b))}\n[p, q0] = f()\nplot(p)`))
    }
  },
  arguments(write) {
    const TYPES = ['float', 'int', 'bool', 'string', 'color', 'simple int', 'series float', 'const string', 'array<float>', '']
    const GIVEN = {close: 'close', index: 'bar_index', number: '3', half: '1.5', true: 'true', compare: 'close > open', text: '"x"', tostring: 'str.tostring(close)', red: 'color.red', hex: '#ff0000', shade: 'color.new(color.red, 50)', na: 'na', input: 'input.int(3)', sma: 'ta.sma(close, 2)', cross: 'ta.cross(close, open)', since: 'ta.barssince(close > open)', change: 'ta.change(close)', valuewhen: 'ta.valuewhen(close > open, true, 0)', user: 'g()', flag: 'b()', variable: 'v', list: 'array.from(1.0, 2.0)', ternary: 'close > open ? 1 : 2', and: 'close > open and true', tuple: '[1, 2]', object: 'T.new(1)', element: 'arr.get(0)', field: 't.v', mintick: 'syminfo.mintick', last: 'barstate.islast', length: 'str.length("abc")'}
    const before = 'type T\n    float v\ng() => close\nb() => close > open\nv = bar_index\narr = array.from(1, 2)\nt = T.new(2)'
    const body = ty => ({bool: 'x ? 1 : 0', string: 'str.length(x)', 'const string': 'str.length(x)', color: 'color.r(x)', 'array<float>': 'x.size()'})[ty] ?? 'x * 2'
    for (const ty of TYPES) for (const [n, given] of Object.entries(GIVEN)) {
      const id = `${ty.replace(/\W/g, '') || 'untyped'}-${n}`, f = `f(${ty && ty + ' '}x) => ${ty ? body(ty) : '1'}`
      write(id, script(`${before}\n${f}\nplot(f(${given}))`))
      if (n !== 'tuple') write(`${id}-method`, script(`${before}\nmethod ${f.replace('(', '(int self, ')}\nplot(v.f(${given}))`))
      write(`${id}-library`, text(`${before}\nplot(a.f(${given}))`, {'U/Lib/1': lib('export ' + f)}))
    }
    const CALLS = {none: '', one: '1', two: '1, 2', three: '1, 2, 3', four: '1, 2, 3, 4', named: 'q = 2, p = 1', mixed: '1, r = 3, q = 2', unknown: '1, 2, zz = 3', twice: '1, 2, p = 3', extra: '1, 2, 3, r = 4', only: 'r = 3'}
    const FORMS = {function: [n => `f${n} => p + q + r`, 'f'], block: [n => `f${n} =>\n    x = p + q\n    x + r`, 'f']}
    for (const [c, args] of Object.entries(CALLS)) {
      for (const [w, [declare, name]] of Object.entries(FORMS)) for (const [d, params] of Object.entries({optional: '(float p, float q, float r = 3)', all: '(p = 1, q = 2, r = 3)', required: '(p, q, r)'})) {
        write(`calls-${c}-${w}-${d}`, script(`${declare(params)}\nplot(${name}(${args}))`))
        write(`calls-${c}-${w}-${d}-library`, text(`plot(a.f(${args}))`, {'U/Lib/1': lib('export ' + declare(params.replace('(p, q, r)', '(float p, float q, float r)').replace('(p = 1, q = 2, r = 3)', '(float p = 1, float q = 2, float r = 3)')))}))
        write(`calls-${c}-${w}-${d}-inside`, script(`${declare(params)}\ng() =>\n    y = f(${args})\n    y\nplot(g())`))
      }
      for (const kind of ['indicator', 'strategy']) if (c === 'one') for (const extra of ['overlay = true, zz = 1', 'max_labels_count = 5', 'pyramiding = 2', 'calc_on_every_history_tick = true', 'shorttitle = "a", color = 1', 'timeframes = "D"']) write(`declared-${kind}-${extra.replace(/\W+/g, '_')}`, `//@version=6\n${kind}("t", ${extra})\nplot(close)\n`)
    }
  },
  methods(write) {
    const ON = {float: ['v = close', 'v'], int: ['v = 1', 'v'], bool: ['v = close > open', 'v'], string: ['v = "a"', 'v'], color: ['v = color.red', 'v'], object: ['v = T.new(1)', 'v'], array: ['v = array.from(1.0, 2.0)', 'v'], ints: ['v = array.from(1, 2)', 'v'], objects: ['v = array.from(T.new(1))', 'v'], matrix: ['v = matrix.new<float>(2, 2, 1)', 'v'], map: ['v = map.new<string, float>()', 'v'], line: ['v = line.new(0, 1, 2, 3)', 'v'], label: ['v = label.new(0, 1, "a")', 'v'], box: ['v = box.new(0, 1, 2, 0)', 'v'], table: ['v = table.new(position.top_right, 1, 1)', 'v'], point: ['v = chart.point.now(close)', 'v'], na: ['v = na', 'v'], unknown: ['g(x) => x\nv = g(close)', 'v'],
      close: ['', 'close'], sum: ['', '(close + 1)'], number: ['', '(5)'], text: ['', '"abc"'], call: ['g() => close', 'g()'], made: ['', 'T.new(1)'], field: ['w = T.new(1)', 'w.v'], element: ['w = array.from(1.0)', 'w.get(0)'], first: ['w = array.from(T.new(1))', 'w.first()'], history: ['v = close', 'v[1]'], tostring: ['', 'str.tostring(close)'], ta: ['ta = close', 'ta'], linenamed: ['line = line.new(0, 1, 2, 3)', 'line']}
    const NAMES = {own: 'own()', ownfloat: 'ownfloat()', owntyped: 'ownobject()', size: 'size()', get: 'get(0)', push: 'push(1)', sum: 'sum()', copy: 'copy()', get_x1: 'get_x1()', set_text: 'set_text("b")', put: 'put("a", 1)', rows: 'rows()', nothing: 'nothing()', delete: 'delete()', cell: 'cell(0, 0, "a")', contains: 'contains("a")', abs: 'abs()', tostring: 'tostring()'}
    const own = 'type T\n    float v\nmethod own(x) => 1\nmethod ownfloat(float x) => x * 2\nmethod ownobject(T x) => x.v'
    for (const [o, [before, on]] of Object.entries(ON)) for (const [n, call] of Object.entries(NAMES)) {
      write(`${o}-${n}`, script(`${own}\n${before}\n${on}.${call}\nplot(close)`))
      write(`${o}-${n}-function`, script(`${own}\nz() =>\n${before ? indent(before) + '\n' : ''}    ${on}.${call}\n    1\nplot(z())`.replace(/^z\(\) =>\n    g\((.*)$/m, 'g($1').replace(/^( {4})g\(/m, 'g(')))
    }
    // The library's methods, by the type of a value.
    for (const [o, [before, on]] of Object.entries(ON)) if (!/^g|\ng/.test(before)) write(`${o}-library`, text(`type T\n    float v\n${before}\nplot(${on}.m())\nplot(a.m(${on}))`, {'U/Lib/1': lib('export method m(float x) => x * 2')}))
  },
  constants(write) {
    const WHAT = {number: '5', half: '2.5', negative: '-5', true: 'true', text: '"a"', hex: '#ff0000', red: 'color.red', pi: 'math.pi', e: 'math.e', long: 'strategy.long', equity: 'strategy.percent_of_equity', top: 'position.top_right', style: 'label.style_label_up', dashed: 'line.style_dashed', monday: 'dayofweek.monday', enum: 'E.a', na: 'na', grouped: '(5)', sum: '(1 + 2)', mintick: 'syminfo.mintick', period: 'timeframe.period', first: 'barstate.isfirst', ascending: 'order.ascending', regular: 'session.regular', twd: 'currency.TWD', user: 'k', function: 'f()', tr: 'ta.tr', display: 'display.all', freq: 'alert.freq_all'}
    const WHERE = {declared: x => `v = ${x}\nplot(close)`, plotted: x => `plot(${x})`, sum: x => `plot(${x} + 0)`, text: x => `log.info(str.tostring(${x}))`, function: x => `z() =>\n    w = ${x}\n    close\nplot(z())`, block: x => `if bar_index > 1\n    w = ${x}\nplot(close)`, argument: x => `plot(nz(${x}))`, last: x => `z() => ${x}\nw = z()\nplot(close)`}
    for (const [n, x] of Object.entries(WHAT)) for (const k of ['1', '0', 'i']) for (const [w, of] of Object.entries(WHERE)) write(`${n}-${k}-${w}`, script(`enum E\n    a\n    b\nconst int k = 3\nf() => close\ni = 1\n${of(`${x}[${k}]`)}`, [], n === 'long' || n === 'equity' ? 'strategy("t")' : undefined))
  },
  fields(write) {
    const types = 'type I\n    float x = 1\ntype T\n    float v\n    I i\n    string s = "a"\nenum E\n    a\n    b\nmk(x) => T.new(x, I.new(x))\nmethod grow(T t) => T.new(t.v + 1, t.i)'
    const OF = {variable: ['t = mk(close)', 't'], var: ['var t = mk(close)', 't'], typed: ['T t = T.new(close, I.new(2))', 't'], new: ['', 'T.new(close, I.new(2))'], call: ['', 'mk(close)'], method: ['t = mk(close)', 't.grow()'], element: ['arr = array.from(mk(close))', 'arr.get(0)'], past: ['t = mk(close)', '(t[1])'], copy: ['t = mk(close)', 't.copy()'], point: ['t = chart.point.now(close)', 't'], pointnew: ['', 'chart.point.now(close)'], enum: ['', 'E'], line: ['t = line.new(0, 1, 2, 3)', 't'], float: ['t = close', 't']}
    const READ = {field: x => `${x}.v`, nested: x => `${x}.i.x`, past: x => `${x}.v[1]`, nestedpast: x => `${x}.i.x[1]`, grouped: x => `(${x}.v)[1]`, unknown: x => `${x}.zz`, nestedunknown: x => `${x}.i.zz`, price: x => `${x}.price`, pricepast: x => `${x}.price[1]`, member: x => `${x}.a`, memberunknown: x => `${x}.c`, texts: x => `str.length(${x}.s)`, textpast: x => `str.length(${x}.s[1])`, computed: x => `${x}.v[bar_index % 2]`}
    const WHERE = {plotted: x => `plot(${x})`, declared: x => `w = ${x}\nplot(close)`, function: (x, before) => `z() =>\n${before ? indent(before) + '\n' : ''}    ${x}\nplot(z())`, block: x => `if bar_index > 1\n    w = ${x}\n    log.info("a")\nplot(close)`, sum: x => `plot(nz(${x}) + 1)`}
    for (const [o, [before, of]] of Object.entries(OF)) for (const [r, read] of Object.entries(READ)) for (const [w, where] of Object.entries(WHERE)) write(`${o}-${r}-${w}`, script(`${types}\n${w === 'function' ? '' : before}\n${where(read(of), before)}`))
  },
  shadows(write) {
    const NAMES = ['close', 'volume', 'time', 'bar_index', 'hl2', 'dayofweek', 'year', 'hour', 'timenow', 'time_close', 'last_bar_index', 'ask']
    const DECLARED = {plain: n => `${n} = 5`, typed: n => `float ${n} = 5`, var: n => `var ${n} = 5`, tuple: n => `[${n}, o] = f()`, of: n => `${n} = ${n} + 1`}
    const PLACES = {global: d => d, block: (d, n) => `if bar_index > 1\n${indent(d)}\n    log.info(str.tostring(${n}))`, function: (d, n) => `z() =>\n${indent(d)}\n    ${n} * 2\nplot(z())`, value: (d, n) => `w = if bar_index > 1\n${indent(d)}\n    ${n} + 1\nelse\n    0\nplot(w)`, arm: (d, n) => `w = switch bar_index % 2\n    0 =>\n${indent(d, 2)}\n        ${n} + 1\n    => 7\nplot(w)`, loop: (d, n) => `s = 0.0\nfor i = 0 to 1\n${indent(d)}\n    s += ${n}\nplot(s)`}
    const READS = {none: ['', ''], before: [n => `plot(${n})`, ''], behind: ['', n => `plot(${n})`], both: [n => `plot(${n})`, n => `plot(${n})`], function: [n => `g() => ${n}`, () => 'plot(g())'], past: ['', n => `plot(nz(${n}[1]))`]}
    const f = 'f() => [open, high]'
    for (const n of NAMES) for (const [d, declare] of Object.entries(DECLARED)) for (const [p, place] of Object.entries(PLACES)) for (const [r, [before, behind]] of Object.entries(READS)) {
      if (NAMES.indexOf(n) > 3 && (d === 'tuple' || d === 'var' || r === 'function')) continue
      write(`${n}-${d}-${p}-${r}`, script(`${f}\n${before ? before(n) : ''}\n${place(declare(n), n)}\n${behind ? behind(n) : ''}`))
    }
    // Counters, elements, parameters, libraries, functions of the same name.
    for (const n of NAMES) {
      const all = {counter: `s = 0\nfor ${n} = 0 to 3\n    s += ${n}\nplot(s)\nplot(${n})`, element: `s = 0\nfor ${n} in array.from(1, 2)\n    s += ${n}\nplot(s)\nplot(${n})`, pair: `s = 0\nfor [i, ${n}] in array.from(1, 2)\n    s += ${n} * i\nplot(s)\nplot(${n})`, parameter: `z(float ${n}) => ${n} * 2\nplot(z(open))\nplot(${n})`, parameterinner: `z(float ${n}) =>\n    x = ${n}[1]\n    ${n} + nz(x)\nplot(z(open))\nplot(${n})`, default: `z(float x = ${n}) => x * 2\nplot(z())\n${n} = 3\nplot(${n})`,
        assigned: `z() =>\n    ${n} = 1.0\n    ${n} += 2\n    ${n} := ${n} * 2\n    ${n} + nz(${n}[1])\nplot(z())\nplot(${n})`, nested: `z() =>\n    ${n} = 1.0\n    if open > 0\n        ${n} := 5\n        w = ${n} + 1\n        ${n} := w\n    ${n}\nplot(z())\nplot(${n})`, field: `type T\n    float ${n}\nt = T.new(2)\nplot(t.${n})\nplot(${n})`, named: `z(${n} = 3) => ${n}\nplot(z(${n} = 4))\nplot(${n})`, called: `z() =>\n    ${n} = 2\n    ${n}\nplot(z())\nplot(na(time("D")) ? 0 : year(time))`, request: `z() =>\n    ${n} = open * 2\n    ${n} + ta.sma(${n}, 2)\nplot(request.security(syminfo.tickerid, "W", z()))\nplot(request.security(syminfo.tickerid, "W", ${n}))`}
      for (const [k, body] of Object.entries(all)) write(`${n}-${k}`, script(body))
      write(`${n}-library`, text(`plot(a.own(open))\nplot(a.built())\nplot(${n})`, {'U/Lib/1': lib(`export own(float x) =>\n    ${n} = x * 2\n    ${n} + 1\nexport built() => ${n}`)}))
      write(`${n}-library-global`, text(`${n} = 5.0\nplot(a.built())\nplot(${n})`, {'U/Lib/1': lib(`export built() => ${n}`)}))
      write(`${n}-library-own`, text(`plot(a.own(open))\nplot(open)`, {'U/Lib/1': lib(`export own(float x) =>\n    ${n} = x * 2\n    ${n} + 1`)}))
    }
  },
  getters(write) {
    const WHAT = {tr: 'ta.tr', obv: 'ta.obv', vwap: 'ta.vwap', nvi: 'ta.nvi', equity: 'strategy.equity', size: 'strategy.position_size', open: 'strategy.opentrades', closed: 'strategy.closedtrades', capital: 'strategy.initial_capital', average: 'strategy.position_avg_price', long: 'strategy.long', pi: 'math.pi', red: 'color.red', mintick: 'syminfo.mintick', last: 'barstate.islast', close: 'close', now: 'time_close'}
    const HOW = {line: x => `f() => ${x}`, block: x => `f() =>\n    ${x}`, variable: x => `f() =>\n    x = ${x}\n    x`, branch: x => `f() =>\n    if close > open\n        ${x}\n    else\n        ${x}`, alone: x => `f() =>\n    if close > open\n        ${x}`, switch: x => `f() =>\n    switch\n        close > open => ${x}\n        => ${x}`, loop: x => `f() =>\n    for i = 0 to 1\n        ${x}`, ternary: x => `f() => close > open ? ${x} : ${x}`, method: x => `method f(int k) => ${x}`, through: x => `g() => ${x}\nf() => g()`, grouped: x => `f() => (${x})`, statement: x => `f() =>\n    q = close\n    ${x}`}
    const USED = {plain: (f, n) => n === 'red' ? `plot(close, color = ${f})` : n === 'last' ? `plot(${f} ? 1 : 0)` : n === 'long' ? `if bar_index == 2\n    strategy.entry("B", ${f})\nplot(strategy.position_size)` : `plot(${f})`, declared: (f, n) => n === 'red' ? `v = ${f}\nplot(close, color = v)` : n === 'last' ? `v = ${f}\nplot(v ? 1 : 0)` : n === 'long' ? `v = ${f}\nif bar_index == 2\n    strategy.entry("B", v)\nplot(strategy.position_size)` : `v = ${f}\nplot(v)\nplot(nz(v[1]))`, sum: (f, n) => ['red', 'last', 'long'].includes(n) ? null : `plot(${f} + 1)`, argument: (f, n) => ['red', 'last', 'long'].includes(n) ? null : `plot(ta.sma(${f}, 2))`, asked: (f, n) => /^(?:equity|size|open|closed|capital|average|long)$/.test(n) ? null : n === 'red' ? null : `plot(request.security(syminfo.tickerid, "W", ${n === 'last' ? `${f} ? 1 : 0` : f}))`, twice: (f, n) => ['red', 'last', 'long'].includes(n) ? null : `plot(${f})\nif bar_index % 2 == 0\n    log.info(str.tostring(${f}))`}
    for (const [n, x] of Object.entries(WHAT)) for (const [h, how] of Object.entries(HOW)) for (const [u, used] of Object.entries(USED)) {
      // JavaScript gives `ta.*` the object, no number (DESIGN.md §4.17).
      if (u === 'argument' && (n === 'open' || n === 'closed')) continue
      const body = used(h === 'method' ? 'one.f()' : 'f()', n)
      if (body) write(`${n}-${h}-${u}`, script(`${how(x)}\none = 1\nif bar_index == 1\n    strategy.entry("L", strategy.long)\nif bar_index == 6\n    strategy.close("L")\n${body}`, [], 'strategy("t")'))
    }
    for (const [n, x] of Object.entries(WHAT)) for (const h of ['line', 'block', 'branch']) write(`${n}-${h}-library`, text(`plot(${n === 'last' ? 'a.f() ? 1 : 0' : n === 'red' ? 'color.r(a.f())' : n === 'long' ? 'close' : 'a.f()'})\nif bar_index == 1\n    strategy.entry("L", ${n === 'long' ? 'a.f()' : 'strategy.long'})`, {'U/Lib/1': lib('export ' + HOW[h](x))}, undefined, 'strategy("t")'))
  },
  unnamed(write) {
    const types = 'type I\n    float x = 1\ntype T\n    float v\n    I i\n    string s = "a"\n    bool b = false\nmk(x) => T.new(x, I.new(x * 2), str.tostring(x), x > open)\nmethod grow(T t) => T.new(t.v + 1, t.i)\narr = array.from(mk(close))\nmp = map.new<string, T>()\nmp.put("a", mk(high))\nt0 = mk(low)'
    const WHAT = {new: 'T.new(close).v', function: 'mk(close).v', nested: 'mk(close).i.x', newnested: 'T.new(close, I.new(open)).i.x', element: 'arr.get(0).v', first: 'arr.first().i.x', mapped: 'mp.get("a").v', method: 't0.grow().v', chain: 't0.grow().grow().v', copy: 't0.copy().v', now: 'chart.point.now(close).price', index: 'chart.point.new(time, bar_index, low).index', time: 'chart.point.from_time(time[1], low).time', text: 'str.length(mk(close).s', bool: 'mk(close).b', namespaced: 'array.get(arr, 0).v'}
    const read = (n, x, k) => n === 'text' ? `${x}[${k}])` : n === 'bool' ? `(${x}[${k}] ? 1 : 0)` : `${x}[${k}]`
    const WHERE = {plotted: x => `plot(${x})`, declared: x => `v = ${x}\nplot(v)`, var: x => `var v = ${x}\nplot(v)`, sum: x => `plot(${x} + 1)`, argument: x => `plot(nz(${x}, 5))`, average: x => `plot(ta.sma(${x}, 2))`, ternary: x => `plot(close > open ? ${x} : 1)`, function: x => `f() => ${x}\nplot(f())`, functionblock: x => `f() =>\n    w = ${x}\n    w * 2\nplot(f())`, functionlast: x => `f() =>\n    q = 1\n    ${x}\nplot(f())`, branch: x => `f() =>\n    if close > open\n        ${x}\n    else\n        ${x}\nplot(f())`, block: x => `s = 0.0\nif bar_index % 2 == 0\n    s := ${x}\nplot(s)`, loop: x => `s = 0.0\nfor i = 1 to 2\n    s += nz(${x})\nplot(s)`, while: x => `s = 0.0\nk = 0\nwhile k < 2\n    k += 1\n    s += nz(${x})\nplot(s)`, tuple: x => `f() => [${x}, 1]\n[p, q] = f()\nplot(p)`, asked: x => `plot(request.security(syminfo.tickerid, "W", ${x}))`, assigned: x => `v = 0.0\nv := ${x}\nplot(v)`, field: x => `z = T.new(${x})\nplot(z.v)`, past: x => `plot((${x})[1])`, condition: x => `if ${x} > 0\n    log.info("a")\nplot(close)`, text: x => `log.info(str.tostring(${x}))`, new: x => `f() => T.new(${x})\nplot(f().v)`}
    for (const [n, x] of Object.entries(WHAT)) for (const k of ['1', '0', '2', 'bar_index % 3']) for (const [w, where] of Object.entries(WHERE)) if (k !== '2' || w === 'plotted' || w === 'asked') write(`${n}-${k.replace(/\W+/g, '')}-${w}`, script(`${types}\n${where(read(n, x, k))}`))
  },
  past(write) {
    // The history of what is no variable: a `?:`, a history, a call, na.
    const types = 'type I\n    float x = 1\ntype T\n    float v\n    I i\nmk(x) =>\n    var c = 0\n    c += 1\n    T.new(x + c, I.new(x * 2 + c))\ntwo(x) => x * 2\nv0 = close * 2\nvar float k0 = 0\nk0 += 1\nb0 = close > open'
    const WHAT = {ternary: '(close > open ? close : open)', values: '(b0 ? v0 : k0)', numbers: '(b0 ? 1 : 2)', withna: '(b0 ? close : na)', calls: '(b0 ? ta.sma(close, 2) : two(open))', nested: '(b0 ? close : open > 50 ? high : low)', sums: '(b0 ? close + 1 : open * 2)', pasts: '(b0 ? close[1] : v0[1])', history: '(close[1])', ofvariable: '(v0[1])', ofvar: '(k0[1])', ofpast: '((close + 1)[1])', na: 'na', index: '(b0 ? bar_index : 0)', time: '(b0 ? time : 0)', compared: '(b0 ? close > high[1] : open > 50)', logical: '(b0 and close > 50)', not: '(not b0)', compare: '(close > open)', field: '(mk(close).v)', twofields: '(mk(close).i.x)'}
    const flag = n => ['compared', 'logical', 'not', 'compare'].includes(n)
    const WHERE = {plotted: x => `plot(${x})`, declared: x => `v = ${x}\nplot(v)`, var: x => `var v = ${x}\nplot(v)`, sum: x => `plot(${x} + 1)`, argument: x => `plot(nz(${x}, 5))`, average: x => `plot(ta.sma(${x}, 2))`, own: x => `plot(two(${x}))`, ternary: x => `plot(close > open ? ${x} : 1)`, function: x => `f() => ${x}\nplot(f())`, functionblock: x => `f() =>\n    w = ${x}\n    w * 2\nplot(f())`, parameter: x => `f(close) => ${x}\nplot(f(high))`, branch: x => `f() =>\n    if close > open\n        ${x}\n    else\n        ${x}\nplot(f())`, block: x => `s = 0.0\nif bar_index % 2 == 0\n    s := ${x}\nplot(s)`, loop: x => `s = 0.0\nfor i = 1 to 2\n    s += nz(${x})\nplot(s)`, header: x => `s = 0\nfor i = 0 to int(math.min(nz(${x}), 3))\n    s += 1\nplot(s)`, headerplain: x => `s = 0\nfor i = 0 to ${x} > 50 ? 2 : 1\n    s += 1\nplot(s)`, while: x => `s = 0\nwhile s < 3 and ${x} > 50\n    s += 1\nplot(s)`, tuple: x => `f() => [${x}, 1]\n[p, q] = f()\nplot(p)`, asked: x => `plot(request.security(syminfo.tickerid, "W", ${x}))`, assigned: x => `v = 0.0\nv := ${x}\nplot(v)`, condition: x => `if ${x} > 0\n    log.info("a")\nplot(close)`, text: x => `log.info(str.tostring(${x}))`, switch: x => `v = switch\n    ${x} > 50 => ${x}\n    => 1\nplot(v)`}
    for (const [n, x] of Object.entries(WHAT)) for (const k of ['1', '0', '3', 'bar_index % 3']) for (const [w, where] of Object.entries(WHERE)) if (k !== '3' || w === 'plotted' || w === 'asked') write(`${n}-${k.replace(/\W+/g, '')}-${w}`, script(`${types}\n${where(flag(n) ? `(${x}[${k}] ? 60 : 40)` : `${x}[${k}]`)}`))
    // The same twice, or not in the past at all, as an argument.
    // `f().a.b`, whose call JavaScript makes again for every field (DESIGN.md §4.17), only
    // of what does nothing twice.
    const FIELDS = {element: 'arr.get(0).i.x', method: 'mk(close).go().i.x', one: 'mk(close).v', deep: 'W.new(arr.first()).t.i.x'}
    for (const [n, x] of Object.entries(FIELDS)) for (const [w, where] of Object.entries(WHERE)) write(`field-${n}-${w}`, script(`${types}\ntype W\n    T t\nwrap(x) => W.new(mk(x))\nmethod go(T t) => T.new(t.v, t.i)\nvar arr = array.new<T>()\narr.push(mk(close))\narr.push(mk(open))\n${where(x)}`))
  },
  defaults(write) {
    const DEFAULTS = {close: ['float', 'close'], negative: ['float', '-close'], index: ['int', 'bar_index'], time: ['int', 'time'], now: ['int', 'time_close'], pi: ['float', 'math.pi'], tr: ['float', 'ta.tr'], volume: ['float', 'volume'], mintick: ['float', 'syminfo.mintick'], ticker: ['string', 'syminfo.ticker'], position: ['string', 'position.top_right'], style: ['string', 'line.style_dashed'], monday: ['int', 'dayofweek.monday'], red: ['color', 'color.red'], hex: ['color', '#ff000080'], last: ['bool', 'barstate.islast'], daily: ['bool', 'timeframe.isdaily'], enum: ['E', 'E.b'], na: ['float', 'na'], list: ['array<float>', 'na'], number: ['float', '5'], plus: ['float', '+close'], asint: ['int', 'close'], untyped: ['', 'close'], untypedpi: ['', 'math.pi'], month: ['int', 'month'], hl2: ['float', 'hl2'], script: ['float', 'mine'], added: ['float', 'close + 1'], call: ['float', 'nz(close)'], past: ['float', 'close[1]'], ternary: ['float', 'true ? 1 : 2'], not: ['bool', 'not true']}
    const show = (ty, x) => ({string: `str.length(${x})`, color: `color.r(${x})`, bool: `(${x} ? 1 : 0)`, E: `(${x} == E.b ? 1 : 0)`, 'array<float>': `(na(${x}) ? 1 : 0)`})[ty] ?? x
    const MADE = {direct: 'plot(R(T.new().d))', variable: 't = T.new()\nplot(R(t.d))', var: 'var t = T.new()\nplot(R(t.d))', function: 'f() => T.new()\nplot(R(f().d))', inside: 'f() =>\n    t = T.new()\n    R(t.d)\nplot(f())', given: 't = T.new(o = 2)\nplot(R(t.d) + t.o)', second: 't = T.new(na, 3)\nplot(t.o)', block: 's = 0.0\nif bar_index % 2 == 0\n    s := R(T.new().d)\nplot(s)', array: 'arr = array.new<T>()\narr.push(T.new())\nplot(R(arr.get(0).d))', past: 't = T.new()\nplot(nz(R((t[1]).d)))', asked: 'plot(request.security(syminfo.tickerid, "W", R(T.new().d)))', object: 't = request.security(syminfo.tickerid, "W", T.new())\nplot(na(t) ? 0 : R(t.d))', parameter: 'f(float close) => T.new()\nplot(R(f(open).d))', loop: 's = 0.0\nfor i = 0 to 1\n    s += R(T.new().d)\nplot(s)', nested: 'type W\n    T t\nw = W.new(T.new())\nplot(R(w.t.d))'}
    for (const [n, [ty, value]] of Object.entries(DEFAULTS)) for (const [m, made] of Object.entries(MADE)) write(`${n}-${m}`, script(`enum E\n    a\n    b\nmine = 3\ntype T\n    ${ty && ty + ' '}d = ${value}\n    float o = 1\n${made.replace(/R\((\w+(?:\.\w+\(\w*\))?(?:\.\w+)*|\w+\([^()]*\)\.\w+|\w+\.get\(0\)\.\w+|\(t\[1\]\)\.\w+)\)/g, (_, x) => show(ty, x))}`))
    for (const [n, [ty, value]] of Object.entries(DEFAULTS)) if (!['script', 'added', 'call', 'past', 'ternary', 'enum'].includes(n)) write(`${n}-library`, text(`t = a.T.new()\nplot(${show(ty, 't.d')})\nplot(${show(ty, 'a.mk().d')})`, {'U/Lib/1': lib(`export type T\n    ${ty && ty + ' '}d = ${value}\nexport mk() => T.new()`)}))
  },
  loops(write) {
    const overloads = 'method m(int x) => x * 2\nmethod m(float x) => x * 3.0\nmethod m(string x) => str.length(x) * 5\nmethod m(bool x) => x ? 7 : 11\nmethod m(array<float> x) => x.sum() * 13\nmethod m(T x) => x.v * 17\nmethod m(line x) => x.get_x1() + 19\nf(int x) => x * 2\nf(float x) => x * 3.0\nf(string x) => str.length(x) * 5\nf(array<float> x) => x.sum()\nf(T x) => x.v'
    const OVER = {ints: 'array.from(1, 2)', floats: 'array.from(1.5, 2.5)', texts: 'array.from("a", "bc")', bools: 'array.from(true, false)', objects: 'array.from(T.new(1), T.new(2))', lines: 'array.from(line.new(0, 1, 2, 3))', newfloat: 'array.new<float>(2, 1)', newfloatold: 'array.new_float(2, 1)', newobject: 'array.new<T>(1, T.new(3))', matrix: 'matrix.new<float>(2, 2, 1.5)', map: 'mp', mapints: 'mi', mapobjects: 'mo', variable: 'arr', typed: 'ta1', function: 'g()', split: 'str.split("a,bc", ",")', sliced: 'arr.slice(0, 1)', copied: 'arr.copy()'}
    const before = `type T\n    float v\n${overloads}\ng() => array.from(1.0, 2.0)\narr = array.from(1, 2)\narray<float> ta1 = array.from(1, 2)\nmp = map.new<string, float>()\nmp.put("a", 1.5)\nmi = map.new<int, string>()\nmi.put(3, "xyz")\nmo = map.new<string, T>()\nmo.put("k", T.new(2))\ns = 0.0`
    const LOOPS = {one: (c, m) => `for x in ${c}\n    s += ${m('x')}`, pair: (c, m) => `for [i, x] in ${c}\n    s += ${m('x')} + ${m('i')}`, function: (c, m) => `z() =>\n    q = 0.0\n    for [i, x] in ${c}\n        q += ${m('x')}\n    q\ns += z()`, value: (c, m) => `w = for x in ${c}\n    ${m('x')}\ns += w`, nested: (c, m) => `for x in ${c}\n    y = x\n    s += ${m('y')}`}
    for (const [o, over] of Object.entries(OVER)) for (const [l, loop] of Object.entries(LOOPS)) for (const [c, call] of Object.entries({method: x => `${x}.m()`, function: x => `f(${x})`})) write(`${o}-${l}-${c}`, script(`${before}\n${loop(over, call)}\nplot(s)`))
  },
  enums(write) {
    const E = 'enum E\n    a = "Alpha"\n    b\n    c = "x y"'
    const USES = {map: 'm = map.new<E, float>()\nm.put(E.a, close)\nm.put(bar_index % 2 == 0 ? E.b : E.c, open)\nplot(m.size())\nplot(m.contains(E.b) ? m.get(E.b) : -1)', varmap: 'var m = map.new<E, float>()\nm.put(close > open ? E.a : E.b, close)\nplot(m.size())\nplot(nz(m.get(E.a)))', loop: 'm = map.new<E, float>()\nm.put(E.a, close)\nm.put(E.b, open)\nfor [k, v] in m\n    log.info(str.tostring(k) + "=" + str.tostring(v))\n    if k == E.a\n        log.info("first")\nplot(m.size())', keys: 'm = map.new<E, float>()\nm.put(E.a, close)\nfor k in m.keys()\n    log.info(str.tostring(k))\nplot(m.keys().size())', value: 'm = map.new<string, E>()\nm.put("k", E.b)\nplot(m.get("k") == E.b ? 1 : 0)', array: 'q = array.new<E>()\nq.push(E.a)\nq.push(E.c)\nplot(q.size())\nplot(q.get(0) == E.a ? 1 : 0)\nplot(q.indexof(E.c))\nplot(q.includes(E.b) ? 1 : 0)', from: 'q = array.from(E.a, E.b)\nplot(q.size())\nplot(q.get(1) == E.b ? 1 : 0)\nfor e in q\n    log.info(str.tostring(e))', typed: 'map<E, float> m = map.new<E, float>()\nm.put(E.a, 1)\nplot(m.get(E.a))', field: 'type T\n    E e = E.b\n    map<E, int> m\nt = T.new(m = map.new<E, int>())\nt.m.put(t.e, bar_index)\nplot(t.m.get(E.b))', parameter: 'f(map<E, float> m, E e) => m.get(e)\nm = map.new<E, float>()\nm.put(E.a, close)\nplot(f(m, E.a))\nplot(nz(f(m, E.b), -1))', remove: 'm = map.new<E, float>()\nm.put(E.a, close)\nm.remove(E.a)\nplot(m.size())', input: 'e = input.enum(E.b)\nm = map.new<E, float>()\nm.put(e, close)\nplot(nz(m.get(E.b)))', missing: 'plot(E.z)', switch: 'e = bar_index % 2 == 0 ? E.a : E.b\nplot(switch e\n    E.a => 1\n    E.b => 2\n    => 3)'}
    for (const [n, body] of Object.entries(USES)) {
      write(n, script(`${E}\n${body.replace(/^plot\(switch e\n([\s\S]*)\)$/m, 'w = switch e\n$1\nplot(w)')}`))
      const linked = body.replace(/\bE\b/g, 'a.E').replace(/^plot\(switch e\n([\s\S]*)\)$/m, 'w = switch e\n$1\nplot(w)')
      write(`${n}-library`, text(linked, {'U/Lib/1': lib('export ' + E)}))
      write(`${n}-inside`, script(`${E}\nz() =>\n${indent(body.replace(/^type T\n(?: {4}.*\n)*/m, '').replace(/^f\(.*\n/m, '').replace(/^plot\((.*)\)$/gm, 'log.info(str.tostring($1))').replace(/^plot\(switch e\n([\s\S]*)\)$/m, 'w = switch e\n$1\nlog.info(str.tostring(w))'))}\n    1\n${/^type T/m.exec(body) ? 'type T\n    E e = E.b\n    map<E, int> m\n' : ''}${/^f\(.*/m.exec(body)?.[0] ?? ''}\nplot(z())`))
    }
  },
  blocks(write) {
    const T = 'type T\n    float v = 0\n', b = 'bar_index % 3'
    // The last line of a branch: `$` its number.
    const ENDS = {number: 'close + $', plain: '$ * 1.0', bool: 'close > open + $', text: 'str.tostring($)', shade: '$ > 1 ? color.red : color.blue', past: 'nz(close[1]) * $', own: 'q = close * $\nnz(q[1]) + q', counted: 'var n = 0\nn += $\nn', average: 'nz(ta.sma(close, 2)) + $', assigned: 'k := $\n', added: 'k += $\n', nested: 'if bar_index % 2 == 0\n    $ + 0.5\nelse\n    $ + 0.25', half: 'if bar_index % 2 == 0\n    $ + 0.5', inner: 'switch bar_index % 2\n    0 => $ + 0.5\n    => k := $', turns: 'for j = 0 to 2\n    j * $', left: 'for j = 0 to 3\n    if j == 2\n        break\n    j * $', rest: 'for j = 0 to 3\n    if j % 2 == 1\n        continue\n    j * $', open: 'for j = 0 to 2\n    if j < $\n        j + 0.5', called: 'two($)', none: 'float(na)'}
    const n = (e, i) => e.replaceAll('$', i).replace(/\n$/, '')
    const ONE = {bool: 'high < low', text: '"first"', string: '"first"', color: 'color.red', float: 'close'}
    const SHAPES = {
      if: e => `if ${b} == 0\n${indent(n(e, 1))}\nelse\n${indent(n(e, 2))}`, noelse: e => `if ${b} == 0\n${indent(n(e, 1))}`,
      elseif: e => `if ${b} == 0\n${indent(n(e, 1))}\nelse if ${b} == 1\n${indent(n(e, 2))}`, chain: e => `if ${b} == 0\n${indent(n(e, 1))}\nelse if ${b} == 1\n${indent(n(e, 2))}\nelse\n${indent(n(e, 3))}`,
      // The first branch is one expression, the ones behind it need not be.
      mixed: (e, type) => `if ${b} == 0\n    ${ONE[type]}\nelse if ${b} == 1\n${indent(n(e, 2))}`, mixedelse: (e, type) => `if ${b} == 0\n    ${ONE[type]}\nelse if ${b} == 1\n${indent(n(e, 2))}\nelse\n    ${ONE[type]}`,
      switch: e => `switch\n    ${b} == 0 =>\n${indent(indent(n(e, 1)))}\n    =>\n${indent(indent(n(e, 2)))}`, subject: e => `switch ${b}\n    0 =>\n${indent(indent(n(e, 1)))}\n    1 =>\n${indent(indent(n(e, 2)))}`,
      for: e => `for i = 1 to 2\n${indent(n(e, 1))}`, leave: e => `for i = 1 to 3\n    if i > ${b}\n        break\n${indent(n(e, 2))}`, skip: e => `for i = 1 to 3\n    if i % 2 == ${b}\n        continue\n${indent(n(e, 1))}`,
      while: e => `while k < 2\n    k += 1\n${indent(n(e, 1))}`, in: e => `for v in array.from(1, 2)\n${indent(n(e, 1))}`,
    }
    const show = {bool: 'x ? 1 : 0', text: 'str.length(x)', shade: 'x == color.red ? 1 : 0'}
    const TAKES = {
      let: (x, r) => `x = ${x}\nplot(${r})`, past: (x, r, t) => `x = ${x}\nplot(${r})\n${t === 'float' ? 'plot(x[1])' : `y = x[1]\nplot(${r.replace(/\bx\b/g, 'y')})`}`, var: (x, r) => `var x = ${x}\nplot(${r})`,
      set: (x, r, t, zero) => `${t} x = ${zero}\nx := ${x}\nplot(${r})`, add: (x, r, t) => t === 'float' ? `x = 1.0\nx += ${x}\nplot(x)` : undefined, field: (x, r, t) => t === 'float' ? `t = T.new(1)\nt.v := ${x}\nplot(t.v)` : undefined,
      block: (x, r, t, zero) => `${t} x = ${zero}\nif close > open\n    y = ${indent(x).trimStart()}\n    x := y\nplot(${r})`, inside: (x, r) => `f() =>\n    ${x.includes('k') ? 'k = 0\n    ' : ''}x = ${indent(x).trimStart()}\n    x\nx = f()\nplot(${r})`,
      last: (x, r) => `f() =>\n    ${x.includes('k') ? 'k = 0\n    ' : ''}${indent(x).trimStart()}\nx = f()\nplot(${r})`, unused: x => `x = ${x}\nplot(k)`, asked: (x, r) => `x = ${x}\ny = request.security(syminfo.tickerid, "W", x)\nplot(${r.replace(/\bx\b/g, 'y')})`,
    }
    const zeros = {float: '0', bool: 'false', string: '""', color: 'color.green'}
    for (const [e, end] of Object.entries(ENDS)) for (const [s, shape] of Object.entries(SHAPES)) for (const [w, take] of Object.entries(TAKES)) {
      const type = {bool: 'bool', text: 'string', shade: 'color'}[e] ?? 'float', body = take(shape(end, type), show[e] ?? 'x', type, zeros[type])
      if (body) write(`${e}-${s}-${w}`, script(`${T}two(x) => x * 2\nk = 0\n${body}`))
    }
    const PAIRS = {written: ['[close, 1]', '[open, 2]'], called: ['g()', 'g()'], mixed: ['[close, 1]', 'g()'], past: ['[close[1], 1]', '[nz(open[1]), 2]']}
    for (const [p, [x, y]] of Object.entries(PAIRS)) for (const [s, shape] of Object.entries({if: `if ${b} == 0\n    q = 1\n    ${x}\nelse\n    ${y}`, noelse: `if ${b} == 0\n    ${x}`, switch: `switch ${b}\n    0 => ${x}\n    1 => ${y}`, ternary: `${b} == 0 ? ${x} : ${y}`, for: `for i = 1 to 2\n    ${x}`, leave: `for i = 1 to 3\n    if i > ${b}\n        break\n    ${x}`, turns: `for i = 1 to 2\n    for j = 0 to 1\n        ${x}`, open: `for i = 0 to 2\n    if i < ${b}\n        ${x}`, both: `for i = 0 to 2\n    if i < ${b}\n        ${x}\n    else\n        ${y}`})) {
      write(`pair-${p}-${s}-main`, script(`g() => [high, 3]\n[u, w] = ${shape}\nplot(u)\nplot(w)`))
      write(`pair-${p}-${s}-last`, script(`g() => [high, 3]\nf() =>\n    ${indent(shape).trimStart()}\n[u, w] = f()\nplot(u)\nplot(w)`))
    }
  },
  firsts(write) {
    const D = 'type T\n    float v = 0\n    label l = na\n    array<float> a\nvar xs = array.new<float>()\npush(float v) =>\n    xs.push(v)\n    xs.size()\ncount(x) =>\n    var n = 0\n    n += 1\n    n + x\nmk(y) => label.new(bar_index, y, "m")\n'
    const FIRST = {push: ['push(close)', 'plot(x)'], count: ['count(1)', 'plot(x)'], drawn: ['mk(high)', 'plot(x.get_y())'], label: ['label.new(bar_index, high, "x")', 'plot(x.get_y())'], unread: ['label.new(bar_index, high, "x")', ''], history: ['close[1]', 'plot(x)'], average: ['ta.sma(close, 2)', 'plot(x)'], read: ['array.get(array.from(close, open), 1)', 'plot(x)'], held: ['array.from(mk(high), mk(low))', 'plot(x.size())\nplot(x.get(1).get_y())'], object: ['T.new(close, mk(high), array.new<float>(2, 1))', 'x.v += 1\nplot(x.v)\nplot(x.a.size())\nplot(x.l.get_y())'], asked: ['request.security(syminfo.tickerid, "W", close)', 'plot(x)'], line: ['line.new(bar_index, low, bar_index + 1, high)', 'x.set_y1(close)\nplot(x.get_y1())'], sum: ['push(close) + count(2)', 'plot(x)'], text: ['str.tostring(push(open))', 'plot(str.length(x))'],
      // Which turns run, and on which bar the value is taken.
      turns: ['for i = 0 to 2\n    push(i)', 'plot(x)'], nested: ['for i = 0 to 2\n    for j = 5 to 7\n        push(1)\n        i * 10 + j', 'plot(x)'], late: ['for i = 0 to 2\n    if bar_index < 3\n        break\n    push(i) + i', 'plot(x)'], passed: ['for i = 0 to 4\n    push(i)\n    if i < 2\n        continue\n    i', 'plot(x)'], open: ['for i = 0 to 2\n    push(i)\n    if i > 0\n        i', 'plot(na(x) ? -1 : x)'],
      if: ['if bar_index > 2\n    push(close)', 'plot(na(x) ? -1 : x)'], elseif: ['if bar_index > 4\n    push(1)\nelse if bar_index > 2\n    push(2)', 'plot(na(x) ? -1 : x)'], inif: ['if bar_index > 1\n    if bar_index > 3\n        push(close)', 'plot(na(x) ? -1 : x)'], else: ['if bar_index > 2\n    push(close)\nelse\n    -5', 'plot(x)'], branch: ['if close > 0\n    for j = 5 to 7\n        push(1)\n        j\nelse\n    0', 'plot(x)'], switch: ['switch\n    bar_index > 2 => push(close)', 'plot(na(x) ? -1 : x)'], arm: ['switch bar_index % 2\n    0 =>\n        for j = 5 to 7\n            push(1)\n            j\n    => 1', 'plot(x)'], bool: ['if bar_index > 2\n    push(close) > 1', 'plot(x ? 1 : 0)']}
    const WHERE = {main: (x, r) => `var x = ${x}\n${r}`, varip: (x, r) => `varip x = ${x}\n${r}`, block: (x, r) => `if bar_index > 1\n    var x = ${x}\n${indent(r.replace(/^plot\((.*)\)$/gm, 'log.info(str.tostring($1))') || 'log.info("-")')}`, turns: (x, r) => `for i = 0 to 1\n    var x = ${x}\n${indent(r.replace(/^plot\((.*)\)$/gm, 'log.info(str.tostring($1))') || 'log.info("-")')}`, inside: (x, r) => `z(p) =>\n    var x = ${x}\n${indent(r.replace(/^plot\((.*)\)$/gm, 'log.info(str.tostring($1))') || 'log.info("-")')}\n    p\nplot(z(1) + z(2))`, declared: (x, r) => `y = 1\nvar x = ${x}\n${r}\nplot(y)`}
    for (const [f, [x, r]] of Object.entries(FIRST)) for (const [w, at] of Object.entries(WHERE)) write(`${f}-${w}`, script(`${D}${at(/^(for|if|switch)/.test(x) && !/main|varip|declared/.test(w) ? x.replace(/\n/g, '\n    ') : x, r)}\nplot(xs.size())\nplot(label.all.size() + line.all.size())`))
  },
  ends(write) {
    const D = 'type T\n    float v = 0\ntwo(x) => x * 2\ncount(x) =>\n    var n = 0\n    n += 1\n    n + x\nmethod at(array<float> a, int i) => a.get(i)\nxs = array.from(1.0, 2.0, 3.0, 4.0, 5.0)\no = T.new(close)\n'
    const PARTS = {own: 'x[1]', chart: 'close[1]', index: 'bar_index[1]', na: 'nz(x[1])', max: 'math.max(x[1], 0)', called: 'two(x[1])', element: 'xs.get(math.round(nz(x[1])) % 5)', function: 'array.get(xs, i[1] % 5)', method: 'xs.at(nz(i[1]) % 5)', change: 'ta.change(x)', average: 'ta.sma(x, 2)', weighted: 'ta.wma(x, 2)', of: 'ta.sma(x[1], 2)', less: 'x - x[1]', sum: '(x + 1)[1]', either: '(c ? x[1] : x)', field: 'T.new(x[1]).v', object: 'p.v', before: '(p[1]).v', counted: 'count(x)', plain: 'x * 2'}
    const ENDS = {alone: e => e, added: e => `x + ${e}`, times: e => `${e} * 2`, minus: e => `-(${e})`, both: e => `${e} + ${e}`, then: e => `c ? ${e} : 0`, else: e => `c ? x : ${e}`, within: e => `1 + (c ? ${e} : 0)`, deep: e => `x > 0 ? (c ? ${e} : 1) : 2`, chosen: e => `${e} > x ? 1 : 0`, nz: e => `nz(${e}, 5)`, given: e => `math.max(${e}, x)`, lazy: e => `math.max(c ? ${e} : 0, x)`, user: e => `two(${e})`, and: e => `c and ${e} > x`, or: e => `c or ${e} > x`, not: e => `not (${e} > x)`, compared: e => `${e} > x`, tuple: e => `[${e}, x]`, lazytuple: e => `[c ? ${e} : 0, x]`, made: e => `T.new(${e}).v`, text: e => `str.length(str.tostring(${e}))`, array: e => `array.from(${e}, x).get(0)`, block: e => `if c\n        ${e}\n    else\n        x`, sum: e => `if c\n        x + ${e}\n    else\n        x`, arm: e => `switch\n        c => ${e}\n        => x`}
    const flags = ['and', 'or', 'not', 'compared']
    for (const [p, part] of Object.entries(PARTS)) for (const [e, end] of Object.entries(ENDS)) {
      const show = flags.includes(e) ? 'plot(f(close, bar_index, k, o) ? 1 : 0)' : /tuple/.test(e) ? '[u, v] = f(close, bar_index, k, o)\nplot(u)\nplot(v)' : 'plot(f(close, bar_index, k, o))'
      write(`${p}-${e}`, script(`${D}k = bar_index % 2 == 0\nf(x, i, c, p) =>\n    ${end(part)}\n${show}`))
    }
  },
  overlaps(write) {
    const HELD = {
      floats: {type: 'array<float>', made: 'array.from(open, close, high)', calls: {get: 'get(1)', last: 'last()', size: 'size()', push: 'push(low)', indexof: 'indexof(close)', set: 'set(0, low)'}, show: 'x.size() + x.get(0)'},
      texts: {type: 'array<string>', made: 'array.from("a", "bc")', calls: {get: 'get(1)', last: 'last()', push: 'push("def")', includes: 'includes("bc")'}, show: 'x.size() + str.length(x.last())'},
      objects: {type: 'array<R>', made: 'array.from(R.new(open), R.new(close))', calls: {get: 'get(1)', last: 'last()', push: 'push(R.new(low))'}, show: 'x.size() + x.last().v'},
      boxes: {type: 'array<box>', made: 'array.from(box.new(1, high, 2, low))', calls: {last: 'last()', push: 'push(box.new(2, close, 3, low))', size: 'size()'}, show: 'x.size() + x.last().get_top()'},
      map: {type: 'map<string, float>', made: 'table1()', calls: {get: 'get("a")', put: 'put("b", low)', size: 'size()'}, show: 'x.size() + x.get("a")'},
      matrix: {type: 'matrix<float>', made: 'matrix.new<float>(2, 2, close)', calls: {get: 'get(0, 1)', rows: 'rows()', set: 'set(0, 1, low)'}, show: 'x.rows() + x.get(0, 1)'},
    }
    // What the script's own takes behind the object, and a call of it.
    const OWN = {more: ['int p, int q, int r, int s', '1, 2, 3, 4'], bool: ['bool p', 'close > open'], color: ['color p, int q', 'color.red, 1'], optional: ['bool p, int q = 1', 'true'], untyped: ['p, q, r, s', '1, 2, 3, 4'], elsewhere: ['int p', '1']}
    const pre = 'type R\n    float v\ntable1() =>\n    m = map.new<string, float>()\n    m.put("a", close)\n    m\ntype H\n    TYPE x\n'
    const WHERE = {
      main: (call, own) => `x = MADE\nx.${call}\nplot(SHOW)${own && `\nplot(x.${own})`}`, value: (call, own) => `x = MADE\nv = x.${call}\nplot(SHOW)${own && `\nplot(x.${own})`}`,
      typed: (call, own) => `f(TYPE x) =>\n    x.${call}\n    SHOW\nplot(f(MADE))${own && `\nx = MADE\nplot(x.${own})`}`, untyped: call => `f(x) =>\n    x.${call}\n    SHOW\nplot(f(MADE))`,
      field: (call, own) => `h = H.new(MADE)\nh.x.${call}\nx = h.x\nplot(SHOW)${own && `\nplot(h.x.${own})`}`, var: call => `var x = MADE\nif bar_index % 2 == 0\n    x.${call}\nplot(SHOW)`,
    }
    for (const [h, {type, made, calls, show}] of Object.entries(HELD)) for (const [m, call] of Object.entries(calls)) for (const [o, [params, given]] of Object.entries(OWN)) for (const [w, where] of Object.entries(WHERE)) for (const inside of ['', 'inside']) {
      const receiver = o === 'elsewhere' ? 'int' : type, own = o === 'elsewhere' ? '' : `${m}(${given})`
      if (inside && o === 'elsewhere') continue
      const method = `method ${m}(${receiver} x, ${params}) =>${inside ? `\n    x.${call}\n    7` : ' 7'}`
      write(`${h}-${m}-${o}-${w}${inside && '-inside'}`, script([pre, method, where(call, own)].join('\n').replaceAll('TYPE', type).replaceAll('MADE', made).replaceAll('SHOW', show)))
    }
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m7.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) {
  const seen = new Set()
  family((file, source) => {
    let to = `${name}-${file}.pine`
    // Windows tells no capital letters apart.
    while (seen.has(to.toLowerCase())) to = to.replace(/\.pine$/, '_.pine')
    seen.add(to.toLowerCase())
    writeFileSync(path.join(directory, to), source)
  })
  console.log(`${name}: ${seen.size} scripts`)
}
