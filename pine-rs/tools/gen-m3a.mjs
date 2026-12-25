// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts with request.security() in the script body (DESIGN-M3.md §M9, phase
// A). One to four sites, up to 30 statements around them:
//   - `var` counters that every few statements add to, read by the operands:
//     a slice cut at the wrong statement, a statement that should not run (or
//     should) on the requested bars, or a kept `var` shows at once;
//   - helper functions called above, between and below the sites, their
//     results used or not: some that cannot fail (dropped from the slices by
//     default), some with a length or an offset only known at run time, some
//     that fail on a certain bar (`runtime.error`, a history offset out of
//     range, an array index, a string that grows), so that errors are raised
//     by the chart, by a slice, or by a slice of another site;
//   - helpers that write a list of the whole script and log, called left of
//     an argument whose calls are hoisted: the order of the calls shows in the
//     values (R36); variables that fail late in one dataset, needed by one
//     site alone (R38);
//   - operands of every kind phase A takes: candles, `x[n]`, arithmetic,
//     `ta.*`, helper calls, `(expr)[n]`, `?:`, tuples written out, returned by
//     a function or by a `ta.*`; what reads the requested context
//     (`bar_index`, `barstate.*`, `syminfo.*`, `timeframe.*`, the calendar);
//   - the value used as is, in an expression, as an argument, with a history;
//   - symbols and timeframes as literals, variables and per-bar choices,
//     other stocks, unknown symbols with and without ignore_invalid_symbol;
//   - a third of the scripts start with a gen-phase4.mjs or gen-phase6.mjs body
//     (the features of M2 above the sites).
//
//   import {generateScript} from './gen-m3a.mjs'
//   node pine-rs/tools/gen-m3a.mjs [seed] [count]     print scripts
//   node pine-rs/tools/fuzz-m3.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {typedNa} from './typed-na.mjs'
import {generateScript as phase4} from './gen-phase4.mjs'
import {generateScript as phase6} from './gen-phase6.mjs'

