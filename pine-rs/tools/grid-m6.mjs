// SPDX-License-Identifier: AGPL-3.0-only
//
// The grids of M6 (DESIGN.md §1.17, §1.18), in the way of grid-m3.mjs:
//
//   places     what a library exports (gen-m6.mjs `EXPORTS`) × where the script
//              uses it (`PLACES`) × one layer, or through a second library
//   values     a built-in value, a function, an object, an enum, a type itself
//              × where a library may have it: what a function gives, a default, a
//              variable of the library, an argument given to it, a field, a branch
//   names      names of the script, the libraries and the alias that are alike
//   limits     what may not be exported, imported or declared: the error texts
//   study      `indicator(timeframe=)` × every timeframe × `timeframe_gaps` ×
//              what a script gives
//   footprint  the arguments of `request.footprint()` × what reads it × where
//   while      requests in the condition of a loop × what they ask for × what is
//              ahead of the loop × whether the loop is a statement, a value, in one
//   ahead      what stands ahead of a request and fails on its bars only × where
//              the request is × what it asks for
//   receivers  a method of the script by the type it is for × what it is called on
//   returns    a history in an argument that stays where it is written (of a
//              method, of `T.new`) × the call × where in a function it stands
//
//   node pine-rs/tools/grid-m6.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:15,60:20
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {EXPORTS, PLACES, place, library} from './gen-m6.mjs'
const {joinLibraries} = createRequire(import.meta.url)('./libraries.cjs')

const script = (body, imports = ['import U/Lib/1 as a'], declared = 'indicator("t")') => ['//@version=6', declared, ...imports, body].join('\n') + '\n'
const text = (body, libraries, imports, declared) => joinLibraries(script(body, imports, declared), libraries)
const lib = (body, name = 'Lib') => `//@version=6\nlibrary("${name}")\n${body}\n`

