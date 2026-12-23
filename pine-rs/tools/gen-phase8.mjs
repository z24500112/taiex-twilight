// SPDX-License-Identifier: AGPL-3.0-only
//
// A grammar-based generator of M2 phase-8 scripts (DESIGN.md §3 phase 8):
// front-end parity. Part of the scripts start with the body of a
// gen-phase7.mjs script (every feature of phases 1–7), then come the
// phase-8 statements:
//   - `indicator()` with every argument, a positional prefix and named ones
//     in any order, constants and constant expressions, now and then a value
//     of the wrong type or a wrong name;
//   - every `input.*` and `input()` with constant, computed and (deliberately)
//     wrong arguments, `active`, options, enums, at the top level, in
//     functions and in lazy operands;
//   - the calendar (`dayofmonth`, `hour(time, zone)`, `timestamp()` in all its
//     forms, `time_tradingday`), `timeframe.*`, `syminfo.*`, `session.*`,
//     `chart.*`, `log.*`, `max_bars_back()`;
//   - `plot()` with all its options, titles that are not literals, display
//     sums;
//   - functions declared several times (overloads), qualified parameters and
//     methods on several types;
//   - what earlier phases refused: `for … in` over any expression, as a
//     value and with writes to its array, functions passing on a tuple,
//     named arguments of the built-ins, `barcolor`, gradient fills,
//     `ta.pivot_point_levels`, seeded `math.random`, `once` with a
//     condition, variables and parameters named like built-ins, the history
//     of `barstate.*`/`syminfo.*`;
//   - about a third of the scripts hold one statement TradingView's type
//     checker refuses (or may refuse): both engines must give the same text
//     with the same position.
//
//   import {generateScript} from './gen-phase8.mjs'
//   node pine-rs/tools/gen-phase8.mjs [seed] [count]     print scripts
//   node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase8.mjs --trace ...

import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as phase7} from './gen-phase7.mjs'

/** A statement for the type checker to refuse; `v`: a fresh name. */
export function wrongStatement({pick, value, v, overloaded = []}) {
  const lines = pick([
    () => [`${v} = ta.sma("a", 3)`], () => [`${v} = ta.sma(close, "3")`], () => [`${v} = ta.sma(close > open, 3)`],
    () => [`if ${value(pick(['float', 'int', 'string', 'color']))}`, '    log.info("x")'],
    () => [`${v} = ${value(pick(['float', 'int', 'string']))} ? 1 : 2`],
    () => [`bool ${v} = na`],
    () => [`bool ${v} = ${value(pick(['float', 'string']))}`],
    () => [`int ${v} = ${pick(['1.5', '"a"', 'close', 'true'])}`],
    () => [`string ${v} = ${value(pick(['float', 'bool']))}`],
    () => [`color ${v} = ${pick(['1', '"red"', 'close'])}`],
    () => [`${v} = 1`, `${v} := ${value(pick(['string', 'float', 'bool', 'color']))}`],
    () => [`${v} = "a"`, `${v} := ${value(pick(['float', 'bool']))}`],
    () => [`${v} = ${value('bool')} and ${value(pick(['float', 'int', 'string']))}`],
    () => [`${v} = not ${value(pick(['float', 'string']))}`],
    () => [`${v} = ${value('string')} ${pick(['-', '*', '>', '/'])} ${value(pick(['string', 'float']))}`],
    () => [`${v} = ${value('bool')} + ${value('int')}`],
    () => [`${v} = ${value('color')} == ${value('float')}`],
    () => [`${v} = -${value(pick(['string', 'bool', 'color']))}`],
    () => [`${v} = input.int(${pick(['1.5', '"a"', 'bar_index', 'close', 'na'])})`],
    () => [`${v} = input.float(5, minval = 10)`],
    () => [`${v} = input.int(5, maxval = ${pick(['1', '"a"', '2.5'])})`],
    () => [`${v} = input.string("a", options = ["b", "c"])`],
    () => [`${v} = input.bool(${pick(['1', '"true"', 'close > open'])})`],
    () => [`${v} = input.source(${pick(['close + 1', '5', '"close"', 'ta.sma(close, 3)'])})`],
    () => [`${v} = input.color(${pick(['"red"', '5', 'close > open ? color.red : color.blue'])})`],
    () => [`${v} = input.int(5, title = ${pick(['5', 'close', 'str.tostring(close)', 'syminfo.ticker'])})`],
    () => [`${v} = input.int(5, nothing = 1)`],
    () => [`${v} = input.int()`],
    () => [`${v} = input.timeframe("bad")`],
    () => [`${v} = input.session(${pick(['"0900"', '"9:00-13:00"', '5'])})`],
    () => [`${v} = input(${pick(['na', 'bar_index', 'close + 1', 'str.tostring(close)', 'close > open'])})`],
    () => [`${v} = input.time(${pick(['"2020-01-01"', 'time', '1.5'])})`],
    () => [`plot(${value(pick(['string', 'bool', 'color']))})`],
    () => [`plot(close, ${pick(['5', 'str.tostring(close)', 'color.red', 'syminfo.ticker'])})`],
    () => [`plot(close, color = ${pick(['"red"', '5', 'close > open'])})`],
    () => [`plot(close, linewidth = ${pick(['1.5', 'bar_index', '"2"', '0', '-1'])})`],
    () => [`plot(close, style = ${pick(['5', '"line"', 'close > open ? plot.style_line : plot.style_area', 'shape.flag'])})`],
    () => [`plot(close, display = ${pick(['5', '"all"', 'close > open ? display.all : display.none', 'display.all + 1'])})`],
    () => [`plot(close, nothing = 5)`],
    () => [`plot()`],
    () => [`plot(close, offset = ${pick(['1.5', 'bar_index', '"1"'])})`],
    () => [`plot(close, precision = ${pick(['17', '1.5', '-1'])})`],
    () => [`plot(close, show_last = ${pick(['bar_index', '1.5'])})`],
    () => [`${v} = timestamp(${pick(['2020', '"x"', '2020, 1', 'close, 1, 1', '"UTC", 2020', 'true'])})`],
    () => [`${v} = hour(${pick(['"a"', 'true', 'close', 'time, 5'])})`],
    () => [`${v} = timeframe.change(${pick(['5', '"x"', 'close', 'true'])})`],
    () => [`${v} = timeframe.in_seconds(${pick(['5', '"x"', 'true', '"D" + str.tostring(bar_index)'])})`],
    () => [`log.info(${pick(['close', 'true', 'color.red', '5'])})`],
    () => ['log.info()'],
    () => [`${v} = str.format(${pick(['"{0"', '"{a}", 1', '5, 1', '"{0}"'])})`],
    () => [`${v} = str.tostring(${pick(['color.red', 'close, 5', 'close, "x{"', 'display.all'])})`],
    () => [`${v} = color.new(${pick(['5, 10', 'color.red, "a"', '"red", 10', 'color.red'])})`],
    () => [`${v} = color.rgb(${pick(['1, 2', '"a", 1, 1', '1, 2, 3, true'])})`],
    () => [`${v} = math.max(${pick(['"a", 1', 'true, 1', '1', 'color.red, 2'])})`],
    () => [`${v} = nz(${pick(['true', 'color.red, 1', '"a", 1', 'close, "a"'])})`],
    () => [`${v} = na(${pick(['true', 'close > open'])})`],
    () => [`${v} = nothere + 1`],
    () => [`${v} = ta.nothere(close, 1)`],
    () => [`${v} = close.foo`],
    () => [`${v} = nothere(1)`],
    () => [`${v} = syminfo.nothere`],
    () => [`nothere := 1`],
    () => [`${v} = ${v} + 1`],
    () => [`${v} = 1`, `${v} = 2`],
    () => [`const int ${v} = ${pick(['bar_index', '3', '1.5'])}`],
    () => [`simple float ${v} = close`],
    () => [`${v} = close[-1]`],
    () => [`${v} = close["a"]`],
    () => [`${v} = close[1.5]`],
    () => [`for i = 0 to "3"`, '    log.info("x")'],
    () => [`for i = 0 to 3 by 0`, '    log.info("x")'],
    () => [`while ${value(pick(['float', 'string']))}`, '    break'],
    () => [`${v} = switch`, `    ${value(pick(['float', 'string']))} => 1`, '    => 2'],
    () => [`${v} = switch ${value('int')}`, '    "a" => 1', '    => 2'],
    () => [`${v} = array.new<int>(3, "a")`],
    () => [`${v} = array.from(1, "a")`],
    () => [`${v} = array.new<float>(3, 1)`, `array.push(${v}, "a")`],
    () => [`${v} = matrix.new<int>(1, 1, "a")`],
    () => [`plotshape(${value(pick(['string', 'color']))})`],
    () => [`plotshape(close > open, style = ${pick(['5', '"flag"', 'plot.style_line'])})`],
    () => [`plotshape(true, location = ${pick(['5', 'shape.flag', '"top"'])})`],
    () => [`bgcolor(${pick(['5', '"red"', 'close > open'])})`],
    () => [`hline(${pick(['close', '"a"', 'true'])})`],
    () => [`alertcondition(${pick(['5', 'close', '"a"', 'close > open, 5', 'close > open, "a", str.tostring(close)'])})`],
    () => [`label.new(${pick(['"a", close', 'bar_index, close, 5', 'bar_index, close, "a", style = 5', 'bar_index, close, color = "red"', 'bar_index'])})`],
    () => [`${v} = label.new(bar_index, close)`, `${v}.set_text(${pick(['5', 'close', 'true'])})`],
    () => [`${v}(int x) => x`, `${v}b = ${v}(${pick(['"a"', '1.5', 'close', 'true', '1, 2', ''])})`],
    () => [`${v}(string x, int k = 2) => x`, `${v}b = ${v}(${pick(['5', '"a", "b"', '"a", k = 1.5', '"a", z = 1'])})`],
    () => {
      if (!overloaded.length) return [`${v} = ${pick(['1', '"a"'])} + color.red`]
      const [f, set] = pick(overloaded)
      const other = {color: 'color.red', bool: 'close > open', string: '"a"', float: 'close'}
      const missing = Object.keys(other).filter(t => !set.some(s => s[0] === t)).map(t => other[t])
      return [`${v} = ${f}(${pick(['1, 2, 3', ...missing])})`]
    },
    () => [`max_bars_back(${pick(['5, 10', 'close, close', 'close, -1', 'close, 5001'])})`],
    () => [`max_bars_back(close)`],
    () => [`[a${v}, b${v}] = ${pick(['close', 'ta.macd(close, 3, 5, 2)', '[1, 2, 3]', 'ta.bb(close, 3, 2)'])}`],
    () => [`import a/b/1`],
    () => [`${v} = 1 +`],
    () => [`type T${v}`, '    int a = "x"', `${v} = T${v}.new()`],
    () => [`type T${v}`, '    int a', `${v} = T${v}.new(${pick(['"a"', '1.5', '1, 2', 'b = 1'])})`],
  ])()
  return lines
}

