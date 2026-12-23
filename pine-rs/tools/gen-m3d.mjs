// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts for DESIGN-M3.md §M15: tickers with settings and price charts,
// `barmerge.gaps_on`, `request.security_lower_tf()`, `dynamic_requests = false`
// and the arguments of a request that are computed.
//
// Half of the scripts take one of these in turn as their subject, with one or
// two others along, among `var` counters, helper functions and statements that
// fail on a certain bar. The other half are scripts of the earlier generators
// (gen-m3a, gen-m3b, gen-m3c, gen-m3c-dense) whose requests get another ticker,
// gaps, a lookahead, or give an array instead of a value: what stands around a
// request there was never crossed with these.
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts
// them.
//
//   import {generateScript, tags} from './gen-m3d.mjs'
//   node pine-rs/tools/gen-m3d.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m3d.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m3d.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as positions} from './gen-m3b.mjs'
import {generateScript as dense} from './gen-m3c-dense.mjs'
import {generateScript as rules} from './gen-m3c.mjs'
import {generateScript as first} from './gen-m3a.mjs'

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

const TICKER = ['splits', 'dividends', 'none', 'extended', 'heikinashi', 'renko', 'renko-atr', 'renko-percent', 'renko-ohlc', 'kagi', 'linebreak', 'pointfigure', 'standard',
  'inherit', 'modify', 'both', 'literal', 'suffix', 'series', 'input', 'parameter', 'text', 'nested', 'error']
const GAPS = ['top', 'block', 'loop', 'function', 'tuple', 'typed', 'object', 'twice', 'count', 'declared', 'nested', 'computed', 'carried', 'returned']
const LOWER = ['value', 'tuple', 'typed', 'time', 'function', 'object', 'count', 'declared', 'loop', 'changed', 'twice', 'returned', 'inside', 'around', 'other', 'symbol', 'invalid', 'rule', 'history']
const FIXED = ['nested', 'variable', 'function', 'three', 'lower', 'object', 'gaps', 'tuple', 'local', 'series', 'counter', 'log']
const FORMS = {ticker: TICKER, gaps: GAPS, lower: LOWER, fixed: FIXED}
const SUBJECTS = Object.keys(FORMS)

const OWN = 'syminfo.tickerid'

/** A ticker of a form, of the stock `symbol` (an expression). */
export function tickerOf(form, symbol, pick, int) {
  const box = () => pick(['0.5', '1', '2', '3.5', '10'])
  const parts = {'"TWSE:2317"': '"TWSE", "2317"', '"TPEX:6488"': '"TPEX", "6488"', '"TWSE:2330"': '"TWSE", "2330"'}[symbol] ?? 'syminfo.prefix, syminfo.ticker'
  switch (form) {
    case 'splits': case 'dividends': case 'none':
      return pick([`ticker.modify(${symbol}, adjustment = adjustment.${form})`, `ticker.new(${parts}, session.regular, adjustment.${form})`, `ticker.new(${parts}, adjustment = adjustment.${form})`])
    case 'extended': return pick([`ticker.modify(${symbol}, session.extended)`, `ticker.new(${parts}, session.extended${pick(['', ', adjustment.splits'])})`])
    case 'heikinashi': return `ticker.heikinashi(${pick([symbol, tickerOf(pick(['splits', 'extended']), symbol, pick, int)])})`
    case 'renko': return `ticker.renko(${symbol}, "Traditional", ${box()}${pick(['', ', true', ', false, "Close"'])})`
    case 'renko-atr': return `ticker.renko(${symbol}, "ATR", ${3 + int(12)}${pick(['', ', true'])})`
    case 'renko-percent': return `ticker.renko(${symbol}, "PercentageLTP", ${pick(['0.5', '1', '2.5'])})`
    case 'renko-ohlc': return `ticker.renko(${symbol}, "Traditional", ${box()}, ${pick(['true', 'false'])}, "OHLC")`
    case 'kagi': return `ticker.kagi(${symbol}, ${box()}${pick(['', ', "PercentageLTP"'])})`
    case 'linebreak': return `ticker.linebreak(${symbol}, ${1 + int(4)})`
    case 'pointfigure': return `ticker.pointfigure(${symbol}, "${pick(['hl', 'close'])}", ${pick([`"Traditional", ${box()}`, `"ATR", ${3 + int(9)}`])}, ${1 + int(3)})`
    case 'standard': return `ticker.standard(${pick([symbol, tickerOf('heikinashi', symbol, pick, int), ''])})`
    case 'inherit': return `ticker.inherit(${tickerOf(pick(['splits', 'extended', 'renko', 'linebreak']), OWN, pick, int)}, ${pick(['"TWSE:2317"', '"TPEX:6488"', symbol])})`
    case 'modify': return `ticker.modify(${tickerOf(pick(['splits', 'renko-atr', 'heikinashi', 'kagi']), symbol, pick, int)}, ${pick(['adjustment = adjustment.dividends', 'session.extended', 'session.regular, adjustment.none'])})`
    case 'both': return `ticker.${pick(['heikinashi(', 'linebreak(number_of_lines = 2, symbol = '])}${tickerOf(pick(['extended', 'dividends']), symbol, pick, int)})`
    case 'literal': return `'={"adjustment":"${pick(['splits', 'none'])}","symbol":"TWSE:${pick(['2330', '2317'])}"}'`
    default: return `"TWSE:2330;${pick(['standard', 'heikinashi', 'renko-2-wicks', 'linebreak-2', 'kagi-3', 'pnf-hl-1-2'])}"`
  }
}

