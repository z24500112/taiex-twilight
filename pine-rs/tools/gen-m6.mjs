// SPDX-License-Identifier: AGPL-3.0-only
//
// Libraries (DESIGN.md §1.17), `indicator(timeframe=)` (§1.18) and the odds and
// ends of M6: `request.footprint()`, requests in the condition of a `while`,
// `switch` and `if` with statements behind a `?:`, computed offsets of what is
// no variable.
//
// A script here is a text of a script and its libraries (libraries.cjs). It
// imports one to three of them, some of which import others; what they export
// (functions with every kind of body, overloads, methods, types, enums,
// constants) is used at every place a value may stand. Every fourth one is a
// script of an earlier generator whose functions, methods, types and enums have
// moved to a library of one or two layers.
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts them.
//
//   node pine-rs/tools/gen-m6.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m6.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m6.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import {generateScript as requests} from './gen-m3a.mjs'
import {generateScript as positions} from './gen-m3b.mjs'
import {generateScript as drawings} from './gen-m4a.mjs'
import {generateScript as core} from './gen-m4b.mjs'
import {generateScript as objects} from './gen-phase5.mjs'
import {generateScript as orders} from './gen-m5.mjs'
const {joinLibraries} = createRequire(import.meta.url)('./libraries.cjs')

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))
export const EARLIER = {m3a: requests, m3b: positions, m4a: drawings, m4b: core, phase5: objects, m5: orders}

/**
 * What a library may export. `code(k, L)`: its lines, `k` a number for its
 * names, `L` how the library itself says another of its own names. `num`,
 * `bool`, `str`: expressions of the script that use it, `a` the prefix
 * (`alias.`), `x` a number of the script. `say`: statements.
 */