const FAMILIES = {
  places(write) {
    for (const [form, e] of Object.entries(EXPORTS)) {
      const sources = {'U/Lib/1': library('Lib', [[form, 1]])}
      const numbers = [...e.num?.('a.', 1, 'src') ?? [], ...(e.bool?.('a.', 1, 'src') ?? []).map(b => `(${b} ? 1 : 0)`)]
      const wrapped = [...e.num?.('b.', 1, 'x') ?? []]
      for (const p of PLACES) {
        numbers.forEach((n, i) => write(`${form}${i}-${p}-one`, text('src = close + nz(close[1])\n' + place[p](n, 'v'), sources)))
        wrapped.forEach((n, i) => write(`${form}${i}-${p}-two`, text('src = close + nz(close[1])\n' + place[p]('a.w(src)', 'v'),
          {'U/Lib/1': lib(`import U/Deep/2 as b\nexport w(float x) => ${n}`), 'U/Deep/2': library('Deep', [[form, 1]])})))
      }
      ;(e.say?.('a.', 1, 'src', 'v') ?? []).forEach((s, i) => {
        write(`${form}-say${i}`, text('src = close + nz(close[1])\n' + s, sources))
        if (!/^type|^\[/m.test(s)) write(`${form}-say${i}-block`, text(`src = close + nz(close[1])\nif bar_index % 3 != 1\n${s.split('\n').map(l => '    ' + l).join('\n')}`, sources))
      })
      ;(e.str?.('a.', 1, 'src') ?? []).forEach((s, i) => write(`${form}-text${i}`, text(`src = close\nvar s = ""\ns := ${s}\nlog.info(s + ${s})\nplot(str.length(${s}))`, sources)))
    }
  },
  values(write) {
    const VALUES = {close: 'close', index: 'bar_index', time: 'time', hl2: 'hl2', volume: 'volume', islast: 'barstate.islast', isnew: 'barstate.isnew', ticker: 'syminfo.tickerid', tick: 'syminfo.mintick', period: 'timeframe.period',
      red: 'color.red', pi: 'math.pi', na: 'na', tr: 'ta.tr', vwap: 'ta.vwap', size: 'size.small', mode: 'runtime.calculation.mode', equity: 'strategy.equity', day: 'dayofweek', monday: 'dayofweek.monday', hour: 'hour', last: 'last_bar_index',
      aggressor: 'aggressor.buy', type: 'T', object: 'T.new(3)', member: 'E.a', enum: 'E', function: 'h', history: 'close[1]', barhistory: 'barstate.isfirst[1]', array: 'array.from(1.0, 2.0)', constant: 'K', variable: 'g', kept: 'kept'}
    const KNOWN = 'type T\n    float v = 2\nenum E\n    a = "x"\n    b\nh() => 5\nconst int K = 4\ng = close * 2\nvar kept = 0.0\nkept += 1'
    const show = {plain: e => `plot(nz(${e}))`, bool: e => `plot(${e} ? 1 : 0)`, text: e => `log.info(str.tostring(${e}))`, color: e => `plot(close, color = ${e})`, field: e => `plot(${e}.v)`, sum: e => `plot(${e}.sum())`, sameas: e => `x = ${e}\nplot(na(x) ? 1 : 0)`}
    const ways = v => ['islast', 'isnew', 'barhistory'].includes(v) ? ['bool', 'text', 'sameas'] : ['ticker', 'period', 'size', 'mode', 'member'].includes(v) ? ['text', 'sameas'] : v === 'red' ? ['color', 'sameas'] : v === 'object' ? ['field', 'sameas'] : v === 'array' ? ['sum', 'sameas'] : ['plain', 'text', 'sameas']
    const HOW = {
      gives: v => [`${KNOWN}\nexport f() => ${v}`, 'a.f()'],
      later: v => [`${KNOWN}\nexport f() =>\n    x = ${v}\n    x`, 'a.f()'],
      branch: v => [`${KNOWN}\nexport f() =>\n    if close > open\n        ${v}\n    else\n        ${v}`, 'a.f()'],
      arm: v => [`${KNOWN}\nexport f() =>\n    switch\n        close > open => ${v}\n        => ${v}`, 'a.f()'],
      default: v => [`${KNOWN}\nexport f(x = ${v}) => x`, 'a.f()'],
      global: v => [`${KNOWN}\nz = ${v}\nexport f() => z`, 'a.f()'],
      kept: v => [`${KNOWN}\nexport f() =>\n    var x = ${v}\n    x`, 'a.f()'],
      through: v => [`${KNOWN}\nid(x) => x\nexport f() => id(${v})`, 'a.f()'],
      operand: v => [`${KNOWN}\nexport f() => request.security(syminfo.tickerid, "W", ${v})`, 'a.f()'],
      tuple: v => [`${KNOWN}\nt() => [${v}, 1]\nexport f() =>\n    [x, y] = t()\n    x`, 'a.f()'],
      argument: v => [`export f(x) => x`, `a.f(${v})`, KNOWN],
      nested: v => [`export f(x) => x\nexport g(x) => f(x)`, `a.g(${v})`, KNOWN],
    }
    for (const [v, e] of Object.entries(VALUES)) for (const [how, of] of Object.entries(HOW)) for (const w of ways(v)) {
      // JavaScript gives na for the request of a colour itself (DESIGN.md §4.17).
      if (v === 'red' && how === 'operand') continue
      const [source, use, ahead = ''] = of(e)
      write(`${v}-${how}-${w}`, text([ahead, show[w](use)].filter(Boolean).join('\n'), {'U/Lib/1': lib(source)}, undefined, v === 'equity' ? 'strategy("t")' : undefined))
    }
  },
  names(write) {
    const NAMES = ['f', 'x', 'g', 'T', 'E', 'a', 'Lib', 'close', 'ta', 'h', 'k', 'last', 'U']
    const body = 'x = 5\ng = close * 2\nh(float x) => x + g + 1\nvar k = 0\nk += 1\ntype T\n    float x = 1\nenum E\n    a = "A"\nexport f(float x) => h(x) + k + T.new(x).x\nexport method m(float this) => h(this) * 2\nexport e() => str.tostring(E.a)'
    for (const n of NAMES) for (const alias of ['a', 'Lib', 'f', 'x', 'ta', 'close', '']) {
      const p = alias || 'Lib', use = `plot(${p}.f(open))\nplot(open.m())\nlog.info(${p}.e())`
      const made = {variable: `${n} = 3.0\nplot(${n})`, function: `${n}(float v) => v * 3\nplot(${n}(2))`, type: `type ${n}\n    float x = 9\n${n}1 = ${n}.new()\nplot(${n}1.x)`, enum: `enum ${n}\n    a = "B"\n    c\nlog.info(str.tostring(${n}.c))`,
        parameter: `q(float ${n}) => ${n} + ${p}.f(open)\nplot(q(2))`, local: `q(float v) =>\n    ${n} = v * 2\n    ${n} + ${p}.f(v)\nplot(q(2))`, method: `method ${n}(float this) => this * 7\nplot(close.${n}())`}
      for (const [what, text0] of Object.entries(made)) write(`${n}-${alias || 'none'}-${what}`, text(`${text0}\n${use}`, {'U/Lib/1': lib(body)}, [`import U/Lib/1${alias ? ' as ' + alias : ''}`]))
    }
  },
  limits(write) {
    const LIBRARIES = {
      plot: 'plot(close)\nexport f() => 1', plotin: 'export f() =>\n    plot(close)\n    1', input: 'x = input.int(3)\nexport f() => x', inputin: 'export f() => input.int(3)', none: 'f() => 1', twice: 'export f() => 1\nexport f() => 2', constant: 'export K = 3\nexport f() => K',
      constconst: 'export const int K = 3\nexport f() => K', variable: 'x = close\nexport x\nexport f() => 1', untyped: 'export f(x) => x', series: 'export f(series float x) => x', simple: 'export f(simple int n) => ta.ema(close, n)', strategy: 'export f() =>\n    strategy.entry("L", strategy.long)\n    1',
      equity: 'export f() => strategy.equity + 0', request: 'export f(float x) => request.security(syminfo.tickerid, "W", x)', symbol: 'export f(string s) => request.security(s, "W", close)', global: 'g = close\nexport f() => request.security(syminfo.tickerid, "W", g)', loop: 'export f() =>\n    s = 0.0\n    for i = 0 to 2\n        s += request.security(syminfo.tickerid, "W", close + i)\n    s',
      mutable: 'var x = 0\nx += 1\nexport f() =>\n    x += 1\n    x', recursion: 'export f() => f()', unknown: 'export f() => nope', missing: 'export f() => ta.nope(close)', syntax: 'export f() => (1', version5: 'X5', indicator: 'XI', label: 'label.new(bar_index, high)\nexport f() => 1', hline: 'hline(1)\nexport f() => 1',
      alert: 'alertcondition(true, "a", "b")\nexport f() => 1', error: 'export f() =>\n    runtime.error("bad")\n    1', errortop: 'if bar_index == 3\n    runtime.error("top")\nexport f() => 1', log: 'log.info("top")\nexport f() => 1', division: 'export f() => 1 / 0', overload: 'export f(int x) => 1\nexport f(int y) => 2', hidden: 'type T\n    float v\nexport f(T t) => 1', hiddengives: 'type T\n    float v = 4\nexport f() => T.new()',
      method: 'export method f(float x) => x', enum: 'enum E\n    a\nexport f(E e) => 1', array: 'export f(array<float> x) => x.size()', tuple: 'export f() => [1, 2]', bool: 'export f() => close > open', na: 'export f() => na', void: 'export f() =>\n    if close > open\n        log.info("x")',
    }
    const USES = {call: 'plot(a.f())', one: 'plot(a.f(1))', number: 'plot(a.f(close))', unused: 'plot(close)', unknown: 'plot(a.nope())', member: 'plot(a.f)', loop: 'for i = 0 to 1\n    a.f()\nplot(1)', operand: 'plot(request.security(syminfo.tickerid, "D", a.f()))', many: 'plot(a.f(1, 2, 3))', named: 'plot(a.f(x = 1))', field: 'plot(a.f().v)', dynamic: 'plot(a.f())'}
    for (const [l, source] of Object.entries(LIBRARIES)) for (const [u, use] of Object.entries(USES)) {
      const whole = source === 'X5' ? '//@version=5\nlibrary("Lib")\nexport f() => 1\n' : source === 'XI' ? '//@version=6\nindicator("Lib")\nexport f() => 1\n' : lib(source)
      write(`${l}-${u}`, text(use, {'U/Lib/1': whole}, undefined, l === 'strategy' || l === 'equity' ? 'strategy("t")' : u === 'dynamic' ? 'indicator("t", dynamic_requests = false)' : undefined))
    }
    const IMPORTS = {twice: ['import U/Lib/1 as a', 'import U/Lib/1 as b'], samealias: ['import U/Lib/1 as a', 'import U/Lib/1 as a'], versions: ['import U/Lib/1 as a', 'import U/Lib/2 as b'], missing: ['import U/Nope/1 as a'], indented: ['if true', '    import U/Lib/1 as a'], unused: ['import U/Lib/1'], zero: ['import U/Lib/0 as a'], builtin: ['import TradingView/ta/14 as a']}
    for (const [n, imports] of Object.entries(IMPORTS)) for (const [u, use] of Object.entries({none: 'plot(close)', a: 'plot(a.f())', both: 'plot(a.f() + b.f())', lib: 'plot(Lib.f())', late: 'plot(1)\nimport U/Lib/1 as z\nplot(z.f())'}))
      write(`import-${n}-${u}`, text(use, {'U/Lib/1': lib('export f() => 1'), 'U/Lib/2': lib('export f() => 2')}, imports))
    // The library itself as the script.
    for (const [l, source] of Object.entries(LIBRARIES)) if (!/^X/.test(source)) write(`itself-${l}`, lib(source + '\nplot(close)'))
  },
  study(write) {
    const GIVES = {plot: 'plot(close)\nplot(ta.sma(close, 3), offset = 1)', history: 'plot(nz(close[2]) + bar_index)', kept: 'var n = 0\nn += 1\nplot(n)\nplot(last_bar_index)', last: 'plot(barstate.islast ? close : na)\nplot(barstate.isfirst ? 1 : 0)', shape: 'plotshape(close > open, text = "u")\nplotchar(close < open, char = "d", location = location.absolute)', color: 'plot(close, color = close > open ? color.red : color.blue)\nbgcolor(close > open ? color.new(color.red, 80) : na)',
      candles: 'plotcandle(open, high, low, close)\nplotbar(open, high, low, close, show_last = 4)', fill: 'p = plot(high)\nq = plot(low)\nfill(p, q, color = color.red)\nh1 = hline(5)\nh2 = hline(9)\nfill(h1, h2)', request: 'plot(request.security(syminfo.tickerid, "W", close))\nplot(request.security(syminfo.tickerid, "D", close, lookahead = barmerge.lookahead_on))', same: 'plot(request.security(syminfo.tickerid, timeframe.period, close))\nplot(str.length(timeframe.period) + timeframe.multiplier)',
      main: 'log.info(timeframe.period + " " + timeframe.main_period)\nplot(time)\nplot(time_close)', nas: 'plot(bar_index % 3 == 0 ? na : close)\nplotarrow(close - open)', text: 'log.info(str.tostring(bar_index))\nalertcondition(close > open, "a", "b")', label: 'label.new(bar_index, high, "x")\nplot(close)', input: 'n = input.int(3)\nplot(ta.sma(close, n))', error: 'if bar_index == 2\n    runtime.error("at two")\nplot(close)', lower: 'x = request.security_lower_tf(syminfo.tickerid, "30", close)\nplot(x.size())', barcolor: 'barcolor(close > open ? color.red : color.blue)\nplot(close, style = plot.style_columns)'}
    for (const frame of ['', '1', '5', '15', '30', '60', '120', '240', 'D', '1D', '2D', '3D', 'W', '1W', '2W', 'M', '1M', '3M', '12M', '10S', '1T', 'x', '0', '-5']) for (const [gaps, g] of Object.entries({none: '', on: ', timeframe_gaps = true', off: ', timeframe_gaps = false'}))
      for (const [n, body] of Object.entries(GIVES)) write(`t${frame || 'empty'}-${gaps}-${n}`, script(body, [], `indicator("t", timeframe = "${frame}"${g})`))
    for (const declared of ['strategy("t", timeframe = "W")', 'strategy("t", timeframe = "")', 'indicator("t", timeframe_gaps = true)', 'indicator("t", timeframe = timeframe.period)', 'indicator("t", timeframe = close > open ? "D" : "W")', 'indicator("t", timeframe = "W", dynamic_requests = false)', 'indicator("t", timeframe = "W", calc_bars_count = 5)', 'indicator("t", timeframe = "W", max_bars_back = 3)', 'indicator("t", "s", true, format.price, 2, scale.right, 5, "W", false)'])
      for (const n of ['plot', 'kept', 'request', 'main']) write(`declared${declared.replace(/\W+/g, '_').slice(0, 60)}-${n}`, script(GIVES[n], [], declared))
  },
  footprint(write) {
    const ARGUMENTS = {one: '1', ten: '10', hundred: '100', big: '100000', all: '10, 70, 300', none: '10, 0, 0', whole: '10, 100, 100', over: '10, 150, 50', na: 'na', zero: '0', half: '2.7', series: 'bar_index % 2 == 0 ? 10 : 10', changing: 'bar_index > 3 ? 10 : 20', named: 'va_percent = 40, ticks_per_row = 5', negative: '10, -1', input: 'input.int(25)'}
    const READS = {delta: 'fp.delta()', totals: 'fp.total_volume() - fp.buy_volume() * 2 + fp.sell_volume() * 3', poc: 'fp.poc().down_price() + fp.poc().total_volume()', area: 'fp.vah().up_price() * 1000 + fp.val().down_price()', rows: 'fp.rows().size()', sum: 'total(fp)', row: 'at(fp, close)', edge: 'at(fp, fp.vah().up_price()) + at(fp, fp.val().down_price()) * 2', out: 'at(fp, -5) + at(fp, 1e9)', nas: 'at(fp, na)', space: 'footprint.delta(fp) + volume_row.delta(footprint.poc(fp))', imbalance: 'signs(fp)'}
    const HELPERS = 'at(footprint f, float p) =>\n    volume_row r = f.get_row_by_price(p)\n    na(r) ? -7.0 : r.delta() + r.up_price()\ntotal(footprint f) =>\n    s = 0.0\n    for r in f.rows()\n        s := s * 1.01 + r.delta()\n    s\nsigns(footprint f) =>\n    s = 0\n    for [i, r] in f.rows()\n        s += (r.has_buy_imbalance() ? i + 1 : 0) - (r.has_sell_imbalance() ? 100 : 0)\n    s'
    const WHERE = {main: (a, r) => `fp = request.footprint(${a})\nplot(na(fp) ? na : ${r})`, block: (a, r) => `if bar_index % 3 != 1\n    fp = request.footprint(${a})\n    if not na(fp)\n        log.info(str.tostring(${r}))\nplot(1)`, function: (a, r) => `g() =>\n    fp = request.footprint(${a})\n    na(fp) ? na : ${r}\nplot(g())`, operand: (a, r) => `g() =>\n    fp = request.footprint(${a})\n    na(fp) ? na : ${r}\nplot(request.security("TWSE:2317", "D", g()))`, week: (a, r) => `g() =>\n    fp = request.footprint(${a})\n    na(fp) ? na : ${r}\nplot(request.security(syminfo.tickerid, "W", g(), lookahead = barmerge.lookahead_on))`, kept: (a, r) => `var footprint fp = na\nnext = request.footprint(${a})\nif not na(next)\n    fp := next\nplot(na(fp) ? na : ${r})`}
    for (const [a, args] of Object.entries(ARGUMENTS)) for (const [r, read] of Object.entries(READS)) for (const [w, of] of Object.entries(WHERE)) write(`${a}-${r}-${w}`, script(`${HELPERS}\n${of(args, read)}`, []))
  },
  while(write) {
    const OPERANDS = {close: 'close', back: 'close[1]', sum: 'close + 1', compare: 'close > open ? 3 : 1', equal: 'close == open ? 3 : 1', ta: 'ta.sma(close, 2)', cum: 'ta.cum(1) % 4', math: 'math.round(close) % 4', user: 'g(close)', variable: 'z', kept: 'n', index: 'bar_index % 3', tick: 'syminfo.mintick', constant: '3', state: 'barstate.islast ? 1 : 2', loop: 'close + k', valuewhen: 'ta.valuewhen(close > open, close, 0)'}
    const AHEAD = {none: '', plot: 'plot(high)', label: 'label.new(bar_index, high)', other: 'o = request.security(syminfo.tickerid, "D", ta.sma(high, 2))\nplot(o)', drawings: 'var line l = na\nif bar_index % 3 == 0\n    l := line.new(bar_index, low, bar_index + 1, high)', error: 'if bar_index == 5000\n    runtime.error("x")', there: 'if timeframe.isweekly\n    runtime.error("on the week")', log: 'log.info("a")'}
    const WHERE = {main: c => `k = 0\nwhile k < 3 and k < ${c}\n    k += 1\nplot(k)`, first: c => `k = 0\nwhile k < ${c}\n    k += 1\n    if k > 4\n        break\nplot(k)`, function: c => `f() =>\n    k = 0\n    while k < 3 and k < ${c}\n        k += 1\n    k\nplot(f())`, value: c => `k = 0\nv = while k < 3 and k < ${c}\n    k += 1\n    k * 10\nplot(v)`, block: c => `k = 0\nif bar_index > 1\n    while k < 3 and k < ${c}\n        k += 1\nplot(k)`, for: c => `s = 0\nfor i = 0 to 1\n    k = 0\n    while k < 3 and k < ${c}\n        k += 1\n    s += k\nplot(s)`,
      // Where the loop is a value, or in one.
      assigned: c => `k = 0\nv = 0\nv := while k < 3 and k < ${c}\n    k += 1\n    k * 10\nplot(v)`,
      kept: c => `k = 0\nvar v = while k < 3 and k < ${c}\n    k += 1\n    k * 10\nplot(v)`,
      tuple: c => `k = 0\n[v, u] = while k < 3 and k < ${c}\n    k += 1\n    [k, k * 10]\nplot(u + v)`,
      forvalue: c => `k = 0\nv = for i = 1 to 2\n    k := 0\n    while k < 3 and k < ${c}\n        k += 1\n    k * 10 + i\nplot(v)`,
      forassigned: c => `k = 0\nv = 0\nv := for i = 1 to 2\n    k := 0\n    while k < 3 and k < ${c}\n        k += 1\n    k * 10 + i\nplot(v)`,
      switchvalue: c => `k = 0\nv = switch bar_index % 2\n    0 =>\n        while k < 3 and k < ${c}\n            k += 1\n        k * 10\n    => 5\nplot(v)`,
      ifvalue: c => `k = 0\nv = if close > 0\n    while k < 3 and k < ${c}\n        k += 1\n    k * 10\nplot(v)`,
      returned: c => `f(int m) =>\n    k = 0\n    switch\n        m > 1 =>\n            while k < m and k < ${c}\n                k += 1\n            k * 10\n        => 3\nplot(f(3))`,
      branch: c => `f(int m) =>\n    k = 0\n    if m > 1\n        w = while k < m and k < ${c}\n            k += 1\n            k * 10\n        w\n    else\n        3\nplot(f(3))`,
      last: c => `f(int m) =>\n    k = 0\n    while k < m and k < ${c}\n        k += 1\n        k * 10\nplot(f(3))`}
    for (const [o, operand] of Object.entries(OPERANDS)) for (const [a, ahead] of Object.entries(AHEAD)) for (const [w, of] of Object.entries(WHERE)) for (const frame of a === 'none' ? ['W', '60'] : ['W'])
      write(`${o}-${a}-${w}-${frame}`, script(`g(float x) => math.round(x) % 3\nz = math.round(close) % 4\nvar n = 0\nn := (n + 1) % 4\n${ahead}\n${of(`request.security(syminfo.tickerid, "${frame}", ${operand})`)}`, []))
  },
  ahead(write) {
    // What stands ahead of a request and fails on its bars only × where the
    // request is × what it asks for: is it run there, or taken out?
    const THERE = 'timeframe.isweekly or timeframe.isminutes'
    const AHEAD = {error: `if ${THERE}\n    runtime.error("there")`, array: `var a = array.new<int>()\na.push(1)\nif ${THERE}\n    a.set(50, 1)`, element: `var a = array.new<int>()\na.push(1)\nz = ${THERE} ? a.get(50) : 1`, loop: `n = 0\nwhile (${THERE}) and n < 3\n    n += 1\n    str.substring("abc", 5)`, label: `l = label.new(bar_index, close, "x")\nif ${THERE}\n    l.set_x(array.get(array.new<int>(), 3))`,
      user: `h() =>\n    if ${THERE}\n        runtime.error("in h")\n    1\nz = h()`, history: `z = close[${THERE} ? -1 : 0]`, read: `z = close[${THERE} ? -1 : 0]\nif z > 0\n    label.new(bar_index, z)`}
    const OPERANDS = {closed: 'close > open ? 3 : 1', ta: 'ta.sma(close, 2)', user: 'g(close)', series: 'close', variable: 'w', time: 'time'}
    const ask = x => `request.security(syminfo.tickerid, "W", ${x})`
    const PLACES = {top: x => `v = ${ask(x)}\nplot(v)`, tuple: x => `[v, u] = ${ask(`[${x}, 2]`)}\nplot(u + v)`, tuplefor: x => `[v, u] = for i = 0 to 1\n    q = ${ask(x)}\n    [q, q + i]\nplot(u + v)`, tuplewhile: x => `k = 0\n[v, u] = while k < 2\n    k += 1\n    q = ${ask(x)}\n    [q, q + k]\nplot(u + v)`, tuplein: x => `[v, u] = for i in array.from(1, 2)\n    [${ask(x)}, i]\nplot(u + v)`,
      tupleif: x => `[v, u] = if close > 0\n    q = ${ask(x)}\n    [q, q + 1]\nelse\n    [1, 2]\nplot(u + v)`, tupleifonly: x => `[v, u] = if close > 0\n    ${ask(`[${x}, 2]`)}\nelse\n    [1, 2]\nplot(u + v)`, tupleswitch: x => `[v, u] = switch\n    close > 0 => ${ask(`[${x}, 2]`)}\n    => [1, 2]\nplot(u + v)`, tupleblock: x => `s = 0.0\nif close > 0\n    [q, r] = for i = 0 to 1\n        o = ${ask(x)}\n        [o, o + i]\n    s := q + r\nplot(s)`,
      tupleinner: x => `v = for i = 0 to 1\n    [q, r] = ${ask(`[${x}, 2]`)}\n    q + r + i\nplot(v)`, for: x => `v = for i = 0 to 1\n    ${ask(x)} + i\nplot(v)`, assigned: x => `v = 0.0\nv := for i = 0 to 1\n    ${ask(x)} + i\nplot(v)`, var: x => `var v = for i = 0 to 1\n    ${ask(x)} + i\nplot(v)`, ifvalue: x => `v = if close > 0\n    q = ${ask(x)}\n    q + 1\nelse\n    1\nplot(v)`, switchvalue: x => `v = switch\n    close > 0 =>\n        q = ${ask(x)}\n        q + 1\n    => 1\nplot(v)`, ternary: x => `v = close > 0 ? ${ask(x)} : 1\nplot(v)`,
      block: x => `s = 0.0\nif close > 0\n    s := ${ask(x)}\nplot(s)`, loop: x => `s = 0.0\nfor i = 0 to 1\n    s += ${ask(x)}\nplot(s)`, function: x => `f() => ${ask(x)}\nplot(f())`, functiontuple: x => `f() =>\n    q = ${ask(x)}\n    [q, q + 1]\n[v, u] = for i = 0 to 1\n    [p, o] = f()\n    [p, o + i]\nplot(u + v)`, lower: x => `[v, u] = for i = 0 to 1\n    q = request.security_lower_tf(syminfo.tickerid, "60", ${x})\n    [q.size(), i]\nplot(u + v)`}
    const within = text => `outer() =>\n${text.replace(/plot\((.*)\)$/, 'plotted = $1\nplotted').split('\n').map(l => '    ' + l).join('\n')}\nplot(outer())`
    for (const [a, ahead] of Object.entries(AHEAD)) for (const [w, place] of Object.entries(PLACES)) for (const [o, operand] of Object.entries(OPERANDS)) {
      const head = `g(float x) => x > 100 ? x - 1 : x\nw = close + 1`
      write(`${a}-${w}-${o}`, script(`${head}\n${ahead}\n${place(operand)}`, []))
      // The same in a function, unless functions are declared in it.
      if (a !== 'user' && !/^f\(/.test(place(operand)) && a !== 'label') write(`${a}-${w}-${o}-inside`, script(`${head}\n${within(ahead + '\n' + place(operand))}`, []))
    }
  },
  receivers(write) {
    // A method of the script by the type it is for × what it is called on.
    const ON = {declaredfloat: ['float v = close', 'v'], declaredint: ['int v = bar_index', 'v'], float: ['v = close * 2', 'v'], int: ['v = bar_index + 1', 'v'], literal: ['v = 3', 'v'], keptfloat: ['var float v = 1.5', 'v'], kept: ['var v = 1\nv += 1', 'v'], close: ['', 'close'], index: ['', 'bar_index'], sum: ['', '(close + 1)'], call: ['g() => close', 'g()'], builtin: ['', 'math.abs(close)'],
      ta: ['', 'ta.sma(close, 2)'], declaredbool: ['bool v = close > open', 'v'], bool: ['v = close > open', 'v'], text: ['string v = "abc"', 'v'], color: ['color v = color.red', 'v'], history: ['float v = close', 'v[1]'], number: ['', '3.5'], whole: ['', '(3)'], input: ['v = input.int(3)', 'v'], ternary: ['', '(close > open ? 1 : 2)'], field: ['type T\n    float a = 1.5\nt = T.new()', 't.a'], element: ['b = array.from(1, 2)', 'b.first()']}
    for (const type of ['int', 'float', 'bool', 'string', 'color', 'simple int', 'series float', 'const int', '']) for (const [n, [ahead, on]] of Object.entries(ON))
      write(`${type.replace(' ', '') || 'untyped'}-${n}`, script(`method m(${type && type + ' '}x) => ${{bool: 'x ? 1 : 0', string: 'str.length(x)', color: 'color.r(x)'}[type] ?? 'x * 2'}\n${ahead}\nplot(${on}.m())`, []))
  },
  returns(write) {
    // A history in an argument that stays where it is written × where that is.
    const ARGUMENTS = {parameter: 'k[1] % 5', sum: '(k[1] + 1) % 5', two: '(k[1] + k[2]) % 5', index: 'bar_index[1] % 5', global: 'n[1]', nz: 'nz(k[1] + 1) % 5', max: 'math.max(k[1] % 5, 0)', ternary: 'k > 3 ? k[1] % 5 : 0', computed: 'k[bar_index % 2] % 5', user: 'id(k[1]) % 5', of: 'int(ta.sma(k, 2)[1]) % 5'}
    const CALLS = {get: a => `a.get(${a})`, namespace: a => `array.get(a, ${a})`, slice: a => `a.slice(${a}, 5).size()`, chain: a => `a.slice(0, 5).get(${a})`, matrix: a => `m.get(0, ${a})`, map: a => `nz(p.get(${a}))`, new: a => `T.new(${a}).v`, through: a => `rd(T.new(${a}))`, method: a => `T.new(${a}).rm()`, line: a => `l.get_price(${a})`, element: a => `a.indexof(a.get(${a}))`, sum: a => `a.get(${a}) + a.get(k % 5)`, not: a => `a.includes(${a}) ? 1 : 0`}
    const PLACES = {last: e => `w(int k, array<float> a, matrix<float> m, map<int, float> p, line l) => ${e}`, local: e => `w(int k, array<float> a, matrix<float> m, map<int, float> p, line l) =>\n    z = ${e}\n    z`, branch: e => `w(int k, array<float> a, matrix<float> m, map<int, float> p, line l) =>\n    if close > open\n        ${e}\n    else\n        0.0`, lazy: e => `w(int k, array<float> a, matrix<float> m, map<int, float> p, line l) => close > open ? ${e} : 0.0`, argument: e => `w(int k, array<float> a, matrix<float> m, map<int, float> p, line l) => math.abs(${e})`}
    for (const [x, a] of Object.entries(ARGUMENTS)) for (const [c, call] of Object.entries(CALLS)) for (const [w, place] of Object.entries(PLACES))
      write(`${x}-${c}-${w}`, script(`type T\n    float v\nrd(T t) => t.v\nmethod rm(T t) => t.v * 2\nid(int x) => x\nn = bar_index % 4\narr = array.from(1.0, 2.0, 3.0, 4.0, 5.0)\nmat = matrix.new<float>(1, 5, 2)\nmat.set(0, 3, 7)\nmp = map.new<int, float>()\nmp.put(1, 3)\nmp.put(2, 4)\nvar ln = line.new(0, 1, 5, 6)\n${place(call(a))}\nplot(w(bar_index, arr, mat, mp, ln))`, []))
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m6.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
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