/** The arguments of the call whose bracket opens at `open`, and where it closes. */
function argumentsAt(text, open) {
  const args = []
  let depth = 0, from = open + 1, quote
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = undefined; continue }
    if (c === '"' || c === "'") quote = c
    else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) { if (--depth === 0) { args.push(text.slice(from, i)); return {args: args.map(a => a.trim()), end: i + 1} } }
    else if (c === ',' && depth === 1) { args.push(text.slice(from, i)); from = i + 1 }
  }
}

/** Another generator's script with other tickers, gaps and lookaheads, and with arrays for some of its numbers. */
function changed(script, r, numbers) {
  const int = n => Math.floor(r() * n), pick = a => a[int(a.length)], chance = p => r() < p
  const notes = [], charts = TICKER.slice(0, 16)
  let helpers = false
  const rewrite = text => {
    let out = '', at = 0
    for (;;) {
      const i = text.indexOf('request.security(', at)
      if (i < 0) return out + text.slice(at)
      const call = argumentsAt(text, i + 'request.security'.length)
      if (!call) return out + text.slice(at)
      out += text.slice(at, i)
      at = call.end
      const {args} = call, named = args.findIndex(a => /^[a-z_]+ = /.test(a))
      const positional = named < 0 ? args.length : named, rest = args.slice(positional)
      for (let k = 0; k < args.length; k++) args[k] = rewrite(args[k])
      let [symbol, tf, value, gaps, lookahead] = args.slice(0, positional)
      if (positional < 3) { out += `request.security(${args.join(', ')})`; continue }
      const line = text.slice(text.lastIndexOf('\n', i) + 1, i), tuple = /^\s*\[/.test(line) || /^\[/.test(value)
      if (chance(0.45) && !/ticker\./.test(symbol)) {
        const form = pick(charts)
        symbol = tickerOf(form, symbol === '""' ? OWN : symbol, pick, int)
        notes.push(['ticker', form, 'changed'])
      }
      if (numbers && !tuple && chance(0.2) && !/\bcalc_bars_count\b/.test(rest.join())) {
        helpers = true
        notes.push(['lower', 'array', 'changed'])
        out += `sum_of(request.security_lower_tf(${symbol}, ${tf}, itself(${value}), ignore_invalid_timeframe = true))`
        continue
      }
      const flags = rest.filter(a => /^(?:gaps|lookahead) = /.test(a)).map(a => a.split(' = '))
      gaps ??= flags.find(f => f[0] === 'gaps')?.[1]
      lookahead ??= flags.find(f => f[0] === 'lookahead')?.[1]
      if (chance(0.5)) gaps = 'barmerge.gaps_on'
      if (chance(0.2)) lookahead = 'barmerge.lookahead_on'
      if (/gaps_on/.test(gaps ?? '')) notes.push(['gaps', /_on/.test(lookahead ?? '') ? 'ahead' : 'behind', 'changed'])
      const more = [...args.slice(5, positional), ...rest.filter(a => !/^(?:gaps|lookahead) = /.test(a))]
      out += `request.security(${[symbol, tf, value, ...gaps || lookahead || args.length > 5 && positional > 5 ? [gaps ?? 'barmerge.gaps_off', lookahead ?? 'barmerge.lookahead_off'] : [], ...more].join(', ')})`
    }
  }
  const lines = rewrite(script).split('\n'), head = lines.findIndex(l => /^indicator\(/.test(l))
  const before = notes.map(n => '//@ ' + n.join(' '))
  if (helpers) before.push('itself(x) => x', 'sum_of(array<float> a) => na(a) ? -1.0 : a.size() == 0 ? na : a.size() * 1000 + nz(a.sum()) + nz(a.first()) * 7')
  lines.splice(head + 1, 0, ...before)
  return lines.join('\n')
}

export function generateScript(r, index = 0) {
  const int = n => Math.floor(r() * n), pick = a => a[int(a.length)], chance = p => r() < p
  if (index % 2) {
    const [make, numbers] = pick([[first, true], [positions, false], [rules, false], [dense, true]])
    return changed(make(r, index), r, numbers)
  }
  const out = [], plots = []
  let serial = 0
  const id = p => `${p}_${++serial}`
  const tag = (subject, form, detail) => out.push(`//@ ${subject} ${form} ${detail}`)
  const plot = e => { if (plots.length < 24) plots.push(e) }
  const say = text => out.push(...text.split('\n'))

  const frame = () => pick(['5', '15', '30', '60', '240', 'D', '1D', 'W', '1W', 'M', '2D', '2W', ''])
  const lower = () => pick(['5', '15', '30', '60', '60', '120', '240', '1D', 'D', '', '1W'])
  const symbol = () => pick([OWN, OWN, OWN, '""', '"TWSE:2330"', '"TWSE:2317"', '"TPEX:6488"'])
  // Half of the requests of any subject are of a ticker with settings.
  const ticker = (p = 0.35) => chance(p) ? tickerOf(pick(TICKER.slice(0, 18)), pick([OWN, OWN, '"TWSE:2317"']), pick, int) : symbol()
  const merge = () => pick(['', '', ', barmerge.gaps_on', ', barmerge.gaps_on, barmerge.lookahead_on', ', barmerge.gaps_off, barmerge.lookahead_on', ', gaps = barmerge.gaps_on', ', lookahead = barmerge.lookahead_on'])
  const request = (tf, e, rest = merge(), t = ticker()) => `request.security(${t}, "${tf}", ${e}${rest})`
  const VALID = ', ignore_invalid_timeframe = true'
  const arrays = (tf, e, rest = VALID, t = ticker()) => `request.security_lower_tf(${t}, "${tf}", ${e}${rest})`

  // `names`: numbers that never get another value; `counters`: that do.
  const names = ['close', 'open', 'high', 'volume'], counters = [], calls = []
  const num = (depth = 2) => {
    if (depth <= 0 || chance(0.25)) return pick([...names, 'bar_index', '1.5', 'close[1]'])
    switch (int(8)) {
      case 0: return `${num(depth - 1)} + ${num(depth - 1)}`
      case 1: return `nz(${num(depth - 1)}, ${1 + int(9)}) * ${1 + int(4)}`
      case 2: return `ta.sma(${num(depth - 2)}, ${2 + int(4)})`
      case 3: return 'ta.cum(1)'
      case 4: return `(${bool()} ? ${num(depth - 1)} : ${num(depth - 1)})`
      case 5: return calls.length ? pick(calls)() : pick(names)
      case 6: return `math.max(${num(depth - 1)}, ${num(depth - 2)})`
      default: return `${pick(names)}[${1 + int(3)}]`
    }
  }
  const bool = () => pick(['close > open', `bar_index % ${2 + int(4)} == ${int(2)}`, 'high > high[1]', 'timeframe.isintraday', `close > ta.sma(close, ${2 + int(4)})`])
  const variable = (value, kind = '') => {
    const v = id('v')
    out.push(`${kind}${v} = ${value}`)
    names.push(v)
    return v
  }
  // A counter behind a function: `request.security_lower_tf()` takes no variable that changes.
  const count = () => {
    const c = id('c'), f = id('k')
    say(`var ${c} = 0\n${c} += ${1 + int(9)}\n${f}() => ${c}`)
    counters.push(c)
    calls.push(() => `${f}()`)
  }
  const more = () => { if (counters.length) out.push(`${pick(counters)} += ${1 + int(9)}`) }
  const helper = () => {
    const f = id('f')
    say(pick([
      `${f}(x) =>\n    var n = 0\n    n += 1\n    x * 0 + n`,
      `${f}(x) => ta.sma(x, ${2 + int(3)}) + nz(x[1])`,
      `${f}(x) =>\n    var float m = 0.0\n    if x > nz(x[1])\n        m := x\n    m`,
    ]))
    calls.push(() => `${f}(${pick(names)})`)
  }
  const failing = () => {
    const at = pick([8, 20, 45, 100, 300])
    if (chance(0.5)) return variable(`close[bar_index > ${at} ? ${pick([-1, 20000])} : 1]`)
    const f = id('f')
    say(`${f}(x) =>\n    a = array.from(1.0, 2.0)\n    a.get(bar_index > ${at} ? 5 : 1) + x`)
    variable(`${f}(close)`)
  }
  const around = () => {
    for (let n = int(4); n > 0; n--) pick([count, more, more, helper, () => variable(num())])()
    if (chance(0.06)) failing()
  }
  let type
  const T = () => {
    if (!type) { type = id('T'); say(`type ${type}\n    float f\n    int n = 3\n    string s = "s"`) }
    return type
  }
  const made = () => `${T()}.new(${num(1)}, ${pick(['bar_index', '7', 'na'])}, ${pick(['"up"', 'str.tostring(close)', 'timeframe.period'])})`

  // ---- tickers
  const tickers = (form = pick(TICKER)) => {
    const tf = frame(), t = id('t'), about = pick([OWN, OWN, '"TWSE:2317"', '"TPEX:6488"'])
    const where = pick(['top', 'function', 'inner', 'outer', 'lower'])
    let by = true
    switch (form) {
      case 'series': out.push(`${t} = ${bool()} ? ${tickerOf(pick(['splits', 'heikinashi', 'renko']), OWN, pick, int)} : ${pick([OWN, '"TWSE:2317"', tickerOf('kagi', OWN, pick, int)])}`); break
      case 'input': out.push(`${t} = ${tickerOf(pick(['heikinashi', 'dividends', 'linebreak']), pick([`input.symbol("TWSE:2317", "${t}")`, `input.string("TWSE:2330", "${t}")`]), pick, int)}`); break
      case 'parameter': {
        const f = id('p')
        say(`${f}(string s, tf) =>\n    ${chance(0.5) ? `u = ${tickerOf(pick(['heikinashi', 'renko', 'none']), 's', pick, int)}\n    ` : ''}${request('@', `${num(1)}`, merge(), chance(0.5) ? tickerOf(pick(['splits', 'linebreak', 'extended']), 's', pick, int) : 's').replace('"@"', 'tf')}`)
        plot(variable(`${f}(${pick([OWN, '"TWSE:2317"', tickerOf('heikinashi', OWN, pick, int)])}, "${tf}")`))
        plot(variable(`${f}(${OWN}, "${frame()}")`))
        by = false
        break
      }
      case 'text':
        out.push(`${t} = ${tickerOf(pick(TICKER.slice(0, 16)), about, pick, int)}`)
        out.push(`if bar_index % 7 == 0\n    log.info(${t} + "|" + ticker.standard(${t}) + "|" + ${request(tf, 'syminfo.tickerid + timeframe.period + syminfo.session', merge(), t)})`)
        plot(`str.length(${t})`)
        break
      case 'nested':
        out.push(`${t} = ticker.inherit(ticker.heikinashi(${pick(['"TWSE:2330"', OWN])}), ${pick(['ticker.new("TWSE", "2317", session.regular, adjustment.splits)', '"TWSE:2317"'])})`)
        break
      case 'error': out.push(`${t} = ${pick([`ticker.renko(${OWN}, "Traditional", close > 0 ? 0 : 1)`, `ticker.renko(${OWN}, "ATR", bar_index > 3 ? 200 : 5)`, `ticker.kagi(${OWN}, bar_index > 5 ? -1 : 2)`, `ticker.linebreak(${OWN}, bar_index > 5 ? 0 : 2)`, '\'={"settlement":"x","symbol":"TWSE:2330"}\'', '"TWSE:2330;range-3"', '"TWSE:9999;heikinashi"'])}`); break
      default: out.push(`${t} = ${tickerOf(form, about, pick, int)}`)
    }
    tag('ticker', form, by ? where : 'function')
    if (!by) return
    const v = id('r'), g = id('g')
    const take = e => { out.push(`${v} = ${e}`); names.push(v); plot(v) }
    if (where === 'top') take(request(tf, num(), merge(), t))
    else if (where === 'function') { say(`${g}(x) =>\n    var n = 0\n    n += 1\n    ${request(tf, `${num(1)} + n`, merge(), t)} + x`); take(`${g}(${num(1)})`) }
    else if (where === 'inner') { say(`${g}() => ${request(tf, num(1), merge(), t)}`); take(request(frame(), `${g}() + ${num(1)}`)) }
    else if (where === 'outer') { say(`${g}() => ${request(frame(), num(1))}`); take(request(tf, `${g}() + ${num(1)}`, merge(), t)) }
    else { out.push(`${v} = ${arrays(lower(), num(1), VALID, t)}`); plot(`na(${v}) ? -1 : ${v}.size()`); plot(`na(${v}) ? -1 : ${v}.size() == 0 ? na : ${v}.last()`) }
    if (chance(0.3)) { const s = id('s'); out.push(`${s} = ${request(tf, pick(['[time, time_close, volume, barstate.isconfirmed ? 1 : 0]', '[bar_index, time_close[1], timeframe.change("1D") ? 1 : 0, barstate.islastconfirmedhistory ? 1 : 0]']), merge(), t)}`.replace(`${s} =`, `[${s}a, ${s}b, ${s}c, ${s}d] =`)); for (const x of 'abcd') plot(s + x) }
  }

  // ---- gaps
  const gaps = (form = pick(GAPS)) => {
    const tf = frame(), v = id('g'), on = pick([', barmerge.gaps_on', ', barmerge.gaps_on, barmerge.lookahead_on', ', gaps = barmerge.gaps_on'])
    tag('gaps', form, /ahead/.test(on) ? 'ahead' : 'behind')
    const seen = x => { const c = id('n'); say(`var ${c} = 0\nif not na(${x})\n    ${c} += 1`); counters.push(c); plot(x); plot(c) }
    switch (form) {
      case 'top': out.push(`${v} = ${request(tf, num(), on)}`); seen(v); break
      case 'block': say(`float ${v} = na\nif ${bool()}\n    ${v} := ${request(tf, num(1), on)}\nelse\n    ${v} := ${chance(0.5) ? request(frame(), num(1), on) : '-1'}`); seen(v); break
      case 'loop': say(`float ${v} = 0\nfor i = 0 to ${1 + int(2)}\n    x = ${request(tf, num(1), on)}\n    ${v} += na(x) ? 1000 : x * (i + 1)`); plot(v); break
      case 'function': say(`${v}(x) =>\n    var n = 0\n    n += 1\n    a = ${request(tf, `${num(1)} + n`, on)}\n    nz(a, -1) + x`); plot(`${v}(${num(1)})`); plot(`${v}(2)`); break
      case 'tuple': out.push(`[${v}, ${v}b, ${v}c] = ${request(tf, `[${num(1)}, ${bool()}, str.tostring(${num(1)})]`, on)}`); seen(v); plot(`${v}b ? 1 : 0`); plot(`str.length(${v}c)`); break
      case 'typed': say(`${v} = ${request(tf, bool(), on)}\n${v}s = ${request(frame(), `str.tostring(${num(1)}) + syminfo.ticker`, on)}\n${v}c = ${request(frame(), `${bool()} ? color.red : color.blue`, on)}`); plot(`${v} ? 1 : 0`); plot(`str.length(${v}s)`); plot(`na(${v}c) ? -1 : color.b(${v}c)`); break
      case 'object': say(`${v} = ${request(tf, made(), on)}\nif not na(${v})\n    ${v}.f += 1`); plot(`na(${v}) ? -1 : ${v}.f`); plot(`na(${v}[1]) ? -1 : ${v}[1].n`); break
      case 'twice': { const e = pick(['close', '[high, low]', 'ta.sma(close, 3)', 'close + open']), t = ticker(); if (e[0] === '[') { say(`[${v}, ${v}b] = ${request(tf, e, on, t)}\n[${v}c, ${v}d] = ${request(tf, e, on, t)}`); for (const x of ['', 'b', 'c', 'd']) plot(v + x) } else { say(`${v} = ${request(tf, e, on, t)}\n${v}b = ${request(tf, e, on, t)}\n${v}c = ${request(tf, e, '', t)}`); for (const x of ['', 'b', 'c']) plot(v + x) } break }
      case 'count': say(`${v} = ${request(tf, num(1), `${on}, calc_bars_count = ${pick([1, 2, 5, 9, 30])}`)}\n${v}b = ${request(tf, num(1), `, calc_bars_count = ${pick([3, 8, 20])}`)}`); seen(v); plot(`${v}b`); break
      case 'declared': declared ??= pick([3, 6, 12, 20]); out.push(`${v} = ${request(tf, num(1), on)}`); seen(v); plot('bar_index'); break
      case 'nested': say(`${v}(x) =>\n    a = ${request(frame(), num(1), on)}\n    nz(a) + x`); out.push(`${v}b = ${request(tf, `${v}(${num(1)})`, merge())}`); plot(`${v}b`); break
      case 'computed': say(`${v}g = ${bool()} ? barmerge.gaps_on : barmerge.gaps_off\n${v} = ${request(tf, num(1), `, ${v}g, ${pick(['barmerge.lookahead_off', `bar_index % 5 > 2 ? barmerge.lookahead_on : barmerge.lookahead_off`])}`)}`); seen(v); break
      case 'carried': say(`${v} = fixnan(${request(tf, num(1), on)})\n${v}b = ta.barssince(not na(${request(tf, 'close', on)}))\n${v}c = ta.valuewhen(not na(${v}), ${v}, 1)`); for (const x of ['', 'b', 'c']) plot(v + x); break
      default: say(`${v}(tf) =>\n    ${chance(0.4) ? `if ${bool()}\n        ` : ''}${request('@', `[${num(1)}, ${bool()}]`, on).replace('"@"', 'tf')}`); if (/if /.test(out.at(-2))) say('    else\n        [1.0, false]'); say(`[${v}a, ${v}b] = ${v}("${tf}")\n[${v}c, ${v}d] = ${v}("${frame()}")`); for (const x of 'ac') plot(v + x); for (const x of 'bd') plot(`${v}${x} ? 1 : 0`)
    }
  }

  // ---- arrays of a shorter timeframe
  const intrabars = (form = pick(LOWER)) => {
    const tf = lower(), a = id('a')
    tag('lower', form, tf || 'own')
    const read = x => { plot(`na(${x}) ? -1 : ${x}.size()`); plot(`na(${x}) or ${x}.size() == 0 ? na : ${x}.first() + ${x}.last()`) }
    const print = x => out.push(`if bar_index % 5 == 0 and not na(${x})\n    log.info(str.tostring(${x}))`)
    switch (form) {
      case 'value': out.push(`${a} = ${arrays(tf, num())}`); read(a); break
      case 'tuple': out.push(`[${a}, ${a}b, ${a}c] = ${arrays(tf, `[${num(1)}, ${pick(['bar_index', 'hour', 'time'])}, ${bool()}]`)}`); read(a); print(`${a}b`); print(`${a}c`); break
      case 'typed': out.push(`${a} = ${arrays(tf, pick([bool(), 'syminfo.ticker + timeframe.period', `str.tostring(${num(1)}, "#.#")`, 'close > open ? color.red : color.blue', 'close > open ? "x" : na']))}`); plot(`na(${a}) ? -1 : ${a}.size()`); print(a); break
      case 'time': out.push(`${a} = ${arrays(tf, pick(['time', 'time_close', 'time[1]', 'bar_index', 'dayofmonth * 100 + hour', 'time_close - time', 'time("D")', 'volume', '[time, close][0]'.slice(0, 4)]))}`); read(a); print(a); break
      case 'function': say(`${a}(x) =>\n    var n = 0\n    n += 1\n    q = ${arrays(tf, pick([num(1), 'x', 'close']))}\n    na(q) ? -1.0 : q.size() == 0 ? na : nz(q.sum()) + n`); plot(`${a}(${pick(names)})`); plot(`${a}(1.0)`); break
      case 'object': say(`${a} = ${arrays(tf, made())}\nfor o in ${pick([a, `(na(${a}) ? array.new<${T()}>() : ${a})`])}\n    o.f += 1`); plot(`na(${a}) ? -1 : ${a}.size() == 0 ? na : ${a}.last().f`); break
      case 'count': out.push(`${a} = ${arrays(tf, num(1), `${VALID}, calc_bars_count = ${pick([1, 4, 9, 30, 200])}`)}`); read(a); if (chance(0.5)) { out.push(`${a}b = ${arrays(tf, num(1))}`); read(`${a}b`) } break
      case 'declared': declared ??= pick([3, 6, 12, 20]); out.push(`${a} = ${arrays(tf, num(1))}`); read(a); break
      case 'loop': say(`${a} = ${arrays(tf, num(1))}\nvar float ${a}m = na\nif not na(${a})\n    for [i, x] in ${a}\n        if ${pick(['x > nz(x)', 'i % 2 == 0', 'x > close'])}\n            continue\n        ${a}m := nz(${a}m) + x * i`); plot(`${a}m`); break
      case 'changed': say(`${a} = ${arrays(tf, 'close')}\nvar array<float> ${a}k = array.new<float>()\nif not na(${a})\n    ${a}.push(${num(1)})\n    ${a}k.concat(${a})\n    if ${a}k.size() > 50\n        ${a}k.clear()`); read(a); plot(`${a}k.size() + nz(${a}k.avg())`); break
      case 'twice': { const e = pick(['close', '[high, low]', 'ta.sma(close, 3)', 'close * 2']), t = ticker(); if (e[0] === '[') { say(`[${a}, ${a}b] = ${arrays(tf, e, VALID, t)}\n[${a}c, ${a}d] = ${arrays(tf, e, VALID, t)}\nif not na(${a})\n    ${a}.push(-1)`); for (const x of ['', 'b', 'c', 'd']) read(a + x) } else { say(`${a} = ${arrays(tf, e, VALID, t)}\n${a}b = ${arrays(tf, e, VALID, t)}\nif not na(${a})\n    ${a}.push(-1)`); read(a); read(`${a}b`) } break }
      case 'returned': say(`${a}(tf) => ${arrays('@', `[${num(1)}, bar_index]`).replace('"@"', 'tf')}\n[${a}b, ${a}c] = ${a}("${tf}")\n${a}d(x) => ${arrays(lower(), 'close')}\n${a}e = ${a}d(1)`); read(`${a}b`); print(`${a}c`); read(`${a}e`); break
      case 'inside': say(`${a}() =>\n    q = ${arrays(tf, num(1))}\n    na(q) ? -1 : q.size() + nz(q.avg())`); plot(variable(request(frame(), `${a}() + ${num(1)}`))); break
      case 'around': say(`${a}x = ${request(frame(), num(1))}\n${a} = ${arrays(tf, pick([`${a}x + ${num(1)}`, request(frame(), num(1)), `[${a}x, close]`]).replace(/^\[.*/, `${a}x`))}`); read(a); plot(`${a}x`); break
      case 'other': out.push(`${a} = ${arrays(pick(['', '1D', 'D', '60']), num(1), VALID, pick(['"TWSE:2317"', '"TPEX:6488"', tickerOf('splits', OWN, pick, int)]))}`); read(a); break
      case 'symbol': say(`${a}i = ${pick(['true', 'input.bool(true)', 'bar_index > 2'])}\n${a} = request.security_lower_tf(${pick(['"TWSE:9999"', '"TWSE:9999;heikinashi"', '"TWSE:2317"'])}, "${pick(['60', '15'])}", close, ${a}i)`); plot(`na(${a}) ? -1 : ${a}.size()`); break
      case 'invalid': say(`${a} = request.security_lower_tf(${ticker()}, "${pick(['1W', '1M', '60', '2D'])}", close${pick(['', '', VALID, ', ignore_invalid_timeframe = bar_index < 4'])})`); plot(`na(${a}) ? -1 : ${a}.size()`); break
      case 'rule': say(pick([`${a}v = close\n${a}v := open\n${a} = ${arrays(tf, `${a}v + 1`)}`, `${a} = ${arrays(tf, 'array.from(close, open)')}`, `${a} = ${arrays(tf, 'close', ', calc_bars_count = bar_index + 1')}`, `${a} = ${arrays(tf, 'close', ', calc_bars_count = -3')}`, `${a}f(n) => ${arrays(tf, 'close', ', calc_bars_count = n')}\n${a} = ${a}f(${pick(['5', 'bar_index', 'input.int(4)'])})`, `float ${a} = 0\nfor i = 0 to 2\n    q = ${arrays(tf, 'close + i')}\n    ${a} += na(q) ? 0 : q.size()`])); plot(`na(${a}) ? 1 : 0`); break
      default: say(`${a} = ${arrays(tf, num(1))}\n${a}p = ${a}[1]\nvar array<float> ${a}s = na\nif ${bool()}\n    ${a}s := ${a}`); read(a); read(`${a}p`); read(`${a}s`)
    }
  }

  // ---- `dynamic_requests = false`
  let fixed = false, declared
  const fixeds = (form = pick(FIXED)) => {
    fixed = true
    const v = id('d'), outer = frame(), inner = pick(['1W', '60', '1D', '15', '', '240'])
    tag('fixed', form, outer === inner ? 'same' : 'other')
    const take = e => { out.push(`${v} = ${e}`); names.push(v); plot(v) }
    switch (form) {
      case 'nested': take(request(outer, `${request(inner, num(1), merge(), symbol())} + ${num(1)}`)); break
      case 'variable': { const x = variable(request(inner, num(1), merge(), pick([OWN, '""']))); take(request(outer, `${x} + ${num(1)}`)); plot(x); break }
      case 'function': say(`${v}f(x) =>\n    var n = 0\n    n += 1\n    a = ${request(inner, `${num(1)} + n`, merge(), pick([OWN, '""']))}\n    nz(a) + x`); plot(`${v}f(1)`); take(request(outer, `${v}f(${num(1)}) + ${v}f(2)`)); break
      case 'three': say(`${v}f() => ${request(inner, num(1), merge(), pick([OWN, '""']))}\n${v}g() => ${request(frame(), `${v}f() + ${num(1)}`)}`); take(request(outer, `${v}g() + ${num(1)}`)); break
      case 'lower': say(`${v}a = ${arrays('60', `${request(inner, num(1), merge(), pick([OWN, '""']))} + close`)}`); plot(`na(${v}a) ? -1 : ${v}a.size()`); plot(`na(${v}a) or ${v}a.size() == 0 ? na : ${v}a.last()`); break
      case 'object': say(`${v}f() => ${made()}\n${v} = ${request(outer, `${request(inner, `${v}f()`, merge(), pick([OWN, '""']))}`)}`); plot(`na(${v}) ? -1 : ${v}.f`); break
      case 'gaps': take(request(outer, request(inner, num(1), ', barmerge.gaps_on', pick([OWN, '""'])), ', barmerge.gaps_on')); break
      case 'tuple': say(`[${v}, ${v}b] = ${request(outer, `[${request(inner, num(1), merge(), pick([OWN, '""']))}, ${num(1)}]`)}`); plot(v); plot(`${v}b`); break
      case 'local': say(pick([`float ${v} = na\nif ${bool()}\n    ${v} := ${request(outer, 'close')}`, `${v} = ${bool()} ? ${request(outer, 'close')} : 1`, `${v}f() => ${request(outer, 'close')}\n${v} = ${bool()} and ${v}f() > 1 ? 1 : 0`, `float ${v} = 0\nfor i = 0 to 1\n    ${v} += ${request(outer, 'close')}`])); plot(v); break
      case 'series': say(`${v} = ${pick([`request.security(${bool()} ? "TWSE:2317" : ${OWN}, "60", close)`, `request.security(${OWN}, ${bool()} ? "60" : "15", close)`, `request.security(${OWN}, "60", close, ${bool()} ? barmerge.gaps_on : barmerge.gaps_off)`, `request.security(${OWN}, "60", ta.cum(1), calc_bars_count = bar_index + 1)`, `request.security(input.symbol("TWSE:2317"), input.timeframe("60"), close)`])}`); plot(v); break
      case 'counter': count(); take(request(outer, `${request(inner, `${counters.at(-1)} + bar_index`, merge(), pick([OWN, '""']))} + ${counters.at(-1)}`)); more(); break
      default: say(`${v}f() =>\n    if bar_index % 9 == 0\n        log.info("x" + str.tostring(bar_index))\n    ${request(inner, num(1), merge(), pick([OWN, '""']))}`); take(request(outer, `${v}f()`))
    }
  }

  const make = {ticker: tickers, gaps, lower: intrabars, fixed: fixeds}
  const turn = Math.floor(index / 2), subject = SUBJECTS[turn % SUBJECTS.length], forms = FORMS[subject]
  around()
  if (chance(0.3)) make[pick(['ticker', 'gaps', 'lower'])]()
  make[subject](forms[Math.floor(turn / SUBJECTS.length) % forms.length])
  around()
  for (let k = int(3); k > 0 && out.length < 60; k--) { make[pick(['ticker', 'gaps', 'lower'])](); if (chance(0.5)) more() }
  if (chance(0.4)) { const f = id('v'); out.push(`${f} = ${request(frame(), num())}`); plot(f) }
  const head = ['//@version=6', `indicator("t", overlay = true${declared === undefined ? '' : `, calc_bars_count = ${declared}`}${fixed ? ', dynamic_requests = false' : ''})`]
  return [...head, ...out, ...plots.map(e => `plot(${e})`), ...counters.slice(0, 4).map(n => `plot(${n})`)].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form, detail] of tags(script)) if (FORMS[subject] || detail === 'changed') for (const k of [`${subject} ${form}`, `${subject} ${form} ${detail}`]) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k.split(' ').length === 2 ? '' : '    '}${k}: ${n}`)
}