export const EXPORTS = {
  plain: {code: k => `export plain${k}(float x, int n) => ta.sma(x, n) + K${k} + base${k}[1]`, num: (a, k, x) => [`${a}plain${k}(${x}, 2)`, `${a}plain${k}(n = 3, x = ${x})`]},
  count: {code: k => `export count${k}() =>\n    var n = 0\n    n += 1\n    n`, num: (a, k) => [`${a}count${k}()`]},
  keep: {code: k => `export keep${k}(float x) =>\n    var float most = na\n    varip int hits = 0\n    if na(most) or x > most\n        most := x\n        hits += 1\n    most + hits`, num: (a, k, x) => [`${a}keep${k}(${x})`]},
  history: {code: k => `export hist${k}(float src, int n = 2) => src - nz(src[n], src[1])`, num: (a, k, x) => [`${a}hist${k}(${x})`, `${a}hist${k}(${x}, 3)`, `${a}hist${k}(${x}, bar_index % 3)`]},
  defaults: {code: k => `export dflt${k}(float x, int n = 3, float m = 0.5, string s = "ab", bool on = true) => on ? ta.ema(x, n) * m + str.length(s) : x`, num: (a, k, x) => [`${a}dflt${k}(${x})`, `${a}dflt${k}(${x}, m = 2)`, `${a}dflt${k}(${x}, 2, 1.5, "q", false)`, `${a}dflt${k}(${x}, on = bar_index % 2 == 0)`]},
  tuple: {code: k => `export pair${k}(float x) =>\n    d = x - nz(x[1], x)\n    [x + d, d > 0]`, say: (a, k, x, v) => [`[${v}a, ${v}b] = ${a}pair${k}(${x})\nplot(${v}b ? ${v}a : 0)`]},
  overload: {code: k => `export over${k}(int x) => x * 10\nexport over${k}(float x) => x + 0.5\nexport over${k}(string x) => str.length(x)\nexport over${k}(float x, float y) => x * y`, num: (a, k, x) => [`${a}over${k}(3)`, `${a}over${k}(${x})`, `${a}over${k}("abcd")`, `${a}over${k}(${x}, 2.0)`, `${a}over${k}(bar_index)`]},
  method: {code: k => `export method half${k}(float this, int div = 2) => this / div + ta.change(this)\nexport method total${k}(array<float> this) =>\n    s = 0.0\n    for v in this\n        s += v\n    s`,
    num: (a, k, x) => [`${a}half${k}(${x})`, `${a}total${k}(array.from(${x}, 1.0))`], say: (a, k, x, v) => [`float ${v} = ${x}\nplot(${v}.half${k}())\nplot(${v}.half${k}(4))`, `${v} = array.from(${x}, close)\nplot(${v}.total${k}())`]},
  type: {code: k => `export type Box${k}\n    float v\n    int q = 7\n    string s = "z"\n    array<float> list\nexport make${k}(float v) => Box${k}.new(v, list = array.from(v, v * 2))\nexport method grow${k}(Box${k} this, float more) =>\n    this.v += more\n    this.q += 1\n    this\nexport read${k}(Box${k} b) => na(b) ? -1.0 : b.v + b.q`,
    num: (a, k, x) => [`${a}read${k}(${a}make${k}(${x}))`, `${a}make${k}(${x}).v`, `${a}read${k}(${a}Box${k}.new(${x}, 2))`, `${a}make${k}(${x}).grow${k}(1).q`],
    say: (a, k, x, v) => [`var ${a}Box${k} ${v} = ${a}Box${k}.new(${x})\n${v}.v += 1\n${v}.grow${k}(2)\nplot(${v}.v + ${v}.q)\nplot(nz(${v}[1].v))`, `${v} = ${a}make${k}(${x})\n${v}c = ${v}.copy()\n${v}c.q := 1\nplot(${v}.q * 10 + ${v}c.q)\nplot(${v}.list.last())`,
      `var ${v} = array.new<${a}Box${k}>()\n${v}.push(${a}make${k}(${x}))\nif ${v}.size() > 3\n    ${v}.shift()\nplot(${v}.first().v)`, `type ${v}T\n    ${a}Box${k} b\n    int n = 1\n${v} = ${v}T.new(${a}make${k}(${x}))\nplot(${v}.b.v + ${v}.n)`]},
  nested: {code: k => `type Inner${k}\n    float w = 2\nexport type Outer${k}\n    Inner${k} i\n    float x\nexport wrap${k}(float x) => Outer${k}.new(Inner${k}.new(x), x + 1)\nexport method sum${k}(Outer${k} this) => this.i.w + this.x`,
    num: (a, k, x) => [`${a}wrap${k}(${x}).sum${k}()`, `${a}wrap${k}(${x}).i.w`], say: (a, k, x, v) => [`${v} = ${a}wrap${k}(${x})\n${v}.i.w := 5\nplot(${v}.sum${k}())`]},
  enum: {code: k => `export enum Mode${k}\n    one = "First"\n    two\n    three = "3rd"\nexport of${k}(Mode${k} m) => switch m\n    Mode${k}.one => 1\n    Mode${k}.two => 2\n    => 3`,
    num: (a, k, x) => [`${a}of${k}(${a}Mode${k}.two)`, `${a}of${k}(${x} > 100 ? ${a}Mode${k}.one : ${a}Mode${k}.three)`], str: (a, k) => [`str.tostring(${a}Mode${k}.one)`, `str.tostring(${a}Mode${k}.two)`],
    say: (a, k, x, v) => [`${v} = input.enum(${a}Mode${k}.two, "m")\nplot(${a}of${k}(${v}))\nplot(${v} == ${a}Mode${k}.two ? 1 : 0)`, `var ${v} = ${a}Mode${k}.one\nif ${x} > ${x}[1]\n    ${v} := ${a}Mode${k}.three\nplot(${a}of${k}(${v}))`]},
  constant: {code: k => `const int LIMIT${k} = 5\nconst string NAME${k} = "nm"\nfloat RATE${k} = 0.25\nexport limit${k}() => LIMIT${k}\nexport name${k}() => NAME${k}\nexport rate${k}(float x) => x * RATE${k} + LIMIT${k}`, num: (a, k, x) => [`${a}rate${k}(${x})`, `math.min(bar_index, ${a}limit${k}())`, `ta.sma(${x}, ${a}limit${k}())`], str: (a, k) => [`${a}name${k}()`]},
  request: {code: k => `export req${k}(simple string tf, float x) => request.security(syminfo.tickerid, tf, close * K${k}) - x\nexport weekly${k}() => request.security(syminfo.tickerid, "W", ta.sma(close, 2) + K${k})\nexport both${k}(string tf) =>\n    [a, b] = request.security(syminfo.tickerid, tf, [high, ta.ema(low, 3)], lookahead = barmerge.lookahead_on)\n    a - b`,
    num: (a, k, x) => [`${a}req${k}("D", ${x})`, `${a}weekly${k}()`, `${a}both${k}("W")`]},
  lower: {code: k => `export inside${k}(string tf) =>\n    a = request.security_lower_tf(syminfo.tickerid, tf, close)\n    a.size() > 0 ? a.max() : na`, num: (a, k) => [`${a}inside${k}("30")`]},
  data: {code: k => `export money${k}() => request.financial(syminfo.tickerid, "TOTAL_REVENUE", "FQ")\nexport paid${k}() => request.dividends(syminfo.tickerid, dividends.gross, barmerge.gaps_off, barmerge.lookahead_off, true)`, num: (a, k) => [`nz(${a}money${k}())`, `nz(${a}paid${k}())`]},
  draw: {code: k => `export mark${k}(float y, string s) => label.new(bar_index, y, s)\nexport trail${k}(float y) =>\n    var line l = na\n    if bar_index % 5 == 0\n        l := line.new(bar_index, y, bar_index + 1, y)\n    if not na(l)\n        l.set_x2(bar_index)\n    na(l) ? 0.0 : l.get_y1()`,
    num: (a, k, x) => [`${a}trail${k}(${x})`], say: (a, k, x, v) => [`if bar_index % 4 == 0\n    ${a}mark${k}(${x}, "m")`, `var label ${v} = na\nif barstate.isfirst\n    ${v} := ${a}mark${k}(${x}, "v")\n${v}.set_x(bar_index)`]},
  loops: {code: k => `export loop${k}(float x, int n) =>\n    s = 0.0\n    for i = 0 to n\n        if i == 2\n            continue\n        s += nz(x[i]) * i\n    j = 0\n    while j < n and s > 0\n        j += 1\n        s -= 1\n    s + j`, num: (a, k, x) => [`${a}loop${k}(${x}, 3)`, `${a}loop${k}(${x}, bar_index % 4)`]},
  helper: {code: k => `scale${k}(float x) => x * K${k}\ndeep${k}(float x) =>\n    var float last = 0\n    last := last * 0.5 + scale${k}(x)\n    last\nexport chain${k}(float x) => deep${k}(x) + deep${k}(x + 1) + scale${k}(2)`, num: (a, k, x) => [`${a}chain${k}(${x})`]},
  globals: {code: k => `var float sum${k} = 0\nsum${k} += 1\nstep${k} = bar_index % 3\nexport glob${k}() => sum${k} + step${k} * 10 + nz(step${k}[1])`, num: (a, k) => [`${a}glob${k}()`]},
  strings: {code: k => `export text${k}(float x, string f = "#.#") => str.tostring(x, f) + (barstate.isfirst ? "!" : "")\nexport parts${k}(string s) => array.size(str.split(s, ","))`, str: (a, k, x) => [`${a}text${k}(${x})`, `${a}text${k}(${x}, "#")`], num: (a, k) => [`${a}parts${k}("a,b,c")`]},
  collections: {code: k => `export arr${k}(float x) =>\n    var a = array.new<float>()\n    a.push(x)\n    if a.size() > 4\n        a.shift()\n    a\nexport maps${k}(string key, float x) =>\n    var m = map.new<string, float>()\n    m.put(key, x)\n    m\nexport mat${k}(float x) => matrix.new<float>(2, 2, x)`,
    num: (a, k, x) => [`${a}arr${k}(${x}).avg()`, `array.sum(${a}arr${k}(${x}))`, `${a}maps${k}("a", ${x}).get("a")`, `${a}mat${k}(${x}).avg()`], say: (a, k, x, v) => [`for [i, e] in ${a}arr${k}(${x})\n    if i == 1\n        log.info(str.tostring(e))`]},
  bools: {code: k => `export up${k}(float x) => ta.crossover(x, ta.sma(x, 3))\nexport since${k}(bool c) => ta.barssince(c)\nexport first${k}() => barstate.isfirst or barstate.isnew[1]`, bool: (a, k, x) => [`${a}up${k}(${x})`, `${a}first${k}()`], num: (a, k, x) => [`nz(${a}since${k}(${x} > ${x}[1]))`]},
  branches: {code: k => `export pick${k}(float x, int way) =>\n    if way == 0\n        t = x * 2\n        t + 1\n    else if way == 1\n        ta.sma(x, 2)\n    else\n        switch\n            x > 100 => x - 100\n            x > 50 => na\n            => 0.0`, num: (a, k, x) => [`nz(${a}pick${k}(${x}, bar_index % 3))`, `${a}pick${k}(${x}, 0)`]},
  colors: {code: k => `export tint${k}(float x) => x > 100 ? color.new(color.red, 40) : color.from_gradient(x, 0, 100, color.green, color.blue)`, say: (a, k, x) => [`plot(${x}, color = ${a}tint${k}(${x}))`, `bgcolor(${a}tint${k}(${x}))`]},
  footprint: {code: k => `export poc${k}(int ticks) =>\n    footprint fp = request.footprint(ticks)\n    na(fp) ? 0.0 : fp.poc().up_price() + fp.rows().size()`, num: (a, k) => [`${a}poc${k}(20)`]},
  void: {code: k => `export note${k}(string s) =>\n    if bar_index % 7 == 0\n        log.info(s)\nexport fill${k}(array<float> a, float x) =>\n    a.push(x)`, say: (a, k, x, v) => [`${a}note${k}("n")`, `var ${v} = array.new<float>()\n${a}fill${k}(${v}, ${x})\nplot(${v}.size())`]},
}
export const PLACES = ['plot', 'variable', 'history', 'var', 'if', 'for', 'while', 'function', 'method', 'operand', 'tuple', 'ternary', 'and', 'arm', 'array', 'ta', 'field', 'argument', 'text', 'reassign', 'elseif', 'forin', 'switched', 'nestedf', 'title', 'intrabar']

