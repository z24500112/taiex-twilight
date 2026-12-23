// SPDX-License-Identifier: AGPL-3.0-only
//
// Statements about the order in which a statement's calls run, added at the
// end of the scripts of gen-phase6.mjs (and so of the generators built on it):
//   - functions that write a list of the whole script, called left of an
//     argument whose calls are hoisted and read that list: every argument's
//     record keeps its place (DESIGN-M3.md R36);
//   - the built-in variables of `ta` with a state as arguments (`ta.sma(ta.pvt,
//     2)`) inside `else if` chains, if and switch values, loops and functions:
//     hoisted ahead of the whole statement of the script's body (R39).
// gen-phase6.mjs could write both, but nearly never did: of 3,000 scripts 9
// had the second in an `else if`, 2 the first. It draws from a generator of
// its own, seeded by the script: what a seed gave before is still what it
// starts with.

/** The lines to add to a script; none for some. */
export function orderTail(script) {
  let h = 2166136261
  for (let i = 0; i < script.length; i++) h = Math.imul(h ^ script.charCodeAt(i), 16777619) >>> 0
  const r = () => {
    h = h + 0x6d2b79f5 | 0
    let t = Math.imul(h ^ h >>> 15, 1 | h)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const out = []
  if (chance(0.45)) effects()
  if (chance(0.45)) variables()
  return out

  function condition() { return pick(['bar_index % 3 == 0', 'bar_index % 2 == 1', 'close > open', 'bar_index % 5 < 3', 'high > high[1]', 'bar_index > 20', 'false']) }

  function effects() {
    const list = 'zqa'
    out.push(`var ${list} = array.new_float(0)`)
    const push = chance(0.5) ? `${list}.push(x)` : `array.push(${list}, x)`
    out.push('zqf(x) =>', `    if ${list}.size() > 30`, `        ${list}.clear()`, `    ${push}`, `    ${pick(['x', `x + ${list}.size()`, `array.size(${list}) * 1.0`, `nz(${list}.last())`])}`)
    out.push('zqg(x, y) => x * 2 + y')
    const number = () => pick(['close', '1', '0', 'bar_index', 'open - close', 'hl2'])
    const left = () => pick([() => `zqf(${number()})`, () => `zqf(${number()}) * 0`, () => `(zqf(${number()}) + 1)`, () => `(${condition()} ? zqf(${number()}) : 0)`, () => `${list}.size() * 1`, () => `array.size(${list}) + ${number()}`])()
    const right = () => pick([() => `ta.sma(zqf(${number()}), 2)`, () => `ta.ema(array.size(${list}), 3)`, () => `ta.highest(${list}.size(), 2)`, () => `ta.sma(${list}.size() * 1.5, 2)`, () => `ta.change(zqf(${number()}))`])()
    const call = d => pick([
      () => `math.max(${left()}, ${right()})`, () => `math.avg(${left()}, 1, ${right()})`, () => `nz(${left()}, ${right()})`, () => `nz(zqf(${number()}) * na, ${right()})`,
      () => `zqg(${left()}, ${right()})`, () => `ta.sma(${left()}, int(${right()} * 0) + 2)`, () => `array.from(${left()}, ${right()} * 1.0).get(${pick(['0', '1'])})`,
      () => `str.length(str.format("{0}|{1}", ${left()}, ${right()}))`, () => `math.max(${right()} - (${right()} - 1), ${left()})`,
      () => `(${condition()} ? math.max(${left()}, ${right()}) : ${right()})`, () => d ? `math.max(${call(0)}, ${right()})` : `math.min(${left()}, ${right()})`,
      () => d ? `zqf(${call(0)})` : `math.max(${right()}, ${left()})`,
    ])()
    const terms = Array.from({length: 2 + Math.floor(r() * 3)}, () => call(1))
    out.push(`zqo = ${terms[0]}`)
    for (const t of terms.slice(1)) out.push(chance(0.3) ? `if ${condition()}\n    zqo += ${t}` : `zqo += ${t}`)
    out.push('plot(nz(zqo) + zqa.size())')
  }

  function variables() {
    const variable = () => pick(['ta.obv', 'ta.pvt', 'ta.accdist', 'ta.wad', 'ta.nvi', 'ta.pvi'])
    const value = () => pick([() => `ta.sma(${variable()}, ${pick(['2', '3'])})`, () => `ta.ema(${variable()}, 2)`, () => `nz(${variable()})`, () => `ta.change(${variable()})`, () => '1', () => 'close'])()
    const test = () => chance(0.3) ? `ta.sma(${variable()}, 2) > ta.sma(${variable()}, 3)` : condition()
    const chain = (pad, line) => {
      const lines = [`${pad}if ${test()}`, `${pad}    ${line()}`]
      for (let n = 1 + Math.floor(r() * 2); n > 0; n--) lines.push(`${pad}else if ${test()}`, `${pad}    ${line()}`)
      if (chance(0.6)) lines.push(`${pad}else`, `${pad}    ${line()}`)
      return lines
    }
    // A value whose every branch is one expression is a `?:`, a longer one an IIFE.
    const values = (pad, wide) => chain(pad, () => wide && chance(0.5) ? `zqt = ${value()}\n${pad}    zqt + 1` : value())
    out.push('zqx = 0.0')
    for (let n = 1 + Math.floor(r() * 2); n > 0; n--) pick([
      () => out.push(...chain('', () => `zqx ${pick([':=', '+='])} ${value()}`)),
      () => out.push(`if ${condition()}`, ...chain('    ', () => `zqx := ${value()}`)),
      () => { const v = `zqv${n}`, lines = values('', true); lines[0] = `${v} = ${lines[0]}`; out.push(...lines, `zqx += nz(${v})`) },
      () => { const v = `zqs${n}`; out.push(`${v} = switch`, `    ${test()} => ${value()}`, `    ${test()} => ${value()}`, `    => ${value()}`, `zqx += nz(${v})`) },
      () => out.push(`for zqi = 0 to 1`, `    if zqi == 0`, `        zqx += 1`, `    else if ${test()}`, `        zqx += ${value()}`),
      () => { const f = `zqh${n}`; out.push(`${f}(n) =>`, '    y = 0.0', ...chain('    ', () => `y := ${value()}`), '    y + n', `zqx += nz(${f}(1))`) },
    ])()
    out.push('plot(zqx)')
  }
}
