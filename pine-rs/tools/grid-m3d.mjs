// SPDX-License-Identifier: AGPL-3.0-only
//
// The grids of DESIGN-M3.md §M15, in the way of grid-m3.mjs: every kind of
// ticker by every timeframe, gaps and lookahead; those in every surrounding;
// request.security_lower_tf() by ticker, timeframe and what it is asked for;
// dynamic_requests off and on; computed arguments and what else a request
// may be written with.
//
//   node pine-rs/tools/grid-m3d.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:30,60:40,1W:8
//
// The charts matter here: `1D:30` has suspended days and a shortened month,
// `1W` and `1M` read daily bars, `60` sees days and weeks close.
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const OWN = 'syminfo.tickerid'
const TICKERS = {
  same: OWN, empty: '""', other: '"TWSE:2317"', standard: '"TWSE:2330;standard"',
  split: `ticker.modify(${OWN}, adjustment = adjustment.splits)`, dividends: 'ticker.new("TWSE", "2330", session.regular, adjustment.dividends)',
  none: 'ticker.new("TWSE", "2317", session.regular, adjustment.none)', extended: `ticker.modify(${OWN}, session.extended)`,
  ha: `ticker.heikinashi(${OWN})`, haextended: 'ticker.heikinashi(ticker.new("TWSE", "2317", session.extended, adjustment.splits))',
  renko: `ticker.renko(${OWN}, "Traditional", 2)`, renkoatr: `ticker.renko(${OWN}, "ATR", 5, true, "OHLC")`, renkopercent: 'ticker.renko("TWSE:2317", "PercentageLTP", 1)',
  linebreak: `ticker.linebreak(${OWN}, 3)`, kagi: `ticker.kagi(${OWN}, 2)`, pointfigure: `ticker.pointfigure(${OWN}, "hl", "Traditional", 1, 3)`,
}
const pick = (...names) => Object.fromEntries(names.map(n => [n, TICKERS[n]]))
const FRAMES = ['', '1', '15', '60', '240', '1D', 'D', '2D', '3D', '1W', '2W', '1M', '3M']
const MERGES = {on: 'barmerge.gaps_on, barmerge.lookahead_off', onahead: 'barmerge.gaps_on, barmerge.lookahead_on', ahead: 'barmerge.gaps_off, barmerge.lookahead_on', off: 'barmerge.gaps_off, barmerge.lookahead_off'}
const script = (body, declared = '') => `//@version=6\nindicator("t", overlay = true${declared})\n${body}\n`
const plots = (...names) => names.map(n => `plot(${n})`).join('\n')

