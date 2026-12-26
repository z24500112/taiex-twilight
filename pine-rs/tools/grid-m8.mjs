// SPDX-License-Identifier: AGPL-3.0-only
//
// Every combination of a few lists for M8 (speed alone: nothing may give another
// value than before). Two calls of a function in what a request runs, where the
// second may take the value of the first (`pine-sema/src/same.rs`) or must not:
//
//   same    what the function does × where each call stands × what each is given
//   nested  the calls within other functions × who shares what
//   checks  a `ta.*` whose value nothing needs, which goes where it is proved that
//           it cannot fail × its lengths × its source × where
//
//   node pine-rs/tools/grid-m8.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:15
//
// `fuzz-m3.mjs` runs each as it is and with `--keep-calls`, which calls both.
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const script = body => ['//@version=6', 'indicator("t", overlay = true)', body].join('\n') + '\n'
const indent = (body, n = 1) => body.split('\n').map(l => '    '.repeat(n) + l).join('\n')

// What stands ahead: a series, a variable that changes, a collection, an input.
const BEFORE = ['w = close * 2', 'var int count = 0', 'count += 1', 'var float level = na', 'if close > open', '    level := high',
  'var items = array.new<float>()', 'items.push(close)', 'len = input.int(3, "len")', 'type P', '    float v', '    int n'].join('\n')

const FUNCTIONS = {
  average: 'F(float x) => ta.sma(x, 5)',
  averages: 'F(float x) => ta.ema(x, 4) - ta.rma(x, len) + ta.rsi(x, 3)',
  counter: 'F(float x) =>\n    var int n = 0\n    n += 1\n    n + x',
  first: 'F(float x) =>\n    var float n = x\n    n + x',
  past: 'F(float x) =>\n    y = x * 2\n    nz(y[1]) + nz(x[2]) + nz(ta.change(y))',
  computed: 'F(float x) => nz(x[bar_index % 4]) + nz(close[bar_index % 3])',
  bars: 'F(float x) => (barstate.isfirst ? 1 : barstate.islast ? 2 : barstate.isconfirmed ? 3 : 4) + bar_index + x',
  times: 'F(float x) => nz(ta.change(time("D"))) / 86400000 + hour + x',
  series: 'F(float x) => nz(w[1]) + x',
  variable: 'F(float x) => count + nz(count[1]) + nz(level) + x',
  size: 'F(float x) => items.size() + x',
  last: 'F(float x) => array.last(items) + x',
  pushes: 'F(float x) =>\n    items.push(x)\n    items.size()',
  own: 'F(float x) =>\n    var q = array.new<float>()\n    q.push(x)\n    if q.size() > 3\n        q.shift()\n    q.sum()',
  object: 'F(float x) =>\n    var P p = P.new(0, 0)\n    p.v += x\n    p.n += 1\n    p.v / p.n',
  draws: 'F(float x) =>\n    label.new(bar_index, x)\n    line.new(bar_index, x, bar_index + 1, x)\n    x + 1',
  fails: 'F(float x) =>\n    if bar_index == 60\n        runtime.error("e " + str.tostring(x))\n    x',
  outside: 'F(float x) =>\n    q = array.from(x, x)\n    q.get(bar_index > 60 ? 2 : 1)',
  random: 'F(float x) => math.random(0, 1, 7) + x',
  shared: 'F(float x) => ta.obv + ta.tr + x',
  text: 'F(float x) => str.length(str.tostring(x) + "," + str.tostring(w))',
  loop: 'F(float x) =>\n    s = 0.0\n    for i = 0 to 3\n        s += nz(x[i]) * i\n    s',
  branch: 'F(float x) =>\n    if x > open\n        x\n    else\n        ta.sma(x, 2)',
  switched: 'F(float x) => switch\n    x > open => 1.0\n    x < open => -1.0\n    => 0.0',
  calls: 'G(float x) =>\n    var int n = 0\n    n += 1\n    ta.sma(x, 3) + n\nF(float x) => G(x) - G(x * 2) + G(x)',
  logs: 'F(float x) =>\n    log.info("x")\n    x',
  asks: 'F(float x) => request.security(syminfo.tickerid, "D", ta.sma(close, 2)) + x',
  since: 'F(float x) => nz(ta.barssince(x > open)) + nz(ta.valuewhen(x > open, x, 1))',
}