export function generateScript(r, index = 0) {
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const int = n => Math.floor(r() * n)
  let serial = 1
  const fresh = prefix => `${prefix}${serial++}`
  const out = []
  const plotted = []

  // ---- the declaration
  const DECL = ['title', 'shorttitle', 'overlay', 'format', 'precision', 'scale', 'max_bars_back', 'timeframe', 'timeframe_gaps',
    'explicit_plot_zorder', 'max_lines_count', 'max_labels_count', 'max_boxes_count', 'calc_bars_count', 'max_polylines_count',
    'dynamic_requests', 'behind_chart']
  const boolText = () => pick(['true', 'false', 'true', 'not true', '1 > 2'])
  function declValue(name) {
    switch (name) {
      case 'title': return pick([`"G8_${index}"`, `"G8" + "_${index}"`, '""', '"  "', '"中文"'])
      case 'shorttitle': return pick(['"g8"', '"g" + "8"', '""'])
      case 'overlay': case 'timeframe_gaps': case 'explicit_plot_zorder': case 'dynamic_requests': case 'behind_chart': return boolText()
      case 'format': return pick(['format.price', 'format.volume', 'format.percent', 'format.inherit', 'format.mintick'])
      case 'precision': return pick(['0', '2', '4', '16', '1 + 1', '8'])
      case 'scale': return pick(['scale.right', 'scale.left', 'scale.none'])
      case 'max_bars_back': return pick(['0', '10', '500', '5000', '100 * 2'])
      case 'timeframe': return pick(['""', '"1D"', '"D"'])
      case 'max_lines_count': case 'max_labels_count': case 'max_boxes_count': return pick(['1', '5', '50', '500', '10 * 3'])
      case 'max_polylines_count': return pick(['1', '50', '100'])
      case 'calc_bars_count': return pick(['0', '10', '100', '333', '100000', '50 + 7'])
    }
  }
  // With `timeframe` the script may draw nothing but plots.
  const framed = chance(0.06)
  const wrongDecl = [['precision', '17'], ['precision', '-1'], ['precision', '1.5'], ['max_labels_count', '501'], ['max_labels_count', '0'],
    ['max_lines_count', '"5"'], ['overlay', '1'], ['overlay', '"true"'], ['title', '5'], ['title', 'na'], ['format', '"price"'],
    ['scale', '"right"'], ['max_bars_back', '5001'], ['max_bars_back', '-1'], ['calc_bars_count', '-5'], ['calc_bars_count', '1.5'],
    ['timeframe', '"bad"'], ['timeframe', '5'], ['shorttitle', 'close'], ['overlay', 'close > open'], ['nothing', '1'],
    ['max_polylines_count', '101'], ['precision', 'bar_index'], ['timeframe_gaps', '"x"'], ['title', 'str.tostring(1)'],
    ['behind_chart', '3'], ['dynamic_requests', 'na']]
  function declaration() {
    const args = []
    const positional = chance(0.15) ? 0 : chance(0.6) || framed ? 1 : 1 + int(6)
    for (let i = 0; i < positional; i++) args.push(declValue(DECL[i]))
    const rest = DECL.slice(positional).filter(n => n === 'timeframe' ? framed : n === 'timeframe_gaps' ? framed && chance(0.3)
      : n === 'behind_chart' ? chance(0.02) : chance(0.13))
    if (positional === 0 && chance(0.9)) rest.unshift('title')
    if (chance(0.3)) rest.reverse()
    for (const n of new Set(rest)) args.push(`${n} = ${declValue(n)}`)
    if (chance(0.05)) { const [n, v] = pick(wrongDecl); args.push(`${n} = ${v}`) }
    return `indicator(${args.join(', ')})`
  }

  // ---- values by type
  const of = {
    int: ['bar_index', '3', 'bar_index % 5', 'dayofmonth', 'hour', 'month', 'last_bar_index - bar_index', 'dayofweek', 'int(close)', 'time'],
    float: ['close', 'open', 'hl2', 'close - open', 'high[1]', 'ta.sma(close, 5)', 'na', '1.5', 'volume / 1000', 'math.abs(close - open)'],
    bool: ['close > open', 'true', 'false', 'bar_index % 3 == 0', 'timeframe.isdaily', 'session.isfirstbar', 'barstate.islast',
      'dayofweek == dayofweek.monday', 'not timeframe.isintraday', 'na(close[1])', 'syminfo.type == "stock"'],
    string: ['"a"', '"b" + "c"', 'syminfo.ticker', 'timeframe.period', 'str.tostring(close)', '""', 'syminfo.currency', 'syminfo.type',
      'syminfo.session', 'str.tostring(dayofmonth)', '"中"'],
    color: ['color.red', '#11223344', 'color.new(color.blue, 40)', 'chart.fg_color', 'close > open ? color.lime : color.maroon', 'na',
      'color.rgb(1, 2, 3, 50.5)', 'chart.bg_color'],
  }
  const value = t => pick(of[t])
  // Uses a value so that it shows in the outputs.
  function use(t, name) {
    switch (t) {
      case 'int': case 'float': plotted.push(name); break
      case 'bool': plotted.push(`${name} ? 1 : 0`); break
      case 'string': out.push(framed ? `log.info(${name})` : `label.new(bar_index, close, str.tostring(${name}))`); break
      case 'color': plotted.push(`close, color = ${name}`); break
    }
  }

  // ---- inputs
  const common = () => {
    const a = []
    if (chance(0.3)) a.push(`tooltip = ${pick(['"tip"', '"a\\nb"', '""', '"t" + "ip"'])}`)
    if (chance(0.3)) a.push(`group = ${pick(['"G1"', '"G2"', 'grp', '"G" + "3"'])}`)
    if (chance(0.25)) a.push(`inline = ${pick(['"i1"', '"i2"'])}`)
    if (chance(0.15)) a.push(`confirm = ${pick(['true', 'false'])}`)
    if (chance(0.2)) a.push(`display = ${pick(['display.all', 'display.none', 'display.data_window', 'display.all - display.status_line', 'display.status_line + display.pane'])}`)
    if (chance(0.15)) a.push(`active = ${pick(['true', 'false', 'flag', 'not flag', '1 < 2'])}`)
    if (chance(0.3)) a.reverse()
    return a
  }
  const title = () => pick(['"Length"', '"L" + "en"', '"Src"', '""', '"長度"', 'ttl'])
  const none = () => []
  const INPUTS = {
    int: () => [pick(['14', '-3', '1', '7 * 2', 'clen', '5']), 'int', () => {
      const a = []
      if (chance(0.3)) a.push(`minval = ${pick(['-10', '0', '-5'])}`)
      if (chance(0.3)) a.push(`maxval = ${pick(['100', '50 * 2'])}`)
      if (chance(0.2)) a.push(`step = ${pick(['1', '5'])}`)
      return a
    }],
    float: () => [pick(['1.5', '2', '-0.25', '1.0 / 3', '0.0', '1e-3']), 'float', () => {
      const a = []
      if (chance(0.3)) a.push('minval = -10')
      if (chance(0.3)) a.push('maxval = 100.5')
      if (chance(0.3)) a.push('step = 0.1')
      return a
    }],
    bool: () => [pick(['true', 'false', 'not true', '1 > 2']), 'bool', none],
    string: () => chance(0.4)
      ? [pick(['"a"', '"b"']), 'string', () => ['options = ["a", "b", "c d"]']]
      : [pick(['"text"', '""', '"x" + "y"', '"color.red"', '"close"']), 'string', none],
    color: () => [pick(['color.red', '#aabbcc', '#AABBCC80', 'color.new(color.blue, 70)', 'color.rgb(1, 2, 3)', 'color.new(#112233, 33.3)',
      'color.rgb(9, 8, 7, 12.5)']), 'color', none],
    source: () => [pick(['close', 'open', 'hlc3', 'hl2', 'volume', 'ohlc4']), 'float', none],
    timeframe: () => [pick(['"D"', '""', '"60"', '"1W"']), 'string', () => chance(0.3) ? ['options = ["D", "", "60", "1W"]'] : []],
    session: () => [pick(['"0900-1330"', '"0900-1200:23456"', '"24x7"']), 'string', none],
    symbol: () => [pick(['"TWSE:2330"', '""', '"TPEX:6488"']), 'string', none],
    time: () => [pick(['timestamp("2024-01-01")', 'timestamp("01 Jan 2024 09:00 +0800")', '1704067200000', ...chance(0.1) ? ['timestamp(2024, 1, 1)', 'timestamp("UTC", 2024, 1, 1, 0, 0)'] : []]), 'int', none],
    price: () => [pick(['10.5', '100', '0.0']), 'float', none],
    text_area: () => [pick(['"memo"', '"a\\nb"', '""']), 'string', none],
    '': () => [...pick([['5', 'int'], ['2.5', 'float'], ['true', 'bool'], ['"s"', 'string'], ['close', 'float'], ['color.teal', 'color'],
      ['high', 'float'], ['hl2', 'float']]), none],
  }
  function inputCall(kind = pick(Object.keys(INPUTS))) {
    const [defval, type, extra] = INPUTS[kind]()
    const args = [chance(0.1) ? `defval = ${defval}` : defval]
    if (chance(0.75)) args.push(chance(0.7) && !args[0].startsWith('defval') ? title() : `title = ${title()}`)
    let named = [...extra(), ...common()]
    if (kind === 'text_area' && !chance(0.05)) named = named.filter(a => !a.startsWith('inline'))
    if (kind === '') named = named.filter(a => !a.startsWith('confirm'))
    args.push(...named)
    return [`${kind ? 'input.' + kind : 'input'}(${args.join(', ')})`, type]
  }
  const inputVars = []
  const QUALIFIED = {int: ['int ', 'input int ', 'simple int '], float: ['float ', 'series float '], bool: ['bool '], string: ['string ', 'simple string '], color: ['color ']}
  function input() {
    const [call, type] = inputCall()
    const name = fresh('in')
    const k = r()
    if (k < 0.75) out.push(`${chance(0.25) ? pick(QUALIFIED[type]) : ''}${name} = ${call}`)
    else if (k < 0.85) out.push(`${name} = ${value('bool')} ? ${call} : ${type === 'string' ? '"z"' : type === 'bool' ? 'false' : 'na'}`)
    else {
      const f = fresh('fi')
      out.push(`${f}() => ${call}`)
      out.push(`${name} = ${f}()`)
    }
    if (k < 0.75) inputVars.push([name, type])
    use(type, name)
    if (type === 'int' && chance(0.3)) plotted.push(`ta.sma(close, math.max(1, ${name}))`)
    if (type === 'float' && chance(0.3)) plotted.push(`ta.ema(${name}, 4)`, `${name}[1]`)
  }

  // ---- the calendar and the chart
  const DATE = ['year', 'month', 'weekofyear', 'dayofmonth', 'dayofweek', 'hour', 'minute', 'second']
  const zone = () => pick(['"UTC"', '"Asia/Taipei"', '"UTC+5"', '"GMT-3:30"', 'syminfo.timezone', '""'])
  const timeExpr = () => pick(['time', 'time_close', 'time[1]', 'time + 86400000', 'time - 1000 * 3600 * 24 * 40', 'na', 'time_tradingday',
    'timestamp("2020-02-29")'])
  function stamp() {
    const k = r()
    if (k < 0.35) return `timestamp(${pick(['"2020-01-01"', '"2020-01-01 09:30"', '"2020-01-01T09:30:00"', '"01 Jan 2020"',
      '"20 Feb 2020 00:00 +0300"', '"2020-01-01T09:30:00+08:00"', '"Feb 01 2020 22:10:05"', '"2020-13-01"', '"2011-12-13"'])})`
    const parts = [pick(['2020', 'year', '1999', 'year - 1', '1960', '1890']), pick(['1', 'month', '12', 'month - 1', '14', '0']),
      pick(['1', 'dayofmonth', '31', '0', 'dayofmonth + 7'])]
    if (chance(0.7)) parts.push(pick(['9', 'hour', '0', '25', '-1']), pick(['0', '30', 'minute']))
    if (parts.length === 5 && chance(0.4)) parts.push(pick(['0', '15', 'second']))
    if (chance(0.35)) parts.unshift(pick(['"UTC"', '"GMT+8"', '"UTC+0530"', '"Asia/Taipei"', 'syminfo.timezone', '"GMT-11"']))
    return `timestamp(${parts.join(', ')})`
  }
  function calendar() {
    const name = fresh('ca')
    const d = pick(DATE)
    out.push(`${name} = ${pick([
      `${d}`, `${d}[1]`, `${d}(${timeExpr()})`, `${d}(${timeExpr()}, ${zone()})`, `${d}()`, stamp(), stamp(), `ta.change(${d})`,
      `${d} == ${d}[1] ? 0 : 1`, `nz(${d}[2], ${d})`, `math.max(${d}, 3)`, `time_tradingday`, `ta.change(time_tradingday)`,
      `ta.valuewhen(close > open, time, 1)`, `ta.barssince(${d} != ${d}[1])`, `(${d} + 1)[1]`, `time - time[1]`, `ta.sma(${d}, 3)`,
      `close[${d} % 4]`, `ta.highest(time, 4)`, `last_bar_time - time`, `${d}(${stamp()}, ${zone()})`,
    ])}`)
    plotted.push(name)
    if (chance(0.2)) out.push(`if ${d} ${pick(['==', '>', '!='])} ${pick(['1', '15', `${d}[1]`])}`, `    ${name} := ${pick(['0', `${name} + 1`])}`)
  }
  const TF = ['"D"', '"W"', '"M"', '"2D"', '"60"', '"3M"', '"1W"', 'timeframe.period', '""', '"240"', '"12M"', '"2W"']
  function chart() {
    const k = int(9)
    const name = fresh('ch')
    if (k < 3) { out.push(`${name} = timeframe.change(${pick(TF)})`); use('bool', name) }
    else if (k === 3) { out.push(`${name} = timeframe.in_seconds(${pick([...TF, ''])})`); use('int', name) }
    else if (k === 4) {
      out.push(`${name} = timeframe.from_seconds(${pick(['60', '3600', '86400', '604800', '2628003', '90', '1', '86400 * 5', 'bar_index * 7000', '31536000'])})`)
      use('string', name)
    } else if (k === 5) {
      out.push(`${name} = ${pick(['timeframe.multiplier', 'timeframe.isdwm ? 1 : 2', 'timeframe.isminutes ? 1 : 2', 'syminfo.mintick', 'syminfo.pointvalue * 2',
        'syminfo.minmove / syminfo.pricescale', 'nz(syminfo.employees)', 'nz(syminfo.target_price_average, -1)'])}`)
      plotted.push(name)
    } else if (k === 6) {
      out.push(`${name} = ${pick(['syminfo.tickerid', 'syminfo.prefix', 'syminfo.root', 'syminfo.description', 'syminfo.timezone', 'syminfo.volumetype',
        'syminfo.country', 'timeframe.main_period', 'syminfo.main_tickerid', 'str.format("{0} {1}", syminfo.ticker, timeframe.period)',
        'str.tostring(syminfo.mintick)', 'currency.TWD', 'syminfo.basecurrency', 'syminfo.sector'])}`)
      use('string', name)
    } else if (k === 7) {
      out.push(`${name} = ${pick(['chart.is_standard', 'chart.is_renko', 'session.ismarket', 'session.ispremarket', 'session.isfirstbar_regular',
        'session.islastbar', 'timeframe.isticks', 'timeframe.isseconds', 'timeframe.isweekly'])}`)
      use('bool', name)
    } else out.push(`max_bars_back(${pick(['close', 'time', 'close'])}, ${pick(['10', '100', '5000'])})`)
  }

  // ---- logs
  function log() {
    const level = pick(['info', 'warning', 'error', 'info'])
    const call = pick([`log.${level}(${value('string')})`, `log.${level}("v {0} {1}", ${value('float')}, ${value('int')})`,
      `log.${level}("{0,number,#.##} {1}", close, ${pick([value('bool'), value('string')])})`, `log.${level}(str.format("{0}", close))`, `log.${level}("plain")`])
    const k = r()
    if (k < 0.5) out.push(`if ${pick(['barstate.islast', 'bar_index < 3', 'bar_index % 100 == 0'])}`, `    ${call}`)
    else if (k < 0.8) {
      const f = fresh('fl')
      out.push(`${f}(x) =>`, `    log.${level}("f {0}", x)`, '    x * 2')
      const v = fresh('lv')
      out.push(`${v} = bar_index > ${pick(['395', '-1', '10'])} ? ${f}(${value('float')}) : 0`)
      plotted.push(v)
    } else out.push(call)
  }

  // ---- plots
  function plotOptions() {
    const args = [value(pick(['float', 'int', 'float']))]
    const PLOT = {
      title: () => pick(['"p"', '"p" + "q"', 'ttl', '""', '"p"', 'str.tostring(1)']),
      color: () => value('color'),
      linewidth: () => pick(['1', '3', '1 + 1', 'clen']),
      style: () => `plot.style_${pick(['line', 'linebr', 'stepline', 'stepline_diamond', 'steplinebr', 'histogram', 'cross', 'area', 'areabr', 'columns', 'circles'])}`,
      trackprice: () => pick(['true', 'false']),
      histbase: () => pick(['0', '50.5', '-10', 'clen']),
      offset: () => pick(['0', '-1', '-2', '-3', '-clen', '-30', ...chance(0.1) ? ['1', 'clen', '30'] : []]),
      join: () => pick(['true', 'false']),
      editable: () => pick(['true', 'false']),
      show_last: () => pick(['1', '20', 'clen', '1000']),
      display: () => pick(['display.all', 'display.none', 'display.pane', 'display.all - display.pane', 'display.pane + display.data_window', 'dsp']),
      format: () => pick(['format.price', 'format.percent', 'format.volume']),
      precision: () => pick(['0', '3', '1 + 1']),
      force_overlay: () => pick(['true', 'false']),
      linestyle: () => `plot.linestyle_${pick(['solid', 'dashed', 'dotted'])}`,
    }
    const names = Object.keys(PLOT)
    const positional = int(4)
    for (let i = 0; i < positional; i++) args.push(PLOT[names[i]]())
    for (const n of names.slice(positional)) if (chance(0.18)) args.push(`${n} = ${PLOT[n]()}`)
    return `plot(${args.join(', ')})`
  }

  // ---- overloads, qualifiers, methods
  const overloaded = []
  function overloads() {
    const f = fresh('fo')
    const kinds = [['int', 'x + 1', 'int'], ['float', 'x * 2.5', 'float'], ['string', 'x + "!"', 'string'], ['bool', 'x ? 10 : 20', 'int'],
      ['color', 'color.new(x, 50)', 'color'], ['array<float>', 'array.size(x)', 'int'], ['array<int>', 'array.size(x) * 10', 'int']]
    const set = kinds.filter(() => chance(0.45)).slice(0, 4)
    if (set.length < 2) set.splice(0, set.length, kinds[0], kinds[2])
    if (chance(0.3)) set.reverse()
    const method = chance(0.3)
    const lines = []
    for (const [t, body] of set) {
      const q = chance(0.15) && !t.startsWith('array') ? pick(['series ', 'simple ', 'const ']) : ''
      if (chance(0.4)) lines.push(`${method ? 'method ' : ''}${f}(${q}${t} x) => ${body}`)
      else lines.push(`${method ? 'method ' : ''}${f}(${q}${t} x) =>`, `    y = ${body}`, '    y')
    }
    // A second form with another number of parameters.
    if (chance(0.3)) lines.push(`${method ? 'method ' : ''}${f}(${set[0][0]} x, int k) => k * 3`)
    out.push(...lines)
    const calls = 1 + int(3)
    // A value the checker cannot type leaves the call undecided: rarely.
    const typed = t => { const v = value(t); return /^na$|session|chart\.|volume|last_bar/.test(v) && !chance(0.05) ? LITERAL[t] : v }
    const LITERAL = {int: '3', float: '1.5', string: '"q"', bool: 'true', color: 'color.red'}
    for (let c = 0; c < calls; c++) {
      const [t, , result] = pick(set)
      const arg = t.startsWith('array') ? (t === 'array<int>' ? 'array.new<int>(3, 1)' : 'array.new<float>(2, 1.5)') : pick([typed(t), LITERAL[t]])
      const v = fresh('ov')
      const named = /^[a-z_]\w*$/i.test(arg) && !['na', 'true', 'false'].includes(arg)
      out.push(`${v} = ${method && named ? `${arg}.${f}()` : `${f}(${arg})`}`)
      use(result, v)
    }
    overloaded.push([f, set])
  }
  function qualified() {
    const f = fresh('fq')
    const t = pick(['int', 'float', 'string', 'bool', 'color'])
    const q = pick(['series', 'simple', 'input', 'const', ''])
    out.push(`${f}(${q ? q + ' ' : ''}${t} x${chance(0.3) ? `, ${pick(['int', 'float'])} k = ${pick(['1', '2'])}` : ''}) => x`)
    const v = fresh('qv')
    const arg = q === 'const' ? {int: '3', float: '1.5', string: '"q"', bool: 'true', color: 'color.red'}[t]
      : q === 'input' || q === 'simple'
        ? pick([{int: 'clen', float: '1.5', string: 'syminfo.ticker', bool: 'timeframe.isdaily', color: 'color.red'}[t],
          ...inputVars.filter(i => i[1] === t).map(i => i[0])])
        : value(t)
    out.push(`${v} = ${f}(${arg})`)
    use(t, v)
  }

  // ---- what the earlier phases refused
  const plots = []
  function leftovers() {
    const v = fresh('le'), f = fresh('lf')
    const list = () => pick(['array.from(close, open, 1.5)', 'array.from(1.0, 2.0, 3.0)', 'array.new<float>(2, 1.5)', 'array.new_float(0)'])
    pick([
      () => { out.push(`${v} = 0.0`, `for ${pick(['x', '[i, x]'])} in ${list()}`, `    ${v} += x`); plotted.push(v) },
      () => { out.push(`${v} = for ${pick(['x', '[i, x]'])} in ${list()}`, `    ${pick(['x * 2', 'x + bar_index', 'x'])}`); plotted.push(v) },
      () => {
        const a = fresh('la')
        out.push(`${a} = ${list()}`, `${v} = 0`, `for ${pick(['x', '[i, x]'])} in ${a}`)
        out.push(...pick([[`    ${a}.push(x)`, `    if ${v} > 6`, '        break'], [`    ${a}.set(0, 5.0)`], [`    if x > 1`, `        array.set(${a}, 0, x)`], [`    if ${a}.size() < 6`, `        ${a}.push(x)`], [`    ${a}.pop()`]]), `    ${v} += 1`)
        plotted.push(v)
        if (chance(0.5)) plotted.push(`array.size(${a})`)
      },
      () => { out.push(`${v} = 0.0`, `${v} := ${pick([`for x in ${list()}`, 'for x = 0 to bar_index % 3', `while ${v} < 2`])}`, `    ${pick(['close * 2', '3.0'])}`, ...chance(0.5) ? [] : ['']); out.push(`${v}b = while ${pick(['false', 'close > 1e9'])}`, '    1.0'); if (out.at(-3) === '') out.splice(-3, 1); if (/while le/.test(out.at(-4))) { out.splice(-4, 4); return } plotted.push(v, `${v}b`) },
      () => {
        out.push(`${f}(x, n) => ${pick(['ta.kc(x, n, 1.5)', 'ta.bb(x, n, 2)', 'ta.macd(x, 2, n, 3)'])}`, `${f}g(x) =>`, `    y = x * 2`, `    ${f}(y, 4)`)
        out.push(`[${v}a, ${v}b, ${v}c] = ${pick([`${f}(close, 3)`, `${f}g(open)`])}`)
        plotted.push(`${v}a`, `${v}b`, `${v}c`)
      },
      () => { out.push(`[${v}a, ${v}b, ${v}c] = if ${value('bool')}`, '    ta.kc(close, 3, 1.5)', 'else', `    ${pick(['ta.bb(open, 3, 2)', '[1.0, 2.0, 3.0]'])}`); plotted.push(`${v}a`, `${v}c`) },
      () => { out.push(`${v} = ${pick(['color.new(transp = 30, color = color.red)', 'color.new(color = close > open ? color.red : color.blue, transp = 40)', 'color.rgb(blue = 3, red = 1, green = 2)', 'color.new(#112233, transp = 20.5)'])}`); use('color', v) },
      () => { out.push(`${v} = ${pick(['str.substring(end_pos = 2, source = syminfo.ticker, begin_pos = 0)', 'str.tostring(value = close, format = "#.#")', 'str.replace(syminfo.ticker, target = "2", replacement = "9")', 'str.format_time(format = "yyyy-MM-dd", time = time)'])}`); use('string', v) },
      () => { out.push(`${v} = ${pick(['math.round(precision = 1, number = close / 3)', 'nz(replacement = 5, source = close[2])', 'math.pow(exponent = 2, base = 3)', 'timeframe.in_seconds(timeframe = "2D")', 'hour(timezone = "UTC", time = time)', 'timestamp(year = 2020, day = 3, month = 2)', 'timestamp(timezone = "UTC+3", year = year, month = month, day = 1, hour = 2, minute = 3)', 'math.round_to_mintick(close / 7)', 'math.round_to_mintick(number = -open / 3)'])}`); plotted.push(v) },
      () => { plots.push(`barcolor(${pick(['color.red', 'close > open ? color.green : na', 'color.new(color.blue, 100)', 'chart.fg_color'])}${chance(0.4) ? `, show_last = ${pick(['3', '50'])}` : ''}${chance(0.3) ? ', title = "bars"' : ''}${chance(0.2) ? ', display = display.none' : ''})`) },
      () => {
        plots.push(`${v}a = plot(high)`, `${v}b = ${chance(0.8) ? 'plot(low)' : 'plot(low, force_overlay = true)'}`)
        plots.push(pick([`fill(${v}a, ${v}b, ${value('float')}, open, color.red, ${value('color')})`, `fill(${v}a, ${v}b, top_value = close, bottom_value = ${value('float')}, top_color = ${value('color')}, bottom_color = color.new(color.blue, 80)${chance(0.4) ? ', title = "grad"' : ''})`]))
      },
      () => { out.push(`${v} = ta.pivot_point_levels(${pick(['"Traditional"', '"Fibonacci"', '"Woodie"', '"Classic"', '"DM"', '"Camarilla"'])}, ${pick(['timeframe.change("W")', 'dayofmonth == 12', 'close > open'])}${chance(0.3) ? `, ${chance(0.9) ? 'false' : 'true'}` : ''})`); plotted.push(`array.get(${v}, ${pick(['0', '1', '4', '10'])})`) },
      () => { out.push(`${v} = ${pick(['math.random(0, 1, 42)', 'math.random(-5, 5, 7)', 'close > open ? math.random(1, 2, 3) : 0', 'math.random(seed = 9, min = 0, max = 10)'])}`); plotted.push(v) },
      () => { out.push(`var ${v} = 0`, `once ${value('bool')}`, `    ${v} := bar_index`); plotted.push(v) },
      () => {
        const name = pick(['line', 'size', 'position', 'close', 'high', 'volume', 'month', 'time', 'order', 'shape'])
        // A name of its own scope: a function's variable or parameter.
        if (chance(0.5)) out.push(`${f}(${name}) => ${name} * 2`, `${v} = ${f}(${value('float')})`)
        else if (chance(0.5)) out.push(`${f}(x) =>`, `    ${pick(['line', 'size', 'position', 'order'])} = x + 1`.replace('=', '='), `    x * 3`, `${v} = ${f}(${value('int')})`)
        else out.push(`${v} = ${value('float')}`)
        plotted.push(v)
      },
      () => { out.push(`${v} = ${pick(['barstate.isfirst[1] ? 1 : 0', 'session.isfirstbar[2] ? 1 : 0', 'nz(syminfo.mintick[1], 7)', 'barstate.islast[1] or close > open ? 1 : 0', 'ta.sma(syminfo.mintick[1], 2)'])}`); plotted.push(v) },
      () => { out.push(`${pick(['alert', 'alert'])}(${pick(['"up"', '"m" + str.tostring(close), alert.freq_all', 'message = "x", freq = alert.freq_once_per_bar'])})`) },
      () => { out.push(`type T${v}`, '    float a = 1', `${v} = matrix.new<T${v}>(2, 2, T${v}.new(${value('float')}))`); plotted.push(`matrix.rows(${v})`) },
      () => {
        if (framed) return
        const l = () => `label.new(bar_index, ${value('float')}, ${pick(['"a"', 'str.tostring(bar_index)'])})`
        out.push(pick([`var ${v} = array.new<label>()`, `var array<label> ${v} = array.new_label(0)`, `${v} = array.new_label(1)`]), `${pick([`${v}.push(${l()})`, `array.push(${v}, ${l()})`, `${v}.unshift(${l()})`])}`)
        if (chance(0.7)) out.push(`if ${v}.size() > ${pick(['1', '3'])}`, `    ${pick([`${v}.shift().delete()`, `label.delete(${v}.shift())`, `label.delete(array.pop(${v}))`])}`)
        if (chance(0.5)) out.push(`for ${pick(['l', '[i, l]'])} in ${v}`, `    ${pick(['l.set_x(bar_index)', 'label.set_text(l, "z")', 'l.set_color(color.red)', 'l.delete()'])}`)
        if (chance(0.4)) out.push(`${v}.get(${v}.size() - 1).set_text("last")`)
        if (chance(0.4)) { out.push(`${v}x = ${v}.${pick(['last()', 'first()', 'get(0)'])}`, `label.set_y(${v}x, 5)`); plotted.push(`na(${v}x) ? 1 : 0`) }
        plotted.push(`${v}.size()`)
      },
      // Methods of the script on collections, labels and values.
      () => {
        if (framed) return
        const m = `m${v}`, form = pick(['array', 'array', 'label', 'map', 'matrix', 'void'])
        if (form === 'array') {
          const T = pick(['float', 'float', 'int', 'string'])
          const x = () => T === 'string' ? value('string') : T === 'int' ? pick(['bar_index', '3', '-2']) : value('float')
          out.push(`method ${m}(array<${T}> a, int n${pick(['', ' = 3'])}) =>`, '    if a.size() > n', '        a.shift()', `    ${pick(['a.size()', 'a.get(0)', 'a.last()', 'a', '[a.size(), n]'])}`)
          out.push(pick([`var ${v} = array.new<${T}>()`, `var array<${T}> ${v} = array.new<${T}>(0)`, `${v} = array.from(${x()}, ${x()})`]), `${v}.push(${x()})`)
          const tuple = out.some(l => l === '    [a.size(), n]' ) && out[out.length - 3] === '    [a.size(), n]'
          if (tuple) out.push(`[${v}p, ${v}q] = ${v}.${m}(2)`)
          else out.push(pick([`${v}.${m}(2)`, `${v}r = ${v}.${m}(${pick(['2', '1 + 1'])})`, `for i = 0 to 1\n    ${v}.${m}(1)`]))
          plotted.push(`${v}.size()`)
        } else if (form === 'label') {
          out.push(`method ${m}(label l, float y) =>`, `    ${pick(['l.set_y(y)', 'label.set_y(l, y)', 'l.set_text(str.tostring(y))'])}`, `    ${pick(['l.get_y()', 'l.set_x(bar_index)', 'l', 'label.delete(l)', 'l.delete()'])}`)
          out.push(pick([`var ${v} = label.new(bar_index, 1, "m")`, `${v} = label.new(bar_index, 1, "m")`]), pick([`${v}.${m}(${value('float')})`, `if ${value('bool')}\n    ${v}.${m}(3)`]))
          plotted.push(`na(${v}) ? 1 : 0`)
        } else if (form === 'map') {
          out.push(`method ${m}(map<string, float> x) =>`, '    s = 0.0', '    for [k, y] in x', '        s += nz(y)', `    ${pick(['s', 'x.size()', 's / x.size()'])}`)
          out.push(`${pick(['', 'var '])}${v} = map.new<string, float>()`, `${v}.put(${value('string')}, ${value('float')})`, `${v}.put("a", 2)`)
          plotted.push(`${v}.${m}()`)
        } else if (form === 'matrix') {
          out.push(`method ${m}(matrix<float> x, int k) => x.get(k, 0) + x.${pick(['rows', 'columns', 'elements_count'])}()`)
          out.push(`${v} = matrix.new<float>(2, 2, ${value('float')})`)
          plotted.push(`${v}.${m}(${pick(['0', '1', 'bar_index % 2'])})`)
        } else {
          out.push(`${m}(label l, bool c) =>`, '    if c', `        ${pick(['l.set_x(bar_index)', 'label.set_x(l, bar_index)'])}`, '    else', `        ${pick(['l.set_text("q")', 'label.delete(l)', 'l.delete()'])}`)
          out.push(`var ${v} = label.new(bar_index, 1, "m")`, pick([`${m}(${v}, ${value('bool')})`, `${v}r = ${m}(${v}, ${value('bool')})`]))
          plotted.push(`na(${v}) ? 1 : 0`)
        }
      },
      // Errors inside overloads and specialisations (their frames).
      () => {
        if (framed) return
        const limit = pick(['1e9', '1e9', '30', '3'])
        out.push(`o${v}(int x) =>`, `    if x > ${limit}`, '        runtime.error("e" + str.tostring(x))', '    x', `o${v}(string x) => str.length(x)`)
        out.push(`s${v}(y) =>`, pick([`    o${v}(y)`, `    k = o${v}(y)\n    k + 1`]))
        plotted.push(pick([`o${v}(bar_index)`, `s${v}(bar_index)`, `s${v}("a") + s${v}(bar_index)`]))
        if (chance(0.4)) {
          const name = pick(['this', 'a'])
          out.push(`method w${v}(array<float> ${name}) =>`, `    ${name}.last()`)
          out.push(`${v} = array.from(${value('float')}, close)`, `${v}h = ${v}[1]`)
          plotted.push(pick([`bar_index > 0 ? ${v}h.w${v}() : 0`, `${v}h.w${v}()`]))
        }
      },
      // The history of a call that gives an object (T167).
      () => {
        if (framed) return
        const l = `label.new(bar_index, ${value('float')}, "h")`
        const n = pick(['1', '1', '2', '0'])
        const form = pick(['label', 'label', 'value', 'array', 'type'])
        if (form === 'label') out.push(pick([`label.delete(${l}[${n}])`, `${v} = ${l}[${n}]`]))
        else if (form === 'value') { out.push(`f${v}(bool c) =>`, '    if c', `        ${l}`, `${v} = f${v}(${value('bool')})[${n}]`, pick([`label.delete(${v})`, `label.set_y(${v}, 3)`])); plotted.push(`na(${v}) ? 1 : 0`) }
        else if (form === 'array') { out.push(`f${v}(float x) => array.from(x, 1.5)`, `${v} = f${v}(${value('float')})[${n}]`); plotted.push(`${v}.get(0)`) }
        else { out.push(`type T${v}`, '    float a = 1', `f${v}(float x) => T${v}.new(x)`, `${v} = f${v}(${value('float')})[${n}]`); plotted.push(`${v}.a`) }
      },
      // Functions that give a string, a colour or a collection from a branch.
      () => {
        if (framed) return
        const kind = pick(['string', 'string', 'color', 'color', 'map', 'matrix', 'array'])
        const f = `f${v}`
        const some = () => kind === 'string' ? pick(['"a"', '"b" + str.tostring(x)', '""', 'na', 'str.tostring(x, "#.##")'])
          : kind === 'color' ? pick(['color.new(color.red, 40)', 'color.rgb(1, 2, 3)', 'na', '#112233', 'color.from_gradient(x, 90, 110, color.red, color.blue)'])
          : kind === 'array' ? pick(['array.from(x, 1.5)', 'array.new<float>(2, x)'])
          : kind === 'map' ? 'map.new<string, float>()' : 'matrix.new<float>(1, 2, x)'
        const shape = pick(['if', 'ifs', 'switch', 'cases', 'var', 'loop'])
        if (kind === 'map' || kind === 'matrix' || kind === 'array' || shape === 'var') {
          out.push(`${f}(float x) =>`, `    ${pick(['', 'var '])}r = ${some()}`)
          if (kind === 'map') out.push('    r.put("a", x)')
          if (kind === 'string') out.push('    r := r + "z"')
          out.push('    r')
        } else if (shape === 'if') out.push(`${f}(float x) =>`, `    if x > ${pick(['100', 'open'])}`, `        ${some()}`, ...(chance(0.8) ? ['    else', `        ${some()}`] : []))
        else if (shape === 'ifs') out.push(`${f}(float x) =>`, '    if x > 101', `        ${some()}`, '    else if x > 99', `        ${some()}`, '    else', `        ${some()}`)
        else if (shape === 'switch') out.push(`${f}(float x) =>`, '    switch', `        x > 101 => ${some()}`, `        x > 99 => ${some()}`, `        => ${some()}`)
        else if (shape === 'cases') out.push(`${f}(float x) =>`, '    switch bar_index % 3', `        0 => ${some()}`, `        1 => ${some()}`, ...(chance(0.8) ? [`        => ${some()}`] : []))
        else out.push(`${f}(float x) =>`, `    ${kind === 'string' ? 'string' : 'color'} r = ${some()}`, '    for i = 0 to 1', `        r := ${some()}`, '    r')
        const call = `${f}(${value('float')})`
        if (chance(0.6)) out.push(`${v} = ${call}`)
        const got = chance(0.6) ? call : out[out.length - 1].startsWith(`${v} = `) ? v : call
        if (kind === 'string') { out.push(`log.info(${got} + "!")`); plotted.push(`${got} == "a" ? 1 : 0`) }
        else if (kind === 'color') { out.push(`bgcolor(${pick([got, `color.new(${got}, 30)`])})`); plotted.push(`na(${got}) ? 1 : 0`) }
        else plotted.push(kind === 'map' ? `${got}.get("a")` : kind === 'matrix' ? `${got}.get(0, 1)` : `${got}.sum()`)
      },
      () => { out.push(`bool ${v} = ${pick(['ta.change(close > open)', 'ta.change(bar_index % 2 == 0)'])}`); use('bool', v) },
      () => { out.push(`${v} = ta.valuewhen(${value('bool')}, ${value(pick(['bool', 'string', 'int']))}, ${pick(['0', '1'])})`, `log.info(str.tostring(${v}))`) },
    ])()
  }

  // ---- one statement the checker refuses (or may refuse)
  function wrong() {
    const v = fresh('wr')
    const lines = wrongStatement({pick, value, v, overloaded})
    out.push(...lines)
    // Used, so that dead-code removal does not hide a run-time error.
    if (chance(0.5) && lines.some(l => l.startsWith(v) || / wr\d+ = /.test(l))) plotted.push(v)
  }

  // ---- assembly
  let base = []
  if (!framed && chance(0.2)) base = phase7(r, index).split('\n').slice(2).filter(Boolean)
  out.push('const string ttl = "T"', 'const string grp = "GR"', 'const int clen = 3', 'bool flag = input.bool(true, "Flag")',
    'dsp = flag ? display.all : display.none')
  const statements = 3 + int(8)
  const steps = [[0.22, input], [0.36, calendar], [0.45, chart], [0.51, log], [0.6, () => out.push(plotOptions())], [0.68, overloads], [0.74, qualified], [1, leftovers]]
  const wrongAt = chance(0.34) ? int(statements) : -1
  for (let s = 0; s < statements; s++) {
    if (s === wrongAt) wrong()
    const k = r()
    steps.find(([p]) => k < p)[1]()
  }
  // A script draws 64 plots at most; the generator keeps below that.
  const tail = [...plots, ...plotted.slice(0, 40).map(v => `plot(${v})`)]
  if (!tail.length || chance(0.2)) tail.push('plot(close)')
  return ['//@version=6', declaration(), ...base, ...out, ...tail].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const seed = +(process.argv[2] ?? 1), count = +(process.argv[3] ?? 5)
  for (let i = 0; i < count; i++) console.log(`// ---- script ${i}\n` + generateScript(random(seed * 100003 + i), i))
}