/** Statements that put the number `e` at a place; `v`: a new name. */
export const place = {
  plot: (e, v) => `plot(${e})`,
  variable: (e, v) => `${v} = ${e}\nplot(${v})`,
  history: (e, v) => `${v} = ${e}\nplot(nz(${v}[1]) + nz((${e})[2]))`,
  var: (e, v) => `var float ${v} = ${e}\n${v} += 1\nplot(${v})`,
  if: (e, v) => `${v} = 0.0\nif bar_index % 3 != 1\n    ${v} := ${e}\nelse\n    ${v} -= 1\nplot(${v})`,
  for: (e, v) => `${v} = 0.0\nfor ${v}i = 1 to 3\n    ${v} += ${e} * ${v}i\nplot(${v})`,
  while: (e, v) => `${v} = 0\n${v}s = 0.0\nwhile ${v} < 2\n    ${v} += 1\n    ${v}s += ${e}\nplot(${v}s)`,
  function: (e, v) => `${v}(float p) =>\n    q = ${e}\n    q + p\nplot(${v}(1) + ${v}(2))`,
  method: (e, v) => `method ${v}(float this) => this + ${e}\nplot(close.${v}())`,
  operand: (e, v) => `plot(request.security(syminfo.tickerid, "W", ${e}))`,
  tuple: (e, v) => `[${v}, ${v}2] = request.security("TWSE:2317", "D", [${e}, close])\nplot(${v} + ${v}2)`,
  ternary: (e, v) => `plot(close > open ? ${e} : -1)`,
  and: (e, v) => `plot(close > open and ${e} > 0 or bar_index == 2 ? 1 : 0)`,
  arm: (e, v) => `${v} = switch bar_index % 3\n    0 => ${e}\n    1 =>\n        ${v}t = ${e}\n        ${v}t * 2\n    => 0.0\nplot(${v})`,
  array: (e, v) => `${v} = array.from(${e}, 1.0)\n${v}.push(${e})\nplot(${v}.sum())`,
  ta: (e, v) => `plot(ta.sma(${e}, 3) + ta.highest(${e}, 2))`,
  field: (e, v) => `type ${v}T\n    float f = 1\n${v} = ${v}T.new(${e})\n${v}.f += ${e}\nplot(${v}.f)`,
  argument: (e, v) => `plot(math.max(${e}, nz(${e}, 1), 0))`,
  text: (e, v) => `log.info("{0}", str.tostring(${e}, "#.##"))`,
  reassign: (e, v) => `${v} = 1.0\n${v} := ${v} + ${e}\n${v} *= 2\nplot(${v})`,
  elseif: (e, v) => `${v} = if bar_index % 4 == 0\n    ${e}\nelse if ${e} > 100\n    2.0\nelse\n    ${e} / 2\nplot(${v})`,
  forin: (e, v) => `${v} = 0.0\nfor ${v}x in array.from(1.0, 2.0)\n    ${v} += ${v}x * ${e}\nplot(${v})`,
  switched: (e, v) => `${v} = bar_index % 5 == 0 ? 1.0 : switch bar_index % 2\n    0 => ${e}\n    => 3.0\nplot(${v})`,
  nestedf: (e, v) => `${v}a(int n) => ${e} + n\n${v}b(int n) =>\n    if n > 0\n        ${v}a(n)\n    else\n        0.0\nplot(${v}b(1) + ${v}b(bar_index % 2))`,
  title: (e, v) => `label.new(bar_index, ${e}, str.tostring(${e}))`,
  intrabar: (e, v) => `${v} = request.security_lower_tf(syminfo.tickerid, "60", ${e})\nplot(${v}.size() > 0 ? ${v}.last() : na)`,
}