// `R` is what a call gives, in a variable of that name.
const WHERE = {
  plain: call => `R = ${call}`,
  sum: call => `R = ${call} * 2 + 1`,
  twice: call => `R = ${call} + ${call}`,
  if: call => `R = 0.0\nif bar_index % 3 == 0\n    R := ${call}`,
  else: call => `R = 0.0\nif close > open\n    R := 1\nelse\n    R := ${call}`,
  test: call => `R = 0.0\nif ${call} > 100\n    R := 1`,
  loop: call => `R = 0.0\nfor i = 0 to 1\n    R += ${call}`,
  bound: call => `R = 0.0\nfor i = 0 to math.min(${call}, 2)\n    R += i`,
  lazy: call => `R = bar_index % 2 == 0 ? ${call} : 0.0`,
  both: call => `R = close > open and ${call} > 0 ? 1.0 : 0.0`,
  var: call => `var float R = ${call}`,
  later: call => `R = 0.0\nR := ${call}`,
}

const GIVEN = {
  same: ['close', 'close'], sums: ['close * 2 + 1', 'close * 2 + 1'], order: ['close + open', 'open + close'], other: ['close', 'open'], past: ['close[1]', 'close[1]'],
  pasts: ['close[1]', 'close[2]'], literal: ['5', '5'], literals: ['5', '6'], number: ['bar_index', 'bar_index'], series: ['w', 'w'], through: ['w', 'close * 2'], variable: ['count', 'count'],
  level: ['nz(level)', 'nz(level)'], average: ['ta.sma(close, 3)', 'ta.sma(close, 3)'], averages: ['ta.sma(close, 3)', 'ta.sma(close, 4)'], na: ['na', 'na'], size: ['items.size()', 'items.size()'],
  nested: ['nz(close[1], open)', 'nz(close[1], open)'], shown: ['barstate.isfirst ? 0 : close', 'barstate.isfirst ? 0 : close'],
}

const ask = (names, before) => `[${names.map(n => 'r' + n).join(', ')}] = request.security(syminfo.tickerid, "60", ${before})\n${names.map(n => `plot(r${n})`).join('\n')}`