export function generateScript(r, index = 0) {
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const int = n => Math.floor(r() * n)
  let serial = 0
  // The names of a gen-phase*.mjs body have no underscore.
  const fresh = p => `${p}_${serial++}`
  const out = ['//@version=6', `indicator("M3 ${index}"${chance(0.2) ? ', overlay = true' : ''}${chance(0.1) ? ', max_labels_count = 5' : ''})`]
  const six = chance(0.5)
  const base = chance(0.33) ? (six ? phase6 : phase4)(r, index).split('\n').slice(2).filter(l => !/^plot\(/.test(l) || chance(0.3)) : undefined

  // The names that hold numbers, those that hold a request's value, tuples of
  // helper results; the counters.
  const numbers = [], requested = [], counters = [], bools = []
  const functions = [], late = []
  const literals = ['1', '2', '0.5', '3', '10', '1.5', '100', '-1']
  const prices = ['close', 'open', 'high', 'low', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4']
  const context = ['bar_index', 'last_bar_index', 'time', 'time_close', 'syminfo.mintick', 'timeframe.multiplier', 'dayofmonth', 'hour', 'dayofweek', 'last_bar_time']
  let depth = 0
  const own = {}

  const length = () => chance(0.75) ? pick(['1', '2', '3', '5', '8']) : chance(0.5) ? `bar_index % 4 + 1` : pick(['2.5', '14', '0', 'int(close) % 3 + 1'])
  const source = local => chance(0.6) ? pick(prices) : local.length ? pick(local) : pick(prices)
  function ta(local) {
    const s = source(local)
    return pick([
      () => `ta.sma(${s}, ${length()})`, () => `ta.ema(${s}, ${length()})`, () => `ta.rma(${s}, ${length()})`, () => `ta.wma(${s}, ${length()})`,
      () => `ta.highest(${s}, ${length()})`, () => `ta.lowest(${length()})`, () => `ta.change(${s})`, () => `ta.change(${s}, ${pick(['1', '2', '3'])})`,
      () => `ta.cum(${s})`, () => `ta.barssince(${bool(local)})`, () => `ta.stdev(${s}, ${length()})`, () => `ta.rsi(${s}, ${pick(['1', '2', '3', '5', '14'])})`,
      () => `ta.atr(${length()})`, () => `ta.valuewhen(${bool(local)}, ${s}, ${pick(['0', '1'])})`, () => `math.sum(${s}, ${length()})`, () => `fixnan(${s})`,
      () => 'ta.tr * 2', () => `ta.sma(${pick(['ta.obv', 'ta.pvt', 'ta.accdist', 'ta.wad', 'ta.nvi', 'ta.pvi'])}, ${length()})`, () => `ta.linreg(${s}, ${length()}, 0)`, () => `ta.roc(${s}, ${pick(['1', '2', '5'])})`, () => `ta.vwma(${s}, ${length()})`,
    ])()
  }
  function bool(local) {
    return pick([() => `${source(local)} > ${source(local)}`, () => `bar_index % ${2 + int(4)} == ${int(2)}`, () => 'barstate.islast', () => 'barstate.isfirst',
      () => `ta.crossover(close, ta.sma(close, ${pick(['2', '3', '5'])}))`, () => 'barstate.isconfirmed', () => 'timeframe.isintraday', () => `na(${source(local)})`,
      () => bools.length ? pick(bools) : 'close > open', () => `high > high[${1 + int(3)}]`])()
  }
  // Calls of the helpers ahead of hoisted calls, in one argument list.
  function ordered(local, d) {
    return pick([() => `math.max(${call(local, d)}, ${ta(local)})`, () => `nz(${call(local, d)} * na, ${ta(local)})`, () => `math.max(${call(local, d)} * 2, ta.ema(${call(local, d)}, 2))`,
      () => `ta.sma(${call(local, d)}, int(ta.sma(${call(local, d)}, 1) * 0) + 2)`, () => `math.max(array.size(track) * 1, ta.sma(${call(local, d)}, 2))`,
      () => `math.max(${call(local, d)}, ta.highest(array.size(track), 2))`])()
  }
  function number(local = numbers, d = 0) {
    if (track() && d < 2 && chance(0.12)) return ordered(local, d)
    const k = r()
    if (d > 2 || k < 0.2) return local.length && chance(0.75) ? pick(local) : pick([...prices, ...literals])
    if (k < 0.27) return chance(0.15) && track() ? 'array.size(track)' : pick(context)
    if (k < 0.38) { const v = local.length && chance(0.6) ? pick(local) : pick(prices); return chance(0.9) ? `${v}[${pick(['1', '2', '3', '0', '7'])}]` : `${v}[bar_index % ${2 + int(4)}]` }
    if (k < 0.6) { const [a, b] = [number(local, d + 1), number(local, d + 1)]; return pick([`${a} + ${b}`, `(${a} - ${b})`, `(${a}) * ${b}`, `(${a}) / (${b})`, `(${a}) % 7`, `-(${a})`]) }
    if (k < 0.72) return ta(local)
    if (k < 0.8 && functions.length && depth === 0) return call(local, d)
    if (k < 0.88) return `(${bool(local)} ? ${number(local, d + 1)} : ${number(local, d + 1)})`
    // The history of an expression; that of a history or of a `?:` is refused.
    if (k < 0.92) return `(${source(local)} ${pick(['+', '-', '*'])} ${pick([source(local), pick(literals)])})[${pick(['1', '2'])}]`
    return pick([() => `math.max(${number(local, d + 1)}, ${number(local, d + 1)})`, () => `math.abs(${number(local, d + 1)})`, () => `nz(${number(local, d + 1)})`,
      () => `math.round(${number(local, d + 1)}, 2)`, () => `math.pow(${number(local, d + 1)}, 2)`])()
  }
  function call(local, d = 0) {
    const f = pick(functions.filter(f => !f.tuple))
    if (!f) return number(local, d + 1)
    return `${f.name}(${f.params.map(p => p === 'len' ? pick(['1', '2', '3', '5', '10', '4', 'bar_index % 3 + 1']) : number(local, d + 2)).join(', ')})`
  }

  function tracked() { if (!own.track) { own.track = true; out.push('var track = array.new<float>(0)') } }

  // Helper functions: what an unrelated call costs, keeps and raises.
  function helper(writes = own.track && chance(0.5)) {
    const name = fresh('f'), params = chance(0.4) ? ['x', 'len'] : chance(0.8) ? ['x'] : ['x', 'y']
    const own = params.filter(p => p !== 'len'), body = []
    if (chance(0.7)) { body.push('var n = 0', 'n += 1'); own.push('n') }
    const kind = r()
    depth++
    if (kind < 0.55) for (let i = int(3); i >= 0; i--) { const v = fresh('h'); body.push(`${v} = ${params.includes('len') && chance(0.6) ? pick([`ta.sma(x, len)`, `ta.ema(x, len)`, `ta.highest(x, len)`, 'x[len]', 'ta.change(x, len)']) : number(own)}`); own.push(v) }
    else if (kind < 0.62) { body.push('a = array.new<float>(0)', 'a.push(x)', 'a.push(close)'); const v = fresh('h'); body.push(`${v} = a.get(${chance(0.85) ? '1' : 'bar_index > 20 ? 2 : 0'})`); own.push(v) }
    else if (kind < 0.68) body.push(`if bar_index == ${pick(['3', '40', '900', '2000', '9000'])} and x > 0`, '    runtime.error("stop " + timeframe.period + " " + str.tostring(bar_index))')
    else if (kind < 0.74) { const v = fresh('h'); body.push(`${v} = close[bar_index > ${pick(['30', '300', '1000', '4000'])} ? ${pick(['-1', '20000'])} : 1]`); own.push(v) }
    else if (kind < 0.8) { const v = fresh('h'); body.push(`${v} = 0.0`, `for i = 0 to ${1 + int(3)}`, `    ${v} += x[i]`); own.push(v) }
    else if (kind < 0.86) { body.push(`s = "p" + str.tostring(x)`); const v = fresh('h'); body.push(`${v} = str.length(s)`); own.push(v) }
    else if (kind < 0.91) body.push(`if bar_index % 5 == 0`, `    label.new(bar_index, x, timeframe.period)`)
    else if (kind < 0.95) body.push(`log.info("f " + str.tostring(bar_index))`)
    else { const v = fresh('h'); body.push(`var ${v} = 0.0`, `${v} := x > ${v} ? x : ${v} * 0.9`); own.push(v) }
    if (writes) { tracked(); body.push('array.push(track, x)'); if (chance(0.3)) body.push(`log.info("t " + str.tostring(array.size(track)))`); const v = fresh('h'); body.push(`${v} = array.size(track) + x`); own.push(v) }
    const tuple = chance(0.2) ? 2 : 0
    body.push(tuple ? `[${number(own)}, ${number(own)}]` : number(own))
    depth--
    // Unused parameters are accepted; a one-line body stays on its line.
    out.push(body.length === 1 && chance(0.5) ? `${name}(${params.join(', ')}) => ${body[0]}` : [`${name}(${params.join(', ')}) =>`, ...body.map(l => '    ' + l)].join('\n'))
    functions.push({name, params, tuple})
  }

  function bump() {
    if (!counters.length || chance(0.25)) { const v = fresh('c'); out.push(`var ${v} = ${pick(['0', '0', '5'])}`); counters.push(v); numbers.push(v) }
    out.push(`${pick(counters)} += ${pick(['1', '1', '2', '10'])}`)
  }

  // Fails late, in some datasets only; mostly read by one operand.
  function failing() {
    const v = fresh('l')
    own.one ??= (out.push('var one = array.from(1.0, 2.0)'), 'one')
    out.push(pick([`${v} = array.get(one, bar_index > ${pick(['8', '40', '300'])} ? 9 : 1)`, `${v} = close[bar_index > ${pick(['8', '40', '300'])} ? -1 : 0]`]))
    late.push(v)
  }

  function statement() {
    const k = r()
    if (k < 0.3) return bump()
    if (k < 0.5) { const v = fresh('v'); out.push(`${v} = ${number()}`); numbers.push(v); return }
    if (k < 0.62 && functions.length) {
      // A call whose value nothing may need.
      const c = call(numbers)
      if (chance(0.5)) out.push(c.includes('(') && /^f_\d+\(/.test(c) ? c : `${fresh('u')} = ${c}`)
      else { const v = fresh('u'); out.push(`${v} = ${c}`); if (chance(0.4)) numbers.push(v) }
      return
    }
    if (k < 0.68) { const v = fresh('w'); out.push(`var ${v} = ${number()}`); numbers.push(v); return }
    if (k < 0.75) { const v = fresh('b'); out.push(`${v} = ${bool(numbers)}`); bools.push(v); return }
    if (k < 0.83) {
      const own = numbers.filter(n => /^[cvw]_\d/.test(n))
      if (!own.length) return bump()
      out.push(`if ${bool(numbers)}`, `    ${pick(own)} ${pick([':=', '+=', '-='])} ${number()}`)
      while (chance(0.3)) out.push(`else if ${chance(0.3) ? `${ta(numbers)} > 0` : bool(numbers)}`, `    ${pick(own)} := ${number()}`)
      if (chance(0.3)) out.push('else', `    ${pick(own)} := ${number()}`)
      return
    }
    if (k < 0.87) { out.push(`if ${bool(numbers)}`, pick([`    label.new(bar_index, high, "L")`, `    log.info("g " + timeframe.period)`, `    alert("a")`])); return }
    if (k < 0.9) { const v = fresh('s'); out.push(`${v} = 0.0`, `for i = 0 to ${1 + int(4)}`, `    ${v} += close[i]${chance(0.3) ? ` * ${pick(numbers.length ? numbers : ['1'])}` : ''}`); numbers.push(v); return }
    if (k < 0.93) { const v = fresh('q'); out.push(`var ${v} = array.new<float>(0)`, `${v}.push(${number()})`); const w = fresh('v'); out.push(`${w} = ${v}.size() > ${1 + int(3)} ? ${v}.get(${pick(['0', '1', '-1', '-1'])}) : na`); numbers.push(w); return }
    if (k < 0.94) return failing()
    if (k < 0.955) { const v = fresh('v'); out.push(`${v} = close[${pick(['bar_index % 3', 'bar_index % 5', 'bar_index % 3', 'bar_index > 25 ? -1 : 0', 'bar_index > 600 ? 10001 : 0'])}]`); return }
    if (k < 0.96) { out.push(`if bar_index == ${pick(['0', '4', '29', '50'])}`, `    runtime.error("chart " + str.tostring(bar_index))`); return }
    const arm = () => `${number(numbers, 2)} + 0`
    const v = fresh('v'); out.push(`${v} = switch bar_index % 3\n    0 => ${arm()}\n    1 => ${arm()}\n    => ${arm()}`); numbers.push(v)
  }

  // The list the helpers write, declared at the first use of a statement.
  function track() { return depth === 0 && own.track }
  function symbol() {
    const k = r()
    if (k < 0.5) return 'syminfo.tickerid'
    if (k < 0.62) return '"TWSE:2330"'
    if (k < 0.66) return '""'
    if (k < 0.84) return pick(['"TWSE:2317"', '"TPEX:6488"'])
    if (k < 0.93) { own.symbol ??= (out.push('sym = syminfo.prefix + ":" + (syminfo.ticker == "2330" ? "2317" : "2330")'), 'sym'); return own.symbol }
    if (k < 0.985) return `(bar_index % ${2 + int(3)} == 0 ? "TWSE:2317" : syminfo.tickerid)`
    return pick(['syminfo.ticker', '"TWSE:9999"'])
  }
  function timeframe() {
    const k = r()
    if (k < 0.82) return pick(['"5"', '"15"', '"60"', '"60"', '"1D"', '"D"', '"1W"', '"W"', '"30"'])
    if (k < 0.88) return pick(['"1M"', '"M"', 'timeframe.period', '""'])
    if (k < 0.93) { own.timeframe ??= (out.push('tf = timeframe.isintraday ? "D" : "60"'), 'tf'); return own.timeframe }
    if (k < 0.96) { own.input ??= (out.push('itf = input.timeframe("15", "TF")'), 'itf'); return own.input }
    if (k < 0.985) return `(bar_index % 2 == 0 ? "60" : "1D")`
    return pick(['"7X"', '"1h"'])
  }
  const options = () => {
    const o = []
    const k = r()
    if (k < 0.3) o.push('lookahead = barmerge.lookahead_on')
    else if (k < 0.36) o.push('lookahead = barmerge.lookahead_off')
    else if (k < 0.42) o.push('barmerge.gaps_off', pick(['barmerge.lookahead_on', 'barmerge.lookahead_off']))
    if (chance(0.06)) o.push('ignore_invalid_symbol = true')
    return o.map(x => ', ' + x).join('')
  }

  function request() {
    const s = symbol(), t = timeframe()
    const from = chance(0.03) && requested.length ? [...numbers, ...requested] : numbers
    const head = `request.security(${s}, ${t}, `
    if (chance(0.25)) {
      const tuples = functions.filter(f => f.tuple)
      const k = r()
      let operand, width = 2
      if (k < 0.3 && tuples.length) { const f = pick(tuples); operand = `${f.name}(${f.params.map(p => p === 'len' ? pick(['2', '3']) : number(from, 2)).join(', ')})` }
      else if (k < 0.45) { operand = pick([`ta.macd(${pick(prices)}, 3, 6, 2)`, `ta.bb(close, ${pick(['3', '5'])}, 2)`]); width = 3 }
      else if (k < 0.6) { width = 2 + int(2); operand = `[${Array.from({length: width}, () => pick([...prices, 'time', 'close[1]', 'high[2]', 'time_close'])).join(', ')}]` }
      else { width = 2 + int(3); operand = `[${Array.from({length: width}, () => number(from, 1)).join(', ')}]` }
      const names = Array.from({length: width}, () => fresh('r'))
      out.push(`[${names.join(', ')}] = ${head}${operand}${options()})`)
      requested.push(...names)
      return
    }
    const operand = chance(late.length ? 0.2 : 0.05) ? `${pick(late.length && chance(0.7) ? late : numbers.length ? numbers : ['close'])}[bar_index % ${2 + int(3)}]` : late.length && chance(0.1) ? `${pick(late)} + close` : chance(0.12) ? pick([...prices, 'close[1]', 'time', 'close * 2', '5', 'high - low']) : number(from)
    const value = `${head}${operand}${options()})`
    const v = fresh('r'), k = r()
    if (k < 0.6) out.push(`${v} = ${value}`)
    else if (k < 0.7) out.push(`${v} = ${value} * 2 + ${number(numbers, 2)}`)
    else if (k < 0.78) out.push(`${v} = nz(${value}[1], -1)`)
    else if (k < 0.86) out.push(`${v} = math.max(${value}, ${number(numbers, 2)})`)
    else if (k < 0.92) { out.push(`plot(${value})`); return }
    else if (k < 0.96) out.push(`var ${v} = 0.0`, `${v} := ${value}`)
    else out.push(`${v} = ta.sma(${value}, 2)`)
    requested.push(v)
  }

  if (base) { out.push(...base); if (six) numbers.push('srcNa', 'srcInf', 'srcFlat') }
  if (chance(0.25)) helper(true)
  for (let i = int(4); i >= 0; i--) helper()
  if (chance(0.2)) failing()
  const sites = 1 + int(4), statements = int(30)
  // Where the sites stand among the statements.
  const at = Array.from({length: sites}, () => int(statements + 1)).sort((a, b) => a - b)
  for (let i = 0; i <= statements; i++) {
    for (const p of at) if (p === i) request()
    if (i < statements) statement()
    if (chance(0.03)) helper()
  }
  // What follows the sites: their values used on the chart.
  if (requested.length && chance(0.6)) out.push(`z = ${pick(requested)} - nz(${pick(requested)}[1])`, 'plot(z)')
  if (requested.length && functions.some(f => !f.tuple) && chance(0.4)) out.push(`zz = ${call(requested)}`, 'plot(zz)')
  const shown = [...requested, ...counters.slice(0, 3), ...numbers.filter(n => chance(0.3))].slice(0, 40)
  for (const n of shown) out.push(`plot(${n})`)
  if (!shown.length) out.push('plot(close)')
  return typedNa(out.join('\n') + '\n', index)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const [seed = 1, count = 3] = process.argv.slice(2).map(Number)
  for (let i = 0; i < count; i++) console.log(generateScript(random(seed * 100003 + i), i) + '\n// ' + '-'.repeat(60))
}