/** The source of a library of these exports, numbered; `extra`: more of its lines, imports first. */
export function library(name, items, imports = [], extra = []) {
  const out = ['//@version=6', `library("${name}")`, ...imports]
  for (const [form, k] of items) {
    if (/\bK\d/.test(EXPORTS[form].code(k))) out.push(`const int K${k} = ${k % 5 + 2}`)
    if (/\bbase\d/.test(EXPORTS[form].code(k))) out.push(`base${k} = close * 2`)
    out.push(EXPORTS[form].code(k))
  }
  return [...out, ...extra].join('\n') + '\n'
}

/** A script's blocks: a line without indentation and what is indented behind it. */
const blocks = lines => lines.reduce((out, l) => { if (/^\S/.test(l) || !out.length) out.push([l]); else out.at(-1).push(l); return out }, [])
const words = text => new Set(text.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/gm, ' ').match(/(?<![.\w])[A-Za-z_]\w*/g))

/**
 * Moves the functions, methods, types and enums of a script that need nothing
 * else of it to a library; with `two` those the others use to one that this one
 * imports.
 */
export function moved(source, {two = false, alias = 'lb'} = {}) {
  const lines = source.split('\n'), head = lines.findIndex(l => /^\s*(indicator|strategy)\(/.test(l))
  if (head < 0 || /^\s*(import|library|export)\b/m.test(source)) return undefined
  const all = blocks(lines.slice(head + 1)), found = []
  const own = new Map()
  for (const b of all) {
    const text = b.join('\n')
    const f = /^(method\s+)?([A-Za-z_]\w*)(?:<[^>]*>)?\(([^\n]*)\)\s*=>/.exec(b[0]), t = /^(type|enum)\s+([A-Za-z_]\w*)\s*$/.exec(b[0])
    const item = f ? {kind: f[1] ? 'method' : 'function', name: f[2]} : t ? {kind: t[1], name: t[2]} : undefined
    found.push({...item, lines: b, text, words: words(text)})
    const names = item ? [item.name] : /^(?:var(?:ip)?\s+)?(?:(?:const|simple|series|input)\s+)?(?:[\w.]+(?:<[^>=]*>)?(?:\[\])?\s+)?([A-Za-z_]\w*)\s*=[^=>]/.exec(b[0])?.slice(1, 2) ?? (/^\[([^\]]*)\]\s*=/.exec(b[0])?.[1].split(',').map(s => s.trim()) ?? [])
    for (const n of names) own.set(n, [...own.get(n) ?? [], found.at(-1)])
  }
  let movable = new Set(found.filter(b => b.kind))
  // Several of a name go together, and what needs a value of the script stays.
  for (let before = -1; before !== movable.size;) {
    before = movable.size
    for (const b of [...movable]) {
      const uses = [...b.words].filter(w => own.has(w) && w !== b.name)
      const params = words(/^\S*?\(([^\n]*)\)\s*=>/.exec(b.lines[0])?.[1] ?? '')
      const inside = new Set([...b.text.matchAll(/^\s+(?:var(?:ip)?\s+)?(?:[\w.]+(?:<[^>=]*>)?\s+)?([A-Za-z_]\w*)\s*=[^=>]/gm)].map(m => m[1]))
      if (uses.some(w => !params.has(w) && !inside.has(w) && own.get(w).some(o => !movable.has(o))) || own.get(b.name).some(o => !movable.has(o))) movable.delete(b)
    }
  }
  if (!movable.size) return undefined
  const of = new Map([...movable].map(b => [b.name, b])), rest = found.filter(b => !movable.has(b))
  const inner = new Set()
  if (two) for (const b of movable) for (const w of b.words) if (w !== b.name && of.has(w)) for (const o of own.get(w)) inner.add(o)
  // What an inner one needs is there too.
  for (let before = -1; before !== inner.size;) { before = inner.size; for (const b of [...inner]) for (const w of b.words) if (of.has(w)) for (const o of own.get(w)) inner.add(o) }
  const methods = new Set([...movable].filter(b => b.kind === 'method').map(b => b.name))
  // The names of the moved ones where they are not a member, a parameter's name or a new variable.
  const prefixed = (text, prefix, names) => text.split(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/.*)/).map((part, i) => i % 2 ? part
    : part.replace(/(?<![.\w#])[A-Za-z_]\w*/g, (w, at, all) => names(w) && !/^\s*=[^=>]/.test(all.slice(at + w.length)) ? `${prefix}.${w}` : w)).join('')
  const exported = b => ['export ' + b.lines[0], ...b.lines.slice(1)].join('\n').replace(/\n+$/, '')
  const inInner = w => of.has(w) && inner.has(of.get(w)), outer = [...movable].filter(b => !inner.has(b))
  const scripts = lines.slice(0, head + 1)
  const libraries = {}
  scripts.push(...outer.length ? [`import U/Moved/1 as ${alias}`] : [], ...inner.size ? [`import U/Inner/3 as ${alias}2`] : [])
  if (outer.length) libraries['U/Moved/1'] = ['//@version=6', 'library("Moved")', ...inner.size ? ['import U/Inner/3 as nn'] : [], ...outer.map(b => prefixed(exported(b), 'nn', inInner))].join('\n') + '\n'
  if (inner.size) libraries['U/Inner/3'] = ['//@version=6', 'library("Inner")', ...[...inner].map(exported)].join('\n') + '\n'
  for (const b of rest) scripts.push(prefixed(prefixed(b.lines.join('\n'), alias, w => of.has(w) && !inInner(w)), alias + '2', w => inInner(w)))
  return {source: joinLibraries(scripts.join('\n'), libraries), count: movable.size, layers: inner.size && outer.length ? 2 : 1, methods: methods.size}
}

export function generateScript(rnd, index = 0) {
  const int = n => Math.floor(rnd() * n), one = list => list[int(list.length)], chance = p => rnd() < p
  const out = [], tag = (subject, form, detail = '-') => out.push(`//@ ${subject} ${form} ${detail}`)
  if (index % 4 === 3) {
    const names = Object.keys(EARLIER), name = names[Math.floor(index / 4) % names.length]
    for (let i = 0; i < 12; i++) {
      const base = EARLIER[name](rnd, Math.floor(index / 4) + i), made = moved(base, {two: chance(0.5)})
      if (made) return made.source.replace(/^(\/\/ ?@version.*)$/m, `$1\n//@ moved ${name} ${made.layers}\n//@ movedcount ${Math.min(made.count, 9)} -`)
    }
  }
  const forms = Object.keys(EXPORTS), libraries = {}, imports = [], known = []
  const total = 1 + int(3)
  let k = 0
  for (let i = 0; i < total; i++) {
    const items = Array.from({length: 2 + int(4)}, () => [one(forms), k++])
    // The first one always has the form whose turn it is.
    if (i === 0) items[0][0] = forms[index % forms.length]
    const name = `Lib${i}`, at = `U/${name}/${1 + int(9)}`, extra = [], inside = []
    // One that wraps what an earlier one exports.
    const earlier = one(known.filter(w => !w.wrapped))
    if (earlier && chance(0.6)) {
      inside.push(`import ${earlier.at} as in${i}`)
      for (const [form, n] of earlier.items) {
        const e = EXPORTS[form].num?.(`in${i}.`, n, 'x')
        if (!e || chance(0.3)) continue
        extra.push(`export wrap${n}w${i}(float x) => ${one(e)}`)
        known.push({wrapped: true, name: `wrap${n}w${i}`, library: i, form})
      }
      tag('layers', 'two', earlier.items.length)
    }
    libraries[at] = library(name, items, inside, extra)
    const alias = chance(0.75) ? one(['a', 'zz', 'lib', 'close2', `m${i}`]) + i : ''
    imports.push(`import ${at}${alias ? ' as ' + alias : ''}`)
    tag('alias', alias ? 'given' : 'none')
    known.push({at, items, prefix: (alias || name) + '.'})
  }
  const strategy = chance(0.12), study = !strategy && chance(0.25)
  if (study) tag('study', 'timeframe')
  if (strategy) tag('declared', 'strategy')
  const declared = strategy ? `strategy("t", pyramiding = 2)` : `indicator("t"${chance(0.5) ? ', overlay = true' : ''}${study ? `, timeframe = ${one(['"W"', '"D"', '"60"', '"M"', '"120"', '""', '"2D"', '"15"'])}${chance(0.7) ? `, timeframe_gaps = ${one(['true', 'false'])}` : ''}` : ''}${chance(0.08) ? ', dynamic_requests = false' : ''}${chance(0.06) ? ', max_bars_back = 50' : ''}${chance(0.06) ? ', calc_bars_count = 20' : ''})`
  const wrapped = known.filter(w => w.wrapped), direct = known.filter(w => !w.wrapped)
  const x = () => one(['close', 'open', 'high', 'hl2', 'volume', 'src', 'src', 'close[1]', '(close - open)'])
  const prefixOf = i => direct[i].prefix
  /** A number a library gives. */
  const value = (depth = 0) => {
    if (wrapped.length && chance(0.25)) { const w = one(wrapped); tag('wrapped', w.form); return `${prefixOf(w.library)}${w.name}(${x()})` }
    for (let i = 0; i < 20; i++) {
      const l = one(direct), [form, n] = one(l.items), e = EXPORTS[form]
      if (e.num) { tag('use', form); return one(e.num(l.prefix, n, depth < 1 && chance(0.2) ? value(depth + 1) : x())) }
      if (e.bool) { tag('use', form); return `(${one(e.bool(l.prefix, n, x()))} ? 1 : 0)` }
    }
    return 'close'
  }
  let v = 0
  const name = () => chance(0.05) ? one(['Lib0x', 'plain', 'base0', 'K0', 'most', 'last']) + v++ : `v${v++}`
  const say = text => out.push(text)
  say('src = close + nz(close[1])')
  // The one whose turn it is, at the place whose turn it is.
  const first = direct[0], [form, n] = first.items[0], made = EXPORTS[form], where = PLACES[Math.floor(index / forms.length) % PLACES.length]
  if (made.num) { tag('at', where, form); say(place[where](one(made.num(first.prefix, n, x())), name())) }
  if (made.say) { tag('say', form); say(one(made.say(first.prefix, n, x(), name()))) }
  if (made.str) { tag('use', form, 'str'); say(`log.info(${one(made.str(first.prefix, n, x()))})`) }
  if (made.bool) { tag('use', form, 'bool'); say(`plotshape(${one(made.bool(first.prefix, n, x()))})`) }
  for (let i = 2 + int(5); i > 0; i--) {
    const what = rnd()
    if (what < 0.6) { const p = one(PLACES); tag('place', p); say(place[p](value(), name())) }
    else if (what < 0.85) {
      const l = one(direct), [form, n] = one(l.items), e = EXPORTS[form]
      if (e.say) { tag('say', form); say(one(e.say(l.prefix, n, x(), name()))) }
      else if (e.str) { tag('use', form, 'str'); say(`log.info(${one(e.str(l.prefix, n, x()))})`) }
      else if (e.bool) { tag('use', form, 'bool'); say(`plotshape(${one(e.bool(l.prefix, n, x()))})`) }
    } else if (what < 0.9) { tag('odd', 'while'); const w = name(); say(`${w} = 0\nwhile ${w} < 4 and ${w} < request.security(syminfo.tickerid, ${one(['"W"', '"D"', '"60"'])}, ${one(['math.round(close) % 5', 'close > open ? 3 : 1', 'ta.sma(close, 2) > open ? 2 : 4'])})\n    ${w} += 1\nplot(${w})`) }
    else if (what < 0.95) { tag('odd', 'footprint'); const w = name(); say(`${w} = request.footprint(${one([1, 10, 50])}${chance(0.5) ? ', ' + one([70, 30, 100]) + ', ' + one([300, 150]) : ''})\nplot(na(${w}) ? na : ${w}.${one(['delta()', 'poc().down_price()', 'vah().up_price()', 'rows().size()', 'val().total_volume()'])})`) }
    else { tag('odd', 'offset'); const w = name(); say(`${w}(bool b) => b ? 1 : 0\nplot(${w}(barstate.isfirst[bar_index % 3]) + ${w}(barstate.islast[1]))`) }
  }
  if (strategy) say(`if ${one(['bar_index % 5 == 1', `${value()} > 0`])}\n    strategy.entry("L", strategy.long)\nif bar_index % 7 == 0\n    strategy.close("L")\nplot(strategy.equity)`)
  // Some with the declaration behind the imports.
  const top = chance(0.15) ? [...imports, declared] : [declared, ...imports]
  return joinLibraries(['//@version=6', ...top, ...out].join('\n'), libraries)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form, detail] of tags(script)) for (const k of [`${subject} ${form}`, ...subject === 'at' ? [`  form ${detail}`] : []]) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k}: ${n}`)
}