export const FAMILIES = {
  // What a request of each ticker gives where, and what its bars are to a script.
  ticker(write) {
    const operands = {
      close: ['x', 'close', plots('x')], cum: ['x', 'ta.cum(1)', plots('x')],
      state: ['[a, b, c, d, e, f]', '[bar_index, time, time_close, volume, barstate.isconfirmed ? 1 : barstate.isrealtime ? 2 : 3, barstate.islastconfirmedhistory ? 1 : 0]', plots('a', 'b', 'c', 'd', 'e', 'f')],
      text: ['x', 'syminfo.tickerid + "|" + syminfo.session + "|" + timeframe.period + "|" + syminfo.prefix', 'log.info("[" + x + "]")\nplot(str.length(x))'],
    }
    let n = 0
    for (const [t, ticker] of Object.entries(TICKERS)) for (const f of FRAMES) for (const [m, merge] of Object.entries(MERGES)) {
      const [k, [name, operand, show]] = Object.entries(operands)[n++ % 4]
      write(`${t}-${f || 'own'}-${m}-${k}`, script(`${name} = request.security(${ticker}, "${f}", ${operand}, ${merge})\n${show}`))
    }
  },

  // Gaps and tickers in everything that may stand around a request.
  around(write) {
    const ask = (t, f, e, m, x = '') => `request.security(${t}, "${f}", ${e}, ${m}${x})`
    const W = {
      loop: (t, f, m) => `float s = 0\nfor i = 0 to 1\n    v = ${ask(t, f, 'close', m)}\n    s += na(v) ? 1 : v\nplot(s)`,
      block: (t, f, m) => `float s = na\nif bar_index % 3 == 1\n    s := ${ask(t, f, 'ta.cum(1)', m)}\nplot(s)`,
      function: (t, f, m) => `g(x) =>\n    var n = 0\n    n += 1\n    ${ask(t, f, 'close + n', m)} + x\nplot(g(1))\nplot(g(2))`,
      inner: (t, f, m) => `plot(${ask(t, '60', ask(OWN, f, 'ta.cum(1)', m), 'barmerge.gaps_off')})`,
      variable: (t, f, m) => `x = ${ask(t, f, 'close', m)}\nplot(${ask('"TWSE:2317"', '1D', 'x', m)})\nplot(${ask(`ticker.renko(${OWN}, "Traditional", 3)`, '60', 'x', m)})`,
      charts: (t, f, m) => `plot(${ask('ticker.linebreak("TWSE:2317", 2)', '5', ask(t, f, 'bar_index', m), m)})`,
      count: (t, f, m) => `plot(${ask(t, f, 'ta.cum(1)', m, ', calc_bars_count = 7')})\nplot(${ask(t, f, 'close', m, ', calc_bars_count = 9')})`,
      declared: (t, f, m) => [`plot(${ask(t, f, 'ta.cum(1)', m)})\nplot(close)`, ', calc_bars_count = 9'],
      twice: (t, f, m) => `x = ${ask(t, f, 'close', m)}\ny = ${ask(t, f, 'close', m)}\nz = ${ask(t, f, 'close + 0 * open', m)}\nplot(x)\nplot(y[1])\nplot(z)\nplot(fixnan(x))`,
      typed: (t, f, m) => `x = ${ask(t, f, 'str.tostring(close) + syminfo.tickerid + syminfo.main_tickerid', m)}\nb = ${ask(t, f, 'close > open', m)}\nplot(str.length(x))\nplot(b ? 1 : 0)\nlog.info(x)`,
      tuple: (t, f, m) => `[a, b, c] = ${ask(t, f, '[close, close > open, timeframe.period]', m)}\nplot(a)\nplot(b ? 1 : 0)\nplot(str.length(c))`,
      clock: (t, f, m) => `[a, b, c, d] = ${ask(t, f, '[time("60"), time_close("1D"), time(timeframe.period, "0930-1200"), timeframe.change("1D") ? 1 : 0]', m)}\n${plots('a', 'b', 'c', 'd')}`,
      days: (t, f, m) => `[a, b, c, d] = ${ask(t, f, '[dayofmonth, hour(time_close), time_tradingday, session.isfirstbar ? 1 : 0]', m)}\n${plots('a', 'b', 'c', 'd')}`,
      arrived: (t, f, m) => `var k = 0\nx = ${ask(t, f, 'close[1] + bar_index', m)}\nif not na(x)\n    k += 1\nplot(k)`,
    }
    const tickers = pick('same', 'empty', 'other', 'split', 'ha', 'extended', 'renko', 'kagi', 'standard')
    for (const [w, body] of Object.entries(W)) for (const [t, ticker] of Object.entries(tickers)) for (const f of ['', '5', '60', '1D', '1W', '1M']) for (const [m, merge] of Object.entries(MERGES)) {
      if (m === 'off' && w !== 'clock' && w !== 'days') continue
      const [text, declared] = [body(ticker, f, merge)].flat()
      write(`${w}-${t}-${f || 'own'}-${m}`, script(text, declared))
    }
  },

  // The bars within each bar.
  lower(write) {
    const ask = (t, f, e, x = '') => `request.security_lower_tf(${t}, "${f}", ${e}, ignore_invalid_timeframe = true${x})`
    const show = v => `plot(na(${v}) ? -1 : ${v}.size())\nplot(na(${v}) or ${v}.size() == 0 ? na : ${v}.first())\nplot(na(${v}) or ${v}.size() == 0 ? na : ${v}.last())`
    const print = v => `if bar_index > last_bar_index - 3 and not na(${v})\n    log.info(str.tostring(${v}))`
    const W = {
      close: (t, f) => `a = ${ask(t, f, 'close')}\n${show('a')}\n${print('a')}`,
      opened: (t, f) => `a = ${ask(t, f, 'time[1]')}\n${show('a')}\n${print('a')}`,
      length: (t, f) => `a = ${ask(t, f, 'time_close - time')}\n${show('a')}\n${print('a')}`,
      cum: (t, f) => `a = ${ask(t, f, 'ta.cum(1) + bar_index')}\n${show('a')}`,
      tuple: (t, f) => `[a, b, c, d] = ${ask(t, f, '[close, bar_index, close > open, syminfo.tickerid]')}\n${show('a')}\n${print('b')}\n${print('c')}\n${print('d')}`,
      candles: (t, f) => `[a, b, c] = ${ask(t, f, '[high, volume, time]')}\n${show('a')}\n${print('b')}\n${print('c')}`,
      function: (t, f) => `k(x) =>\n    var n = 0\n    n += 1\n    x + n\ng(x) =>\n    q = ${ask(t, f, 'k(close)')}\n    na(q) ? -1 : q.size() + x + nz(q.sum())\nplot(g(1))\nplot(g(2))`,
      block: (t, f) => `float s = na\nif bar_index % 3 == 1\n    q = ${ask(t, f, 'ta.cum(1)')}\n    s := na(q) ? -1 : q.size() > 0 ? q.sum() : na\nplot(s)`,
      inside: (t, f) => `g() =>\n    q = ${ask(t, f, 'close')}\n    na(q) ? -1.0 : q.size() + nz(q.avg())\nplot(request.security(${OWN}, "1D", g(), lookahead = barmerge.lookahead_on))\nplot(request.security("TWSE:2317", "1W", g()))`,
      around: (t, f) => `x = request.security(${OWN}, "60", close)\na = ${ask(t, f, 'x')}\n${show('a')}`,
      sizes: (t, f) => `q = ${ask(t, f, 'high')}\ns = na(q) ? 0 : q.size()\nplot(request.security(ticker.renko(${OWN}, "Traditional", 3), "60", s))\nplot(s)`,
      count: (t, f) => `a = ${ask(t, f, 'ta.cum(1)', ', calc_bars_count = 7')}\n${show('a')}\nb = ${ask(t, f, 'close + 0 * open', ', calc_bars_count = 12')}\nplot(na(b) ? -1 : b.size())`,
      declared: (t, f) => [`a = ${ask(t, f, 'ta.cum(1)')}\n${show('a')}`, ', calc_bars_count = 9'],
      twice: (t, f) => `a = ${ask(t, f, 'close')}\nb = ${ask(t, f, 'close')}\nif not na(a)\n    a.push(-5)\n${show('a')}\n${show('b')}`,
      typed: (t, f) => `a = ${ask(t, f, 'syminfo.tickerid + "|" + syminfo.session + "|" + timeframe.period')}\n${print('a')}\nb = ${ask(t, f, 'close > open ? color.red : na')}\nplot(na(b) ? -1 : b.size())\nc = ${ask(t, f, 'bar_index % 3 == 0 ? str.tostring(close) : string(na)')}\n${print('c')}`,
      object: (t, f) => `type T\n    float x = 1\n    int n\na = ${ask(t, f, 'T.new(close, bar_index)')}\nif not na(a)\n    for q in a\n        q.x += 1\nplot(na(a) ? -1 : a.size() > 0 ? a.last().x : na)`,
      history: (t, f) => `a = ${ask(t, f, 'close')}\nb = a[1]\nplot(na(b) ? -1 : b.size() > 0 ? b.last() : na)\nvar float m = na\nif not na(a)\n    for [i, v] in a\n        m := nz(m) + v * i\nplot(m)`,
    }
    const tickers = pick('same', 'empty', 'other', 'split', 'ha', 'extended', 'renko', 'renkopercent', 'kagi', 'standard')
    for (const [w, body] of Object.entries(W)) for (const [t, ticker] of Object.entries(tickers)) for (const f of ['', '5', '15', '60', '240', '1D', '2D', '1W', '1M']) {
      const [text, declared] = [body(ticker, f)].flat()
      write(`${w}-${t}-${f || 'own'}`, script(text, declared))
    }
  },

  // `dynamic_requests = false`: which script is refused, whose symbol a nested request gets.
  fixed(write) {
    const C = {
      plain: `plot(request.security(${OWN}, "60", close))`,
      nest: `plot(request.security("TWSE:2317", "60", request.security(${OWN}, "1W", close)))`,
      nestempty: 'plot(request.security("TWSE:2317", "60", request.security("", "", ta.cum(1))))',
      nestvariable: `x = request.security(${OWN}, "1W", close)\nplot(request.security("TWSE:2317", "60", x + 1))\nplot(x)`,
      nestfunction: `f() => request.security(${OWN}, "1W", ta.cum(1))\ng() => f() + f()\nplot(request.security("TWSE:2317", "60", g()))\nplot(f())`,
      three: `plot(request.security("TWSE:2317", "60", request.security("TPEX:6488", "15", request.security(${OWN}, timeframe.period, bar_index))))`,
      lower: `a = request.security_lower_tf("TWSE:2317", "60", request.security(${OWN}, "1W", close))\nplot(a.size())\nplot(a.size() > 0 ? a.last() : na)`,
      inlower: `plot(request.security("TWSE:2317", "1W", array.size(request.security_lower_tf(${OWN}, "60", close))))`,
      gaps: `plot(request.security("TWSE:2317", "60", request.security(${OWN}, "1W", close, barmerge.gaps_on), lookahead = barmerge.lookahead_on))`,
      block: `float s = na\nif close > open\n    s := request.security(${OWN}, "60", close)\nplot(s)`,
      blockfunction: `f() => request.security(${OWN}, "60", close)\nfloat s = na\nif close > open\n    s := f()\nplot(s)`,
      choice: `plot(close > open ? request.security(${OWN}, "60", close) : na)`,
      and: `plot(close > open and request.security(${OWN}, "60", close) > 1 ? 1 : 0)`,
      for: `float s = 0\nfor i = 0 to 1\n    s += request.security(${OWN}, "60", close)\nplot(s)`,
      while: `float s = 0\ni = 0\nwhile i < 2\n    i += 1\n    s += request.security(${OWN}, "60", close)\nplot(s)`,
      switch: `float s = switch\n    close > open => request.security(${OWN}, "60", close)\n    => 0\nplot(s)`,
      switchlast: `float s = switch timeframe.period\n    "1D" => 1\n    => request.security(${OWN}, "60", close)\nplot(s)`,
      functionblock: `f(x) =>\n    r = 0.0\n    if x > 0\n        r := request.security(${OWN}, "60", close)\n    r\nplot(f(1))`,
      timeframe: `plot(request.security(${OWN}, close > open ? "60" : "30", close))`,
      symbol: 'plot(request.security(close > open ? "TWSE:2330" : "TWSE:2317", "60", close))',
      inputs: 's = input.symbol("TWSE:2317")\nt = input.timeframe("60")\nplot(request.security(s, t, close))',
      variable: 's = "TWSE:2317"\nplot(request.security(s, "60", close))',
      reassigned: 's = "TWSE:2317"\ns := "TWSE:2330"\nplot(request.security(s, "60", close))',
      persistent: 'var s = "TWSE:2317"\nplot(request.security(s, "60", close))',
      ticker: `t = ticker.heikinashi(${OWN})\nplot(request.security(t, "60", close))`,
      arguments: `f(s, t) => request.security(s, t, close)\nplot(f("TWSE:2317", "60"))\nplot(f(${OWN}, "15"))`,
      series: 'f(series string s, t) => request.security(s, t, close)\nplot(f("TWSE:2317", "60"))',
      seriesargument: 'f(s, t) => request.security(s, t, close)\nplot(f(close > 1 ? "TWSE:2317" : "", "60"))',
      count: `plot(request.security(${OWN}, "60", ta.cum(1), calc_bars_count = 20))\nplot(request.security("TWSE:2317", "60", request.security(${OWN}, "30", ta.cum(1), calc_bars_count = 9)))`,
      seriescount: `plot(request.security(${OWN}, "60", ta.cum(1), calc_bars_count = bar_index + 1))`,
      seriesgaps: `plot(request.security(${OWN}, "60", close, close > open ? barmerge.gaps_on : barmerge.gaps_off))`,
      object: `type T\n    float a\n    int b\nf() => T.new(close, bar_index)\nt = request.security("TWSE:2317", "60", request.security(${OWN}, "1W", f()))\nplot(t.a)\nplot(t.b)`,
      tuple: `[a, b] = request.security("TWSE:2317", "60", [request.security(${OWN}, "1W", close), close])\nplot(a)\nplot(b)`,
      log: `f() =>\n    log.info("x" + str.tostring(bar_index))\n    request.security(${OWN}, "1W", close)\nplot(request.security("TWSE:2317", "1D", f()))`,
      error: `f() =>\n    if bar_index == 3\n        runtime.error("boom")\n    request.security(${OWN}, "1W", close)\nplot(request.security("TWSE:2317", "1D", f()))`,
      looped: `float s = 0\nfor i = 0 to 1\n    s += i\nplot(request.security(${OWN}, "60", s))`,
      chain: `x = ta.sma(close, 3)\ny = request.security(${OWN}, "1W", x)\nz = request.security(${OWN}, "60", y + x)\n${plots('z', 'y', 'x')}`,
      shared: `x = request.security(${OWN}, "1W", bar_index)\ny = request.security("TWSE:2317", "1D", x + bar_index)\nz = request.security(${OWN}, "60", y - x)\nplot(z)`,
    }
    for (const [k, body] of Object.entries(C)) for (const on of [false, true]) write(`${k}-${on}`, script(body, `, dynamic_requests = ${on}`))
  },

  // Arguments that are computed; tuples a function returns of a request; an
  // object whose field is named like an argument; the chart's own bars within
  // themselves.
  arguments(write) {
    for (const f of ['', '5', '60', '1D', '1W']) {
      const n = f || 'own'
      write(`merge-${n}`, script(`g = bar_index % 4 == 0 ? barmerge.gaps_on : barmerge.gaps_off\nl = bar_index % 6 < 3 ? barmerge.lookahead_on : barmerge.lookahead_off\nplot(request.security(${OWN}, "${f}", ta.cum(1), g, l))\nplot(request.security("TWSE:2317", "${f}", close, g))\nplot(request.security("TWSE:2317", "${f}", close + 0 * open, lookahead = l))`))
      write(`input-${n}`, script(`r = input.bool(true)\nplot(request.security(${OWN}, "${f}", ta.cum(1), r ? barmerge.gaps_on : barmerge.gaps_off, r ? barmerge.lookahead_on : barmerge.lookahead_off))\nx = barmerge.gaps_on\nplot(request.security(${OWN}, "${f}", close, x))`))
      write(`ignore-${n}`, script(`i = input.bool(true)\nplot(request.security("TWSE:9999", "${f}", close, ignore_invalid_symbol = i))\na = request.security_lower_tf("TWSE:9999", "${f}", close, i, ignore_invalid_timeframe = i)\nplot(na(a) ? 1 : 0)\nb = request.security_lower_tf(${OWN}, "${f}", ta.cum(1), ignore_invalid_timeframe = i)\nplot(na(b) ? -1 : b.size())`))
      write(`loop-${n}`, script(`float s = 0\nfor i = 0 to 1\n    v = request.security(${OWN}, "${f}", ta.cum(1), i == 0 ? barmerge.gaps_on : barmerge.gaps_off)\n    s += nz(v) * (i + 1)\nplot(s)`))
      write(`returned-${n}`, script(`f(tf) => request.security(${OWN}, tf, [close, bar_index, close > open, syminfo.ticker])\ng(x) =>\n    var n = 0\n    n += 1\n    y = x + n\n    request.security(${OWN}, "${f}", [y, x], barmerge.gaps_on)\n[a, b, c, d] = f("${f}")\n[e, h] = g(close)\n[i, j] = g(open)\n${plots('a', 'b', 'c ? 1 : 0', 'str.length(d)', 'e', 'h', 'i + j')}`))
      write(`branch-${n}`, script(`f(tf) =>\n    if close > open\n        request.security(${OWN}, tf, [close, open])\n    else\n        [1.0, 2.0]\n[a, b] = f("${f}")\n${plots('a', 'b')}`))
      write(`through-${n}`, script(`h() =>\n    x = ta.cum(1)\n    [close + x, bar_index]\nf(tf) => request.security(${OWN}, tf, h())\nk(tf) => f(tf)\n[a, b] = k("${f}")\n[c, d] = request.security("TWSE:2317", "1D", f("30"))\n${plots('a', 'b', 'c', 'd')}`))
      write(`arrays-${n}`, script(`f(tf) => request.security_lower_tf(${OWN}, tf, [close, bar_index], ignore_invalid_timeframe = true)\n[a, b] = f("${f}")\n[c, d] = f("15")\nplot(na(a) ? -1 : a.size())\nif not na(b)\n    log.info(str.tostring(b))\nplot(c.size() + d.size())`))
      write(`builtin-${n}`, script(`f(tf) => request.security(${OWN}, tf, ta.macd(close, 3, 5, 2))\n[a, b, c] = f("${f}")\n${plots('a', 'b', 'c')}\n[p, q, r] = request.security(${OWN}, "${f}", ta.bb(close, 4, 2), barmerge.gaps_on)\nplot(p + q + r)`))
      write(`builtinarrays-${n}`, script(`[a, b, c] = request.security_lower_tf(${OWN}, "${f}", ta.macd(close, 3, 5, 2), ignore_invalid_timeframe = true)\nplot(na(a) ? -1 : a.size())\nplot(na(b) ? -1 : b.size() > 0 ? b.last() : na)`))
    }
    const checked = bar => `f(x) =>\n    a = array.from(1.0, 2.0)\n    a.get(bar_index > ${bar} ? 5 : 1) + x\ny = f(close)`
    for (const n of [1, 3, 50]) {
      write(`own-${n}`, script(`${checked(99)}\na = request.security_lower_tf(${OWN}, timeframe.period, close, calc_bars_count = ${n})\n[b, c] = request.security_lower_tf(${OWN}, timeframe.period, [open, time], calc_bars_count = ${n})\n${plots('a.size()', 'a.size() > 0 ? a.first() : na', 'y', 'b.size() + c.size()')}`))
      write(`ownerror-${n}`, script(`${checked(5)}\na = request.security_lower_tf(${OWN}, timeframe.period, close, calc_bars_count = ${n})\n${plots('a.size()', 'y')}`))
      write(`ownfunction-${n}`, script(`g(x) =>\n    a = request.security_lower_tf(${OWN}, timeframe.period, close, calc_bars_count = ${n})\n    a.size() + x\n${plots('g(1)', 'g(2)', `request.security(${OWN}, "60", g(3))`, `request.security(${OWN}, "1W", g(3))`)}`))
      write(`owndeclared-${n}`, script(`g(x) =>\n    a = request.security_lower_tf(${OWN}, timeframe.period, close)\n    a.size() + x\n${plots('g(1)', `request.security(${OWN}, "60", g(3))`)}`, `, calc_bars_count = ${n + 2}`))
    }
    write('field', script(`type T\n    float symbol\n    int gaps\na = request.security(${OWN}, "60", T.new(close, bar_index))\nplot(na(a) ? na : a.symbol)\nb = request.security_lower_tf(${OWN}, "60", T.new(close, bar_index))\nplot(b.size() > 0 ? b.last().gaps : na)`))
    write('fieldtext', script(`type T\n    string timeframe\n    string symbol\na = request.security(${OWN}, "60", T.new("7X", "={"))\nplot(na(a) ? na : str.length(a.timeframe))`))
    write('fieldnested', script(`type T\n    float symbol\n    int gaps\nf() => request.security(${OWN}, "60", T.new(close, bar_index))\ng() =>\n    x = f()\n    na(x) ? na : x.symbol\nplot(request.security("TWSE:2317", "1D", g()))\nplot(g())`))
    for (const [k, rest] of Object.entries({gaps: 'input.string("on")', lookahead: 'lookahead = bar_index > 3 ? "x" : barmerge.lookahead_on', other: 'barmerge.lookahead_on'})) write(`wrong-${k}`, script(`plot(request.security(${OWN}, "60", close, ${rest}))`))
    write('wrong-timeframe', script(`plot(request.security(${OWN}, "7X", close, barmerge.lookahead_on))`))
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m3d.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
let count = 0
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) family((file, text) => { writeFileSync(path.join(directory, `${name}-${file}.pine`), text); count++ })
console.log(count + ' scripts')