const FAMILIES = {
  same(write) {
    const change = 'count += 2\nlevel := low\nitems.push(1)'
    const put = (name, F, [a, x], [b, y], between, place) => {
      const lines = [WHERE[a](`F(${x})`).replace(/\bR\b/g, 'a'), ...between ? [change] : [], WHERE[b](`F(${y})`).replace(/\bR\b/g, 'b')].join('\n')
      if (place === 'script') return write(name, script([BEFORE, FUNCTIONS[F], lines, ask(['a', 'b'], '[a, b]')].join('\n')))
      if (between) return
      write(name + '-function', script([BEFORE, FUNCTIONS[F], `z() =>\n${indent(lines)}\n    [a, b]`, ask(['a', 'b'], 'z()')].join('\n')))
    }
    for (const F of Object.keys(FUNCTIONS)) for (const place of ['script', 'function']) {
      for (const [g, [x, y]] of Object.entries(GIVEN)) for (const between of ['', 'changed']) put(`${F}-${g}${between && '-changed'}`, F, ['plain', x], ['plain', y], between, place)
      for (const a of Object.keys(WHERE)) for (const b of Object.keys(WHERE)) if (a !== 'plain' || b !== 'plain') put(`${F}-${a}-${b}`, F, [a, 'close'], [b, 'close'], '', place)
    }
  },
  nested(write) {
    const INNER = {average: 'ta.sma(x, n)', counter: 'k(x) + n', past: 'nz(x[n]) - x', array: 'm(x, n)'}
    const HELP = 'k(float x) =>\n    var float s = 0\n    s := s * 0.5 + x\n    s\nm(float x, int n) =>\n    var q = array.new<float>()\n    q.unshift(x)\n    if q.size() > n\n        q.pop()\n    q.avg()'
    const OUTER = {
      pair: ['b(float x, int n) => a(x, n) - a(x, n + 1)', ['b(close, 2)', 'a(close, 2)', 'a(close, 3)', 'b(close, 3)']],
      swapped: ['b(float x, int n) => a(x, n) - a(x, n + 1)', ['a(close, 3)', 'b(close, 2)', 'b(close, 3)', 'a(close, 2)']],
      branch: ['b(float x, int n) => x > open ? a(x, n) : a(x, n + 1)', ['b(close, 2)', 'a(close, 2)', 'b(close, 2)', 'a(close, 3)']],
      tuple: ['c(float x, int n) =>\n    v = a(x, n)\n    [v, v[1]]\nb(float x, int n) =>\n    [p, q] = c(x, n)\n    p - nz(q)', ['b(close, 2)', 'b(close, 2)', 'a(close, 2)', 'b(open, 2)']],
      kept: ['b(float x, int n) =>\n    var float best = na\n    v = a(x, n)\n    if na(best) or v > best\n        best := v\n    best', ['b(close, 2)', 'b(close, 2)', 'a(close, 2)', 'b(close, 2)[1]']],
      ends: ['b(float x, int n) =>\n    v = a(x, n)\n    if v > x\n        a(x, n)\n    else\n        a(x, n + 1) + a(x, n)', ['b(close, 2)', 'a(close, 2)', 'a(close, 3)', 'b(close, 2)']],
      text: ['b(float x, int n) => str.length(str.tostring(a(x, n), "#.##"))', ['b(close, 2)', 'b(close, 2)', 'a(close, 2)', 'b(close * 1, 2)']],
      flag: ['c(bool up) => up ? 1 : up[1] ? 2 : 3\nb(float x, int n) => c(a(x, n) > x) + c(x > open)', ['b(close, 2)', 'c(close > open)', 'b(close, 2)', 'c(a(close, 2) > close)']],
    }
    for (const [i, inner] of Object.entries(INNER)) for (const [o, [outer, calls]] of Object.entries(OUTER)) {
      const head = [HELP, `a(float x, int n) => ${inner}`, outer].join('\n'), names = calls.map((_, k) => 'v' + k)
      const lines = calls.map((c, k) => `v${k} = ${c}`)
      write(`${i}-${o}-script`, script([head, ...lines, ask(names, `[${names.join(', ')}]`)].join('\n')))
      write(`${i}-${o}-function`, script([head, `z() =>\n${indent(lines.join('\n'))}\n    [${names.join(', ')}]`, ask(names, 'z()')].join('\n')))
      write(`${i}-${o}-operand`, script([head, ask(names, `[${calls.join(', ')}]`)].join('\n')))
      write(`${i}-${o}-requests`, script([head, ...calls.map((c, k) => `v${k} = request.security(syminfo.tickerid, "60", ${c})\nplot(v${k})`)].join('\n')))
      write(`${i}-${o}-asked`, script([head, `z(string tf) => request.security(syminfo.tickerid, tf, ${calls[0]} + ${calls[1]})`, ...lines, 'plot(z("60") + v0)', 'plot(z("30") + v1)', 'plot(v2 + v3)'].join('\n')))
      write(`${i}-${o}-block`, script([head, `z() =>\n    r = 0.0\n    if close > open\n${indent(lines.join('\n'), 2)}\n        r := ${names.join(' + ')}\n    r + ${calls[0]}`, 'plot(request.security(syminfo.tickerid, "60", z()))'].join('\n')))
    }
  },
  checks(write) {
    const LENGTH = {one: '1', two: '2', five: '5', zero: '0', negative: '-3', na: 'int(na)', part: '2.5', small: '0.5', many: '400', most: '5000', more: '5001', input: 'input.int(4)', none: 'input.int(0)', sum: '2 + 3', kept: 'k', turns: 'bar_index + 1', moves: 'bar_index % 3', series: 'math.round(close) % 4 + 1'}
    const SOURCE = {close: 'close', na: 'float(na)', late: 'bar_index < 40 ? na : close', gaps: 'bar_index % 3 == 0 ? na : close', flat: '5.0'}
    // `n`: a length, `x`: the source; the other arguments as they come.
    const CALLS = {
      percentrank: 'ta.percentrank(x, n)', linear: 'ta.percentile_linear_interpolation(x, n, 50)', nearest: 'ta.percentile_nearest_rank(x, n, 50)', over: 'ta.percentile_linear_interpolation(x, n, 150)',
      mode: 'ta.mode(x, n)', rci: 'ta.rci(x, n)', cog: 'ta.cog(x, n)', cmo: 'ta.cmo(x, n)', tsi: 'ta.tsi(x, n, 3)', tsilong: 'ta.tsi(x, 3, n)', hma: 'ta.hma(x, n)', alma: 'ta.alma(x, n, 0.85, 6)', almaflat: 'ta.alma(x, n, 0.85, 0)',
      high: 'ta.pivothigh(x, n, 2)', low: 'ta.pivotlow(x, 2, n)', highs: 'ta.pivothigh(n, n)', when: 'ta.valuewhen(x > open, x, n)', since: 'ta.valuewhen(x > open, x, 0)', sar: 'ta.sar(0.02, 0.02, n)',
      trend: 'z(x, n)', trends: 'z2(x, n)', dmi: 'z3(x, n)', dmis: 'z4(x, n)', sma: 'ta.sma(x, n)', stdev: 'ta.stdev(x, n)', correlation: 'ta.correlation(x, open, n)', wpr: 'ta.wpr(n)', change: 'ta.change(x, n)', highest: 'ta.highest(x, n)',
    }
    const HELP = 'z(float x, n) =>\n    [a, b] = ta.supertrend(3, n)\n    a\nz2(float x, n) =>\n    [a, b] = ta.supertrend(n, 3)\n    b\nz3(float x, n) =>\n    [a, b, c] = ta.dmi(n, 3)\n    c\nz4(float x, n) =>\n    [a, b, c] = ta.dmi(3, n)\n    a'
    const simple = new Set(['sma', 'stdev'])
    for (const [c, call] of Object.entries(CALLS)) for (const [l, length] of Object.entries(LENGTH)) for (const [s, source] of Object.entries(SOURCE)) {
      if (s !== 'close' && !['one', 'five', 'many', 'zero', 'moves'].includes(l)) continue
      const head = `${HELP}\nk = 3\nf(float x) =>\n    n = ${length}\n    v = ${call}\n    v`
      // Nothing needs it; the request does; both.
      write(`${c}-${l}-${s}-unread`, script(`${head}\na = f(${source})\nplot(request.security(syminfo.tickerid, "60", close))\nplot(request.security(syminfo.tickerid, "60", ta.sma(open, 2)))`))
      write(`${c}-${l}-${s}-read`, script(`${head}\nplot(request.security(syminfo.tickerid, "60", f(${source})))`))
      if (s === 'close' && !simple.has(c)) write(`${c}-${l}-inline`, script(`${HELP}\nk = 3\nx = close\nn = ${length}\na = ${call}\nplot(a)\nplot(request.security(syminfo.tickerid, "60", ta.sma(open, 2)))`))
    }
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m8.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) {
  const seen = new Set()
  family((file, source) => {
    const to = `${name}-${file}.pine`
    if (seen.has(to)) throw Error(`twice ${to}`)
    seen.add(to)
    writeFileSync(path.join(directory, to), source)
  })
  console.log(`${name}: ${seen.size} scripts`)
}
