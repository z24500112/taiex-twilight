// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts with request.security() in every place a call can stand
// (DESIGN-M3.md §M1.4, §M9 phase B), giving numbers, bools, texts, colours and
// tuples of them (§M13). One to four sites a script; the first goes through all
// places × types in turn, so that a run covers each combination evenly. Around
// the sites, at every level: `var` counters that the operands read (a cut at the
// wrong statement, a branch or a loop's rest that should not run, a call path
// that captures for another one shows at once), blocks, loops and switches,
// helper functions called above, between and below, some of which fail on a
// certain bar of a certain timeframe. Most operands are calls of user functions:
// of locals, of parameters, of counters, without arguments (closed: §M1.4's
// projected and time plans), returning one value or a tuple.
//
// Each site leaves a line `//@ <place> <type> <operand>`; `tags(script)` gives
// them, and --stats counts them:
//
//   import {generateScript, tags} from './gen-m3b.mjs'
//   node pine-rs/tools/gen-m3b.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m3b.mjs --stats [seed] [count]    how often each place × type occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m3b.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export const TYPES = ['num', 'bool', 'str', 'col', 'tuple']
const PRICES = ['close', 'open', 'high', 'low', 'volume', 'hl2', 'hlc3', 'ohlc4']

/** The sites of a script: [place, type, operand]. */
export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

export function generateScript(r, index = 0) {
  const int = n => Math.floor(r() * n), pick = a => a[int(a.length)], chance = p => r() < p
  const out = ['//@version=6', 'indicator("t", overlay = true)']
  let serial = 0
  const fresh = p => `${p}_${serial++}`
  const pad = n => '    '.repeat(n)
  // Variables named like namespaces, whose members stay the built-ins' beside
  // them and in their scope (T148): each name once a script, or never.
  const spaces = Object.entries({position: 'str.length(position.top_right)', size: 'str.length(size.tiny)', shape: 'str.length(shape.circle)', location: 'str.length(location.abovebar)', format: 'str.length(format.mintick)',
    xloc: 'str.length(xloc.bar_index)', font: 'str.length(font.family_default)', color: 'color.r(color.red)', syminfo: 'str.length(syminfo.ticker)', timeframe: 'str.length(timeframe.period)', session: '(session.ismarket ? 1 : 2)',
    barstate: '(barstate.isfirst ? 1 : 2)', order: 'order.ascending', math: 'math.max(close, 3)', ta: 'ta.sma(close, 3)', str: 'str.length(str.tostring(close, "#.#"))', dayofweek: 'dayofweek.monday'})
  const named = chance(0.25), shadows = []
  const variable = p => { if (!named || !spaces.length || !chance(0.3)) return fresh(p); const [[name, member]] = spaces.splice(int(spaces.length), 1); shadows.push(member); return name }
  const HELPERS = ['time', 'time_close', 'dayofweek', 'hour', 'time', 'time_close', 'month']

  // What a scope can read, by type; the inner ones copy the outer ones.
  const scope = (from = {num: [], bool: [], str: [], col: []}) => Object.fromEntries(Object.entries(from).map(([k, v]) => [k, [...v]]))
  const top = scope()
  const counters = []

  // -------------------------------------------------------------------------
  // Expressions.

  const test = env => pick([() => `bar_index % ${2 + int(3)} == ${int(2)}`, () => `${num(env, 2)} > ${num(env, 2)}`, () => 'close > open', () => env.bool.length ? pick(env.bool) : 'high > high[1]', () => `bar_index > ${int(12)}`])()

  function num(env, d = 0) {
    const own = env.num.length ? env.num : ['close']
    if (shadows.length && chance(0.15)) return pick(shadows)
    if (d >= 3 || chance(0.35)) return chance(0.75) ? pick(own) : pick([...PRICES, 'bar_index', '1', '2.5'])
    return pick([
      () => `${num(env, d + 1)} ${pick(['+', '-', '*', '+'])} ${num(env, d + 1)}`, () => `(${num(env, d + 1)} / ${pick(['3', '7'])})`,
      () => ta(env, d), () => ta(env, d), () => `math.max(${num(env, d + 1)}, ${num(env, d + 1)})`, () => `nz(${pick(own)}[${1 + int(2)}], ${num(env, d + 1)})`,
      () => `(${test(env)} ? ${num(env, d + 1)} : ${num(env, d + 1)})`, () => `${pick(PRICES)}[${1 + int(3)}]`, () => call(env, 'num', d + 1) ?? pick(own), () => `(${num(env, d + 1)} + 1)[1]`,
    ])()
  }
  const ta = (env, d) => pick([`ta.sma(${num(env, d + 1)}, ${2 + int(3)})`, `ta.ema(${num(env, d + 1)}, 3)`, `ta.cum(1)`, `ta.change(${num(env, d + 1)})`, `ta.highest(${pick(PRICES)}, 3)`, `ta.barssince(${test(env)})`])

  function value(env, type, d = 0) {
    if (type === 'num') return num(env, d)
    const own = env[type]
    if (own.length && chance(0.3)) return pick(own)
    if (chance(0.3)) { const c = call(env, type, d + 1); if (c) return c }
    if (type === 'bool') return pick([() => `${num(env, 2)} > ${num(env, 2)}`, () => `ta.crossover(${pick(PRICES)}, ${num(env, 2)})`, () => `not (${test(env)})`, () => `${test(env)} and ${test(env)}`, () => 'barstate.isfirst or close > open', () => own.length ? `${pick(own)}[1]` : 'close[1] > open'])()
    if (type === 'str') return pick([() => `str.tostring(${num(env, 2)}, "#.##")`, () => `"a" + str.tostring(bar_index)`, () => `(${test(env)} ? "up" : "down")`, () => 'timeframe.period + syminfo.ticker', () => `(${test(env)} ? str.tostring(${num(env, 2)}, "#.#") : na)`, () => `str.format("{0}|{1}", ${num(env, 2)}, bar_index)`])()
    return pick([() => `(${test(env)} ? color.red : color.blue)`, () => `color.new(color.green, bar_index % 90)`, () => `color.rgb(bar_index % 256, 20, 30)`, () => `(${test(env)} ? #102030 : na)`, () => '#a0b0c0'])()
  }

  // -------------------------------------------------------------------------
  // Functions without a request: helpers (g: by what they return).

  const functions = []
  /** A call of one of the helpers returning `type` (a tuple: `types`). */
  function call(env, type, d = 0, only) {
    const f = pick(functions.filter(f => f.type === type && (!only || only(f))))
    if (!f) return undefined
    return `${f.name}(${f.params.map(p => p === 'len' ? pick(['2', '3', '4']) : p === 'on' ? test(env) : num(env, d + 1)).join(', ')})`
  }

  function body(env, own) {
    const lines = []
    if (chance(0.7)) { lines.push('var n = 0', 'n += 1'); env.num.push('n') }
    for (let i = int(3); i > 0; i--) { const v = variable('h'); lines.push(`${v} = ${num(env)}`); env.num.push(v) }
    const k = r()
    if (k < 0.12) { const v = fresh('h'); lines.push(`var ${v} = 0.0`, `if ${test(env)}`, `    ${v} := ${num(env)}`, ...chance(0.5) ? ['else', `    ${v} += 1`] : []); env.num.push(v) }
    else if (k < 0.2) { const v = fresh('h'); lines.push(`${v} = 0.0`, `for i = 0 to ${1 + int(3)}`, `    ${v} += close[i]`); env.num.push(v) }
    else if (k < 0.27) { const v = fresh('h'); lines.push(`${v} = close[${pick(['bar_index % 3', 'bar_index % 4', 'bar_index > 5000 ? -1 : 1', `timeframe.isintraday and bar_index > ${pick(['20', '900', '9000'])} ? 20000 : 1`])}]`); env.num.push(v) }
    else if (k < 0.32) lines.push(`if timeframe.period == "${pick(['60', '15', '1D', '5'])}" and bar_index == ${pick(['3', '30', '700', '90000'])}`, '    runtime.error("stop " + timeframe.period + " " + str.tostring(bar_index))')
    else if (k < 0.37) { const v = fresh('h'); lines.push('a = array.from(close, open)', `${v} = a.get(${pick(['0', '1', 'bar_index % 2', 'bar_index > 4000 ? 2 : 1'])})`); env.num.push(v) }
    else if (k < 0.4) lines.push('log.info("h " + timeframe.period)')
    if (chance(0.25)) { const v = fresh('k'); lines.push(`${v} = ${value(env, 'bool')}`); env.bool.push(v) }
    if (chance(0.15)) { const v = fresh('k'); lines.push(`${v} = ${value(env, 'str')}`); env.str.push(v) }
    return lines
  }

  /**
   * `closed`: without parameters. `bare`: an expression alone, which the engine
   * can lift out of a block (R42). `untyped`: ends in an `if`, so that the type
   * checker does not know its type (no merge of a bool's or a text's na).
   */
  function helper(type = pick(TYPES), closed = chance(0.2), {bare = closed && chance(0.5), untyped = false} = {}) {
    const name = fresh('g'), params = closed ? [] : pick([['x'], ['x'], ['x', 'len'], ['x', 'y'], ['on', 'x']])
    const env = scope(closed ? undefined : chance(0.15) ? top : undefined)
    env.num.push(...params.filter(p => p !== 'on')); if (params.includes('on')) env.bool.push('on')
    if (closed && chance(0.5)) env.num = []
    const lines = bare ? [] : body(env)
    const types = type === 'tuple' ? Array.from({length: 2 + int(5)}, () => pick(['num', 'num', 'bool', 'bool', 'str', 'col'])) : undefined
    // `time` and its like as they are, or a branch of a `?:`.
    const helpers = chance(0.3), helperValue = () => chance(0.7) ? pick(HELPERS) : `${test(env)} ? ${pick(HELPERS)} : ${pick([...HELPERS, 'na', 'x'].filter(n => n !== 'x' || params.includes('x')))}`
    const element = t => { if (t === 'num' && helpers && chance(0.6)) return helperValue(); const v = value(env, t, 1); return v === 'na' ? 'close' : v }
    const single = t => t === 'num' && helpers && chance(0.5) ? helperValue() : value(env, t, 1)
    const ret = types ? `[${types.map(element).join(', ')}]` : single(type)
    if (types && chance(0.2)) lines.push(`if ${test(env)}`, `    ${ret}`, 'else', `    [${types.map(element).join(', ')}]`)
    else if (types && chance(0.4)) { const names = types.map(() => fresh('t')); types.forEach((t, i) => lines.push(`${names[i]} = ${element(t)}`)); lines.push(`[${names.join(', ')}]`) }
    else if (!types && (untyped || !bare && chance(0.15))) lines.push(...type === 'num' && helpers ? [`if ${test(env)}`, `    ${helperValue()}`, 'else', `    ${helperValue()}`] : [`if ${test(env)}`, `    q = ${value(env, type, 1)}`, '    q', 'else', `    q = ${value(env, type, 1)}`, '    q'])
    else lines.push(ret)
    if (/\bna$/.test(lines.at(-1))) lines[lines.length - 1] = lines.at(-1).replace(/\bna$/, 'close')
    out.push(lines.length === 1 && chance(0.5) ? `${name}(${params.join(', ')}) => ${lines[0]}` : [`${name}(${params.join(', ')}) =>`, ...lines.map(l => '    ' + l)].join('\n'))
    functions.push({name, params, type, types, closed, untyped: untyped || lines.some(l => l === 'else')})
  }

  // -------------------------------------------------------------------------
  // The request.

  const symbol = () => pick(['syminfo.tickerid', 'syminfo.tickerid', 'syminfo.tickerid', '"TWSE:2330"', '"TWSE:2317"', '""', '"TPEX:6488"', ...chance(0.1) ? ['"TWSE:9999"'] : []])
  const timeframe = extra => pick(['"60"', '"60"', '"15"', '"5"', '"1D"', '"30"', '"1W"', '"D"', 'timeframe.period', '""', '"M"', ...extra ?? []])
  const options = () => pick(['', '', '', ', barmerge.gaps_off, barmerge.lookahead_off', ', barmerge.gaps_off, barmerge.lookahead_on', ', lookahead = barmerge.lookahead_on', ', barmerge.gaps_off, barmerge.lookahead_off, true', ', ignore_invalid_symbol = true'])

  /**
   * The operand: its text, its kind for the statistics, and for a tuple its
   * types. `local`: lines to put ahead of the request (a local of the block).
   */
  function operand(env, type, lazy) {
    const lines = []
    // The tuple of a function of numbers and candles alone, taken apart and
    // given whole (`projectTimeTupleRequest`): only in a function.
    if (type === 'tuple' && chance(inside)) {
      const g = fresh('g'), own = {...scope(), num: ['close', 'high', 'low']}, body = [], n = 2 + int(3)
      if (chance(0.4)) { body.push('    var n = 0', '    n += 1'); own.num.push('n') }
      if (chance(0.5)) { body.push(`    m = ${numeric(own)}`); own.num.push('m') }
      const types = Array.from({length: n}, () => chance(0.8) ? 'num' : 'bool')
      out.push([`${g}() =>`, ...body, `    [${types.map(t => t === 'num' ? numeric(own) : `${numeric(own)} > ${numeric(own)}`).join(', ')}]`].join('\n'))
      const names = types.map(() => fresh('d'))
      lines.push(`[${names.join(', ')}] = ${g}()`)
      if (chance(0.12)) env.num.push(names[types.indexOf('num')] ?? 'close')
      return {text: `[${names.join(', ')}]`, types, kind: 'time', lines}
    }
    // A bool or a text in a lazy operand: only one of no known type runs (R43).
    if (lazy && (type === 'bool' || type === 'str') && chance(0.9)) {
      if (!functions.some(f => f.type === type && f.untyped)) helper(type, chance(0.4), {untyped: true, bare: false})
      return {text: call(env, type, 0, f => f.untyped), kind: 'untyped', lines}
    }
    if (type === 'tuple') {
      const f = pick(functions.filter(f => f.type === 'tuple')) ?? (helper('tuple'), functions.at(-1))
      const args = () => f.params.map(p => p === 'len' ? '3' : p === 'on' ? test(env) : num(env, 1)).join(', ')
      if (chance(0.6)) return {text: `${f.name}(${args()})`, types: f.types, kind: 'call', lines}
      if (chance(0.5)) {
        const names = f.types.map(() => fresh('d'))
        lines.push(`[${names.join(', ')}] = ${f.name}(${args()})`)
        const read = chance(0.4)
        if (read) env[f.types[0]].push(names[0])
        return {text: `[${names.join(', ')}]`, types: f.types, kind: f.closed ? 'timetuple' : 'taken', lines}
      }
      const types = Array.from({length: 2 + int(3)}, () => pick(['num', 'num', 'bool', 'str', 'col']))
      return {text: `[${types.map(t => value(env, t, 1)).join(', ')}]`, types, kind: 'literal', lines}
    }
    const k = r()
    if (k < 0.45) { if (!functions.some(f => f.type === type)) helper(type); return {text: call(env, type), kind: 'call', lines} }
    if (k < 0.55) { if (!functions.some(f => f.type === type && f.closed)) helper(type, true); return {text: call(env, type, 0, f => f.closed), kind: 'closed', lines} }
    if (k < 0.7) { const v = fresh('l'); lines.push(`${v} = ${value(env, type)}`); return {text: v, kind: 'local', lines} }
    if (k < 0.8 && counters.length && type === 'num') return {text: `${pick(counters)} + ${pick(['0', 'bar_index', 'close'])}`, kind: 'counter', lines}
    if (k < 0.86) return {text: pick({num: ['close', 'bar_index', 'close * 2', 'high - low', 'close[1]', '5', 'time', 'close[bar_index % 3]'], bool: ['close > open', 'true', 'barstate.isfirst', 'bar_index % 2 == 0'], str: ['syminfo.tickerid', '"x"', 'timeframe.period', 'syminfo.ticker + "!"'], col: ['#102030', 'close > open ? #ff0000 : #00ff00', 'close > open ? color.red : color.lime']}[type]), kind: 'plain', lines}
    return {text: value(env, type), kind: 'expr', lines}
  }

  // How often the operand of a site in a function is such a tuple.
  let inside = 0
  const numeric = env => pick([() => pick(env.num), () => `ta.ema(${pick(env.num)}, ${2 + int(3)})`, () => `${pick(env.num)} - ${pick(env.num)}[${1 + int(2)}]`, () => `math.max(${pick(env.num)}, open)`, () => 'ta.highest(high, 3)', () => `nz(${pick(env.num)}[1], 2)`, () => `(${pick(env.num)} > open ? ${pick(env.num)} : syminfo.mintick)`, () => 'volume / 3', () => 'ta.cum(1)', () => 'timeframe.multiplier'])()

  /** `request.security(...)` of an operand, with the site's tag. */
  function request(env, place, type, extra) {
    const o = operand(env, type, /ternary|and\.or|if\.value/.test(place))
    return {...o, tag: `//@ ${place} ${o.types ? 'tuple' : type} ${o.kind}`, text: `request.security(${symbol()}, ${timeframe(extra)}, ${o.text}${options()})`}
  }

  // The value of a site, or of the function it is in, as something of `type`.
  const show = []
  function use(env, name, type, level = 0) {
    // Seldom read by what follows: an operand that leads to another request is
    // refused (phase F).
    if (level > 0 || chance(0.12)) env[type].push(name)
    if (level === 0) show.push({name, type})
  }

  /** A declaration of the request's value: lines, and the names with their types. */
  function declaration(env, place, type, extra) {
    const q = request(env, place, type, extra)
    if (q.types) {
      const names = q.types.map(() => chance(0.08) ? '_' : fresh('r'))
      return {lines: [q.tag, ...q.lines, `[${names.join(', ')}] = ${q.text}`], names: names.map((n, i) => [n, q.types[i]]).filter(([n]) => n !== '_')}
    }
    const v = fresh('r')
    const text = type === 'num' && chance(0.25) ? pick([`${q.text} * 2 + 1`, `nz(${q.text}[1], -1)`, `math.max(${q.text}, 1)`]) : chance(0.06) ? `${q.text}[1]` : q.text
    return {lines: [q.tag, ...q.lines, `${v} = ${text}`], names: [[v, type]]}
  }

  const START = {num: '0.0', bool: 'false', str: '""', col: 'color.gray'}, WORD = {num: 'float', bool: 'bool', str: 'string', col: 'color'}
  /** Variables of the level around a block, which the block assigns. */
  function targets(names, indent) { return names.map(([, t]) => { const v = fresh('o'); return {v, t, line: `${indent}${WORD[t]} ${v} = ${START[t]}`} }) }

  // -------------------------------------------------------------------------
  // Statements around the sites.

  function statement(env, level, indent) {
    const k = r(), p = pad(indent)
    if (level === 0 && (k < 0.25 || !counters.length)) {
      if (!counters.length || chance(0.25)) { const v = fresh('c'); out.push(`var ${v} = ${pick(['0', '0', '5'])}`); counters.push(v); env.num.push(v) }
      return [`${pick(counters)} += ${pick(['1', '1', '2', '10'])}`]
    }
    if (k < 0.25) { const v = fresh('m'); env.num.push(v); return [`${p}var ${v} = 0`, `${p}${v} += ${pick(['1', '2'])}`] }
    if (k < 0.5) { const t = pick(['num', 'num', 'num', 'bool', 'str', 'col']), e = value(env, t), v = t === 'num' ? variable('v') : fresh('v'); env[t].push(v); return [`${p}${WORD[t]} ${v} = ${e}`] }
    if (k < 0.62 && functions.length) { const f = pick(functions.filter(f => f.type !== 'tuple')); if (f) { const c = call(env, f.type); if (chance(0.6)) return [p + c]; const v = fresh('u'); return [`${p}${v} = ${c}`] } }
    if (k < 0.72) {
      const own = env.num.filter(n => /^[cvm]_/.test(n) && (level === 0 || !counters.includes(n)))
      if (own.length) return [`${p}if ${test(env)}`, `${p}    ${pick(own)} ${pick([':=', '+='])} ${num(env)}`, ...chance(0.4) ? [`${p}else`, `${p}    ${pick(own)} += 1`] : []]
    }
    if (k < 0.78) { const v = fresh('s'), i = fresh('i'), e = num(env, 2); env.num.push(v); return [`${p}${v} = 0.0`, `${p}for ${i} = 0 to ${1 + int(3)}`, `${p}    ${v} += close[${i}] + ${e}`] }
    if (k < 0.84) { const v = fresh('w'), a = num(env, 1), b = num(env, 1); env.num.push(v); return [`${p}${v} = switch bar_index % 3`, `${p}    0 => ${a} + 0`, `${p}    1 => ${b} + 0`, `${p}    => 1.5`] }
    if (k < 0.88 && level === 0) { const v = fresh('q'); return [`var ${v} = array.new<float>(0)`, `${v}.push(${num(env)})`, `if ${v}.size() > 5`, `    ${v}.shift()`] }
    if (k < 0.92) return [`${p}if ${test(env)}`, `${p}    log.info("g " + timeframe.period)`]
    if (k < 0.94 && level === 0) { const v = fresh('v'); return [`${v} = close[${pick(['bar_index % 3', 'bar_index > 600 ? 10001 : 0', 'timeframe.isintraday and bar_index > 100 ? -1 : 0'])}]`] }
    const v = fresh('v'), e = num(env); env.num.push(v)
    return [`${p}var ${v} = ${e}`]
  }

  /** Up to `n` statements at a level. */
  const some = (env, level, indent, n) => Array.from({length: int(n + 1)}, () => statement(env, level, indent)).flat()

  // -------------------------------------------------------------------------
  // The places.

  /**
   * A place gives the lines of the statement(s) with the site, at `level`
   * (0: the script's body; 1: a function's), assigning variables of that level.
   */
  const block = (env, level, indent, place, type, wrap, extra) => {
    const inner = scope(env), before = some(inner, level + 1, indent + 1, 2)
    const d = declaration(inner, place, type, extra)
    const vars = targets(d.names, pad(indent))
    const after = some(inner, level + 1, indent + 1, 2)
    const q = pad(indent + 1)
    const lines = [...vars.map(v => v.line), ...wrap(env, pad(indent), [...before, ...d.lines.map(l => q + l), ...vars.map((v, i) => v.t === 'num' && chance(0.3) ? `${q}${v.v} += ${d.names[i][0]}` : `${q}${v.v} := ${d.names[i][0]}`), ...after])]
    for (const v of vars) use(env, v.v, v.t, level)
    return lines
  }
  /** A site as (part of) an expression of a declaration. */
  const within = (env, level, indent, place, type, make) => {
    const q = request(env, place, type === 'tuple' ? 'num' : type)
    const v = fresh('e'), t = type === 'tuple' ? 'num' : type, p = pad(indent)
    const made = make(q.text, t, env)
    const lines = [p + q.tag, ...q.lines.map(l => p + l), ...(Array.isArray(made) ? made.map((l, i) => i === 0 ? `${p}${v} = ${l}` : p + l) : [`${p}${WORD[made.type ?? t]} ${v} = ${made.text ?? made}`])]
    use(env, v, made.type ?? t, level)
    return lines
  }
  const plainValue = (env, t) => value(env, t, 2)
  const places = {
    'top': (env, l, i, t) => { const d = declaration(env, 'top', t); for (const [n, ty] of d.names) use(env, n, ty, l); return d.lines.map(x => pad(i) + x) },
    'if.then': (env, l, i, t) => block(env, l, i, 'if.then', t, (e, p, b) => [`${p}if ${test(e)}`, ...b, ...chance(0.5) ? [`${p}else`, ...some(scope(e), l + 1, i + 1, 2), `${p}    ${fresh('z')} = 1`] : []]),
    'if.else': (env, l, i, t) => block(env, l, i, 'if.else', t, (e, p, b) => [`${p}if ${test(e)}`, ...some(scope(e), l + 1, i + 1, 2), `${p}    ${fresh('z')} = 1`, `${p}else`, ...b]),
    'if.elseif': (env, l, i, t) => block(env, l, i, 'if.elseif', t, (e, p, b) => [`${p}if ${test(e)}`, ...some(scope(e), l + 1, i + 1, 1), `${p}    ${fresh('z')} = 1`, `${p}else if ${test(e)}`, ...b, ...chance(0.5) ? [`${p}else`, `${p}    ${fresh('z')} = 2`] : []]),
    'if.nested': (env, l, i, t) => { const lines = block(env, l, i, 'if.nested', t, (e, p, b) => [`${p}if ${test(e)}`, ...some(scope(e), l + 1, i + 1, 1), `${p}    if ${test(e)}`, ...b.map(x => '    ' + x), ...chance(0.5) ? [`${p}    else`, `${p}        ${fresh('z')} = 1`] : []]); return lines },
    'if.test': (env, l, i, t) => {
      const q = request(env, 'if.test', t === 'tuple' ? 'num' : t), v = fresh('o'), p = pad(i), c = condition(q.text, t)
      const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}float ${v} = 0`, `${p}if ${c}`, `${p}    ${v} := ${num(env, 1)}`, ...some(scope(env), l + 1, i + 1, 1), ...chance(0.5) ? [`${p}else`, `${p}    ${v} := 2`] : []]
      use(env, v, 'num', l); return lines
    },
    'elseif.test': (env, l, i, t) => {
      const q = request(env, 'elseif.test', t === 'tuple' ? 'num' : t), v = fresh('o'), p = pad(i), c = condition(q.text, t)
      if (/\)\[1\]/.test(q.text)) return places['if.test'](env, l, i, t)
      const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}float ${v} = 0`, `${p}if ${test(env)}`, `${p}    ${v} := 1`, `${p}else if ${c}`, `${p}    ${v} := ${num(env, 1)}`, ...chance(0.5) ? [`${p}else`, `${p}    ${v} := 2`] : []]
      use(env, v, 'num', l); return lines
    },
    'for.body': (env, l, i, t) => block(env, l, i, 'for.body', t, (e, p, b) => [`${p}for ${fresh('i')} = 0 to ${1 + int(2)}`, ...b]),
    'for.if': (env, l, i, t) => { const k = fresh('i'); return block(env, l, i, 'for.if', t, (e, p, b) => [`${p}for ${k} = 0 to 2`, `${p}    if ${k} ${pick(['== 1', '> 0', '< 2'])}`, ...b.map(x => '    ' + x), ...chance(0.3) ? [`${p}        break`] : []]) },
    'for.frames': (env, l, i, t) => { const k = fresh('i'), f = fresh('f'); return block(env, l, i, 'for.frames', t, (e, p, b) => [`${p}for ${k} = 0 to 1`, `${p}    ${f} = ${k} == 0 ? "60" : "15"`, ...b.map(x => x.replace(/request\.security\(([^,]+), [^,]+,/, (_, s) => `request.security(${s}, ${f},`))]) },
    'forin.body': (env, l, i, t) => block(env, l, i, 'forin.body', t, (e, p, b) => [`${p}for ${fresh('x')} in array.from(1, 2)`, ...b]),
    'while.body': (env, l, i, t) => { const k = fresh('i'), p = pad(i), late = chance(0.12); return [`${p}${k} = 0`, ...block(env, l, i, 'while.body', t, (e, p, b) => [`${p}while ${k} < 2`, ...late ? [] : [`${p}    ${k} += 1`], ...b, ...late ? [`${p}    ${k} += 1`] : []])] },
    'switch.chain': (env, l, i, t) => block(env, l, i, 'switch.chain', t, (e, p, b) => [`${p}switch`, `${p}    ${test(e)} =>`, ...some(scope(e), l + 2, i + 2, 1), `${p}        ${fresh('z')} = 1`, `${p}    ${test(e)} =>`, ...b.map(x => '    ' + x), ...chance(0.5) ? [`${p}    =>`, `${p}        ${fresh('z')} = 2`] : []]),
    'switch.statement': (env, l, i, t) => {
      const v = fresh('o'), p = pad(i), ty = t === 'tuple' ? 'num' : t, q = request(env, 'switch.statement', ty)
      const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}${WORD[ty]} ${v} = ${START[ty]}`, `${p}switch bar_index % 3`, `${p}    0 => ${v} := ${q.text}`, `${p}    1 => ${v} := ${plainValue(env, ty)}`]
      use(env, v, ty, l); return lines
    },
    'switch.value': (env, l, i, t) => within(env, l, i, 'switch.value', t, (q, ty, e) => [`switch bar_index % 3`, `    0 => ${plainValue(e, ty)}`, `    1 => ${q}`, `    => ${plainValue(e, ty)}`]),
    'switch.of': (env, l, i, t) => within(env, l, i, 'switch.of', t, (q, ty, e) => ty === 'col' ? {text: `${q} == color.red ? 1 : 2`, type: 'num'} : [`switch ${ty === 'num' ? `int(${q}) % 3` : q}`, `    ${ty === 'num' ? '0' : ty === 'bool' ? 'true' : '"up"'} => ${plainValue(e, ty)}`, `    => ${plainValue(e, ty)}`]),
    'switch.test': (env, l, i, t) => within(env, l, i, 'switch.test', t, (q, ty, e) => [`switch`, `    ${test(e)} => ${plainValue(e, ty)}`, `    ${condition(q, ty)} => ${plainValue(e, ty)}`, `    => ${plainValue(e, ty)}`]),
    'ternary': (env, l, i, t) => within(env, l, i, 'ternary', t, (q, ty, e) => chance(0.5) ? `${test(e)} ? ${q} : ${plainValue(e, ty)}` : `${test(e)} ? ${plainValue(e, ty)} : ${test(e)} ? ${q} : ${plainValue(e, ty)}`),
    'and.or': (env, l, i, t) => within(env, l, i, 'and.or', t, (q, ty, e) => ({text: `${test(e)} ${pick(['and', 'or'])} ${condition(q, ty)}`, type: 'bool'})),
    'if.value': (env, l, i, t) => within(env, l, i, 'if.value', t, (q, ty, e) => [`if ${test(e)}`, `    ${q}`, 'else', `    ${plainValue(e, ty)}`]),
    'if.statements': (env, l, i, t) => within(env, l, i, 'if.statements', t, (q, ty, e) => { const z = fresh('z'); return [`if ${test(e)}`, `    ${z} = ${plainValue(e, ty)}`, `    ${z}`, 'else', `    ${z} = 1`, `    ${q}`] }),
    'if.iife': (env, l, i, t) => {
      const ty = t === 'tuple' ? 'num' : t, v = fresh('o'), p = pad(i), z = fresh('z'), q = request(env, 'if.iife', ty)
      const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}${WORD[ty]} ${v} = ${START[ty]}`, `${p}${v} := if ${test(env)}`, `${p}    ${z} = 1`, `${p}    ${q.text}`, `${p}else`, `${p}    ${plainValue(env, ty)}`]
      use(env, v, ty, l); return lines
    },
    'for.value': (env, l, i, t) => within(env, l, i, 'for.value', t, (q, ty, e) => [`for ${fresh('i')} = 0 to 1`, ...ty === 'num' && chance(0.5) ? [`    ${fresh('z')} = ${num(e, 2)}`] : [], `    ${q}`]),
    'argument': (env, l, i, t) => within(env, l, i, 'argument', t, (q, ty, e) => pick(ty === 'num' ? [`math.max(${num(e, 2)}, ${q})`, `nz(${q}, 1) + ${num(e, 2)}`, `ta.sma(${q}, 2)`, `math.avg(${q}, close, ${num(e, 2)})`] : ty === 'bool' ? [`not ${q}`, `(${q} ? true : false)`, `ta.barssince(${q}) > 1`] : ty === 'str' ? [`str.upper(${q})`, `${q} + "."`, `str.replace(${q}, "a", "b")`] : [`color.new(${q}, 40)`, `color.rgb(color.r(${q}), 1, 2)`])),
    'user.argument': (env, l, i, t) => { const f = pick(functions.filter(f => f.type === 'num' && f.params.includes('x'))); if (!f || !['num', 'tuple'].includes(t)) return places['argument'](env, l, i, t); return within(env, l, i, 'user.argument', t, (q, ty, e) => `${f.name}(${f.params.map(p => p === 'x' ? q : p === 'len' ? '2' : p === 'on' ? test(e) : num(e, 2)).join(', ')})`) },
    'array.from': (env, l, i, t) => within(env, l, i, 'array.from', t, (q, ty, e) => chance(0.5) ? `array.from(${q}, ${plainValue(e, ty)}).get(${pick(['0', '1'])})` : `array.last(array.from(${plainValue(e, ty)}, ${q}))`),
    'object.new': (env, l, i, t) => { const ty = t === 'tuple' ? 'num' : t; const o = fresh('b'), p = pad(i), v = fresh('e'), q = request(env, 'object.new', ty), field = {num: 'n', bool: 'b', str: 's', col: 'c'}[ty]; const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}${o} = Box.new(${field} = ${q.text})`, `${p}${v} = ${o}.${field}`]; use(env, v, ty, l); objects = true; return lines },
    'field.set': (env, l, i, t) => { const ty = t === 'tuple' ? 'num' : t; const o = fresh('b'), p = pad(i), v = fresh('e'), q = request(env, 'field.set', ty), field = {num: 'n', bool: 'b', str: 's', col: 'c'}[ty]; const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}${o} = Box.new()`, `${p}${o}.${field} := ${q.text}`, `${p}${v} = ${o}.${field}`]; use(env, v, ty, l); objects = true; return lines },
    'history': (env, l, i, t) => within(env, l, i, 'history', t, (q, ty) => `${q}[${pick(['1', '1', '2'])}]`),
    'assign': (env, l, i, t) => { const ty = t === 'tuple' ? 'num' : t, v = fresh('o'), p = pad(i), q = request(env, 'assign', ty); const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}var ${WORD[ty]} ${v} = ${START[ty]}`, `${p}${v} ${ty === 'num' && chance(0.5) ? '+=' : ':='} ${q.text}`]; use(env, v, ty, l); return lines },
    'var': (env, l, i, t) => { const ty = t === 'tuple' ? 'num' : t, v = fresh('o'), p = pad(i), q = request(env, 'var', ty); const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}var ${WORD[ty]} ${v} = ${q.text}`]; use(env, v, ty, l); return lines },
    'once': (env, l, i, t) => block(env, l, i, 'once', t, (e, p, b) => [`${p}once`, ...b]),
    'push': (env, l, i, t) => { if (t !== 'num' && t !== 'tuple') return places['array.from'](env, l, i, t); const a = fresh('a'), p = pad(i), v = fresh('e'), q = request(env, 'push', 'num'); const lines = [p + q.tag, ...q.lines.map(x => p + x), `${p}${a} = array.new<float>(0)`, `${p}${a}.push(${q.text})`, `${p}${v} = ${a}.get(0)`]; use(env, v, 'num', l); return lines },
  }
  let objects = false
  /** A condition made of a value. */
  function condition(text, t) { return t === 'bool' ? text : t === 'str' ? `str.length(${text}) > ${1 + int(4)}` : t === 'col' ? `${text} != color.red` : `${text} > ${pick(['50', 'close', '3'])}` }

  // Outputs and the functions' own places.
  const outputs = {
    'plot': (env, t) => { const q = request(env, 'plot', t === 'tuple' ? 'num' : t); return [q.tag, ...q.lines, t === 'bool' ? `plot(${q.text} ? 1 : 0)` : t === 'str' ? `plot(str.length(${q.text}))` : t === 'col' ? `plot(close, color = ${q.text})` : `plot(${q.text})`] },
    'plot.color': (env, t) => { const q = request(env, 'plot.color', t === 'tuple' ? 'num' : t); return [q.tag, ...q.lines, t === 'col' ? `bgcolor(${q.text})` : `plot(close, color = ${condition(q.text, t)} ? color.red : ${chance(0.5) ? 'na' : 'color.blue'})`] },
    'log': (env, t) => { const q = request(env, 'log', t === 'tuple' ? 'str' : t); return [q.tag, ...q.lines, `log.info(${t === 'str' || t === 'tuple' ? q.text : t === 'col' ? `str.tostring(color.r(${q.text}))` : `str.tostring(${q.text})`})`] },
  }

  /**
   * A function with a site in it, and the statements that call it: directly
   * (once or more, with counters in between), from another function, in a
   * block, a loop, a switch, an operand of `?:`, with its own value.
   */
  function inFunction(type, inner = pick(Object.keys(places).filter(p => p !== 'once'))) {
    const name = fresh('f'), method = chance(0.08)
    const params = method ? ['Box this', 'float x'] : pick([['x'], ['x'], ['x', 'y'], ['x', 'bool on']])
    const names = params.map(p => p.split(' ').at(-1)).filter(p => p !== 'this')
    const env = scope(chance(0.2) ? top : undefined)
    env.num.push(...names.filter(n => n !== 'on')); if (names.includes('on')) env.bool.push('on')
    const lines = []
    if (method) { objects = true; lines.push('    w = this.n'); env.num.push('w') }
    if (chance(0.7)) { lines.push('    var n = 0', '    n += 1'); env.num.push('n') }
    lines.push(...some(env, 1, 1, 2))
    const known = Object.fromEntries(TYPES.slice(0, 4).map(t => [t, env[t].length]))
    const before = {...env, ...Object.fromEntries(TYPES.slice(0, 4).map(t => [t, [...env[t]]]))}
    const place = (env, inner, type) => lines.push(...places[inner](env, 1, 1, type).map(l => l.replace(/^(\s*)\/\/@ (\S+)/, '$1//@ fn/$2')))
    inside = inner === 'top' ? 0.7 : 0.1
    place(env, inner, type)
    // What is called behind a request has a call path of its own (R47): a
    // second request, a helper that counts.
    if (chance(0.15)) { place(before, pick(['top', 'top', 'if.then', 'switch.value', 'for.body']), pick(TYPES)); for (const t of TYPES.slice(0, 4)) env[t].push(...before[t].filter(n => /^[reo]_/.test(n) && !env[t].includes(n))) }
    inside = 0
    let behind
    if (chance(0.4)) { const f = pick(functions.filter(f => f.type === 'num' && f.params.length)); if (f) { behind = fresh('h'); lines.push(`    ${behind} = ${call(env, 'num', 0, g => g === f)}`); env.num.push(behind) } }
    if (chance(0.5)) lines.push(`    ${fresh('z')} = 1`)
    lines.push(...some(env, 1, 1, 1))
    // The value: what the site gave, as itself, in an expression, a branch.
    const got = TYPES.slice(0, 4).flatMap(t => env[t].slice(known[t]).filter(n => /^[reo]_/.test(n)).map(n => [n, t]))
    const [v, ty] = got.length ? pick(got) : ['x', 'num']
    const k = r()
    let tail, returns = ty
    if (k < 0.45) tail = [`    ${v}`]
    else if (k < 0.6 && got.length > 1 && chance(0.7)) { const two = got.slice(0, 2 + int(2)); tail = [`    [${two.map(([n]) => n).join(', ')}]`]; returns = two.map(([, t]) => t) }
    else if (k < 0.75 && ty === 'num') tail = [`    ${v} + ${behind ?? pick(env.num)}`]
    else if (k < 0.9) tail = [`    if ${test(env)}`, `        ${v}`, '    else', `        ${ty === 'num' ? v + ' + 1' : v}`]
    else tail = [`    out_${serial} = ${v}`]
    lines.push(...tail)
    out.push([`${method ? 'method ' : ''}${name}(${params.join(', ')}) =>`, ...lines].join('\n'))
    let callee = args => method ? `Box.new(${num(top, 2)}).${name}(${num(args, 1)})` : `${name}(${names.map(n => n === 'on' ? test(args) : num(args, 1)).join(', ')})`
    if (method) { const o = fresh('b'); out.push(`${o} = Box.new(n = ${num(top, 1)})`); callee = args => `${o}.${name}(${num(args, 1)})` }
    // Another function around it.
    if (!method && !Array.isArray(returns) && chance(0.35)) {
      const g = fresh('f'), deep = chance(0.4), own = {...scope(), num: ['x']}
      out.push([`${g}(x) =>`, ...chance(0.5) ? ['    var n = 0', '    n += 1'] : [], `    a_${serial} = ${callee(own)}`, ...deep ? [`    b_${serial} = ${callee(own)}`] : [], `    a_${serial}${deep && returns === 'num' && chance(0.6) ? ` + b_${serial}` : ''}`].join('\n'))
      serial++
      const plain = callee
      callee = args => chance(0.7) ? `${g}(${num(args, 1)})` : plain(args)
    }
    // The calls.
    for (let n = 1 + int(3); n > 0; n--) {
      const c = callee(top), form = Array.isArray(returns) ? 'tuple' : pick(['plain', 'plain', 'plain', 'if', 'for', 'ternary', 'switch', 'operand'])
      if (form === 'tuple') { const vs = returns.map(() => fresh('y')); out.push(`[${vs.join(', ')}] = ${c}`); vs.forEach((v, i) => use(top, v, returns[i])) }
      else {
        const v = fresh('y'), W = WORD[returns]
        if (form === 'plain') out.push(`${v} = ${c}`)
        else if (form === 'if') out.push(`${W} ${v} = ${START[returns]}`, `if ${test(top)}`, `    ${v} := ${c}`)
        else if (form === 'for') out.push(`${W} ${v} = ${START[returns]}`, `for ${fresh('i')} = 0 to 1`, `    ${v} := ${c}`)
        else if (form === 'ternary') out.push(`${W} ${v} = ${test(top)} ? ${c} : ${plainValue(top, returns)}`)
        else if (form === 'switch') out.push(`${v} = switch bar_index % 2`, `    0 => ${c}`, `    => ${plainValue(top, returns)}`)
        else out.push(returns === 'num' ? `${v} = ${c} + ${num(top, 2)}` : `${v} = ${c}`)
        use(top, v, returns)
      }
      out.push(...some(top, 0, 0, 2))
    }
  }

  // -------------------------------------------------------------------------
  // The script.

  const all = [...Object.keys(places), ...Object.keys(outputs), ...Object.keys(places).filter(p => p !== 'once').map(p => 'fn/' + p)]
  const at = Math.floor(index / TYPES.length), order = [all[at % all.length], TYPES[index % TYPES.length]]
  const start = out.length
  if (chance(0.3)) helper('num', true)
  for (let i = 1 + int(3); i > 0; i--) helper()
  out.push(...some(top, 0, 0, 6))
  const sites = 1 + int(4)
  const where = int(sites)
  for (let s = 0; s < sites; s++) {
    const [place, type] = s === where ? order : [pick(all), pick(TYPES)]
    if (place.startsWith('fn/')) inFunction(type, place.slice(3))
    else if (outputs[place]) out.push(...outputs[place](top, type))
    else out.push(...places[place](top, 0, 0, type))
    if (chance(0.15)) helper()
    if (chance(0.08)) inFunction('tuple', 'top')
    out.push(...some(top, 0, 0, 6))
  }
  // An identical request in the same block, or not quite.
  if (chance(0.12)) {
    const e = pick(['ta.sma(close, 3)', 'ta.ema(high - low, 4) + 1', 'close * 2', 'close > open', 'ta.change(close, 2)']), v = [fresh('r'), fresh('r')], t = pick(['"60"', '"15"'])
    out.push(`${v[0]} = request.security(syminfo.tickerid, ${t}, ${e})`, ...some(top, 0, 0, 2), `${v[1]} = request.security(syminfo.tickerid, ${t}, ${e})`)
    for (const n of v) use(top, n, e.includes('>') ? 'bool' : 'num')
  }
  if (objects) out.splice(start, 0, 'type Box\n    float n = 1\n    bool b\n    string s = "s"\n    color c = #010203')
  // What came of it: numbers and colours as plots, texts and bools too.
  for (const {name, type} of show.slice(0, 24)) out.push(type === 'num' ? `plot(${name})` : type === 'bool' ? `plot(${name} ? 1 : 0)` : type === 'col' ? `plot(close, color = ${name})` : `log.info("${name} " + ${name})`)
  for (const c of counters.slice(0, 3)) out.push(`plot(${c})`)
  for (const v of top.num.filter(n => /^[vw]_/.test(n) && chance(0.3)).slice(0, 6)) out.push(`plot(${v})`)
  return out.join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const [seed = 1, count = stats ? 2000 : 3] = args.map(Number)
  const seen = new Map(), kinds = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(script + '\n// ' + '-'.repeat(60)); continue }
    for (const [place, type, kind] of tags(script)) {
      seen.set(place, {...seen.get(place), [type]: (seen.get(place)?.[type] ?? 0) + 1})
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
    }
  }
  if (stats) {
    console.log(`${'place'.padEnd(26)}${TYPES.map(t => t.padStart(7)).join('')}`)
    for (const [place, counts] of [...seen].sort(([a], [b]) => a < b ? -1 : 1)) console.log(`${place.padEnd(26)}${TYPES.map(t => String(counts[t] ?? 0).padStart(7)).join('')}`)
    console.log([...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join('  '))
  }
}
