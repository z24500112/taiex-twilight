// SPDX-License-Identifier: AGPL-3.0-only
//
// The history of a call that gives a string, a colour, a label, an object or a
// collection (`str.tostring(x)[1]`, `label.new(…)[1]`, `f(x)[1]`; DESIGN.md §4
// T167, the engine 65b48543 of 2026-12-22): recorded every bar like a number's,
// at the top level, in branches, loops, functions, switch and if values, as an
// argument, na before the first bar. Added at the end of the scripts of
// gen-phase5.mjs and gen-phase6.mjs (and so of the generators built on them).
// It draws from a generator of its own, seeded by the script: what a seed gave
// before is still what it starts with.

/** The lines to add to a script; none for most. */
export function historyTail(script) {
  let h = 374761393
  for (let i = 0; i < script.length; i++) h = Math.imul(h ^ script.charCodeAt(i), 16777619) >>> 0
  const r = () => {
    h = h + 0x6d2b79f5 | 0
    let t = Math.imul(h ^ h >>> 15, 1 | h)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  if (!chance(0.35)) return []
  const out = [], plots = (script.match(/\bplot\w*\(/g) ?? []).length
  // The plot budget (64) belongs to the script; a label shows the values.
  const show = text => plots + out.filter(l => l.startsWith('plot(')).length < 50 && chance(0.5)
    ? out.push(`plot(str.length(${text}))`) : out.push(`label.new(bar_index, 1, ${text})`)
  const test = () => pick(['close > open', 'bar_index % 2 == 0', 'bar_index % 3 == 1', 'high > high[1]', 'bar_index > 4'])
  const number = () => pick(['bar_index', 'close', 'open - close', 'bar_index % 5', 'hl2', 'high'])
  const n = () => pick(['1', '1', '1', '2', '3', '0'])
  out.push('yqs(x) => str.tostring(x)', 'yqc(x) => color.new(color.red, x)', 'yqa(x) => array.from(x, x + 1)')
  out.push('type YqT', '    float v = 0', '    string s = "s"', 'yqt(x) => YqT.new(x, str.tostring(x))')
  const string = () => pick([() => `str.tostring(${number()})[${n()}]`, () => `yqs(${number()})[${n()}]`, () => `str.format("{0}/{1}", ${number()}, bar_index)[${n()}]`,
    () => `str.upper(yqs(${number()}))[${n()}]`, () => `str.tostring(${number()})[bar_index % 3]`])()
  const statement = (pad, k) => pick([
    () => { out.push(`${pad}yq${k} = ${string()}`); return `yq${k}` },
    () => { out.push(`${pad}yq${k} = nz(${string()}, "first")`); return `yq${k}` },
    () => { out.push(`${pad}yq${k} = ${test()} ? ${string()} : "z"`); return `yq${k}` },
    () => { out.push(`${pad}yq${k} = ${pick(['color.new(color.blue, bar_index % 90)', 'yqc(bar_index % 90)', 'color.rgb(bar_index % 200, 1, 2)'])}[${n()}]`); return `str.tostring(color.t(yq${k})) + str.tostring(color.r(yq${k}))` },
    () => { out.push(`${pad}yq${k} = ${pick([`array.from(${number()}, 2.5)`, `yqa(${number()})`])}[${n()}]`); return `(na(yq${k}) ? "none" : str.tostring(array.get(yq${k}, 0)))` },
    () => { out.push(`${pad}yq${k} = yqt(${number()})[${n()}]`); return `(na(yq${k}) ? "none" : yq${k}.s)` },
    () => { out.push(`${pad}yq${k} = label.new(bar_index, ${number()}, "h" + str.tostring(bar_index))[${n()}]`, `${pad}${pick([`label.set_y(yq${k}, 7)`, `label.delete(yq${k})`, `label.set_text(yq${k}, "old")`])}`); return `label.get_text(yq${k})` },
  ])()
  let k = 0
  for (let i = 1 + Math.floor(r() * 4); i > 0; i--) {
    const form = pick(['top', 'top', 'if', 'for', 'function', 'switch', 'value', 'call'])
    k++
    if (form === 'top') show(statement('', k))
    else if (form === 'if') {
      out.push(`var string yqo${k} = "."`, `if ${test()}`)
      const v = statement('    ', k)
      out.push(`    yqo${k} := ${v}`)
      if (chance(0.5)) { out.push(chance(0.5) ? 'else' : `else if ${test()}`); out.push(`    yqo${k} := ${string()}`) }
      show(`yqo${k}`)
    } else if (form === 'for') {
      out.push(`string yqo${k} = ""`, `for yqi${k} = 0 to ${pick(['1', '2'])}`)
      const v = statement('    ', k)
      out.push(`    yqo${k} := yqo${k} + ${v} + str.tostring(yqi${k} * bar_index)[1]`)
      show(`yqo${k}`)
    } else if (form === 'function') {
      out.push(`yqf${k}(x) =>`, '    var yqn = 0', '    yqn += 1')
      const v = statement('    ', k)
      out.push(`    ${v} + str.tostring(yqn)[1]${chance(0.4) ? ' + str.tostring(x)[1]' : ''}`)
      if (chance(0.4)) { out.push(`string yqo${k} = "-"`, `if ${test()}`, `    yqo${k} := yqf${k}(${number()})`); show(`yqo${k}`) } else show(`yqf${k}(${number()})`)
      if (chance(0.4)) show(`yqf${k}(${number()})[1]`)
    } else if (form === 'switch') { out.push(`yq${k} = switch bar_index % 3`, `    0 => ${string()}`, `    1 => ${string()}`, `    => ${chance(0.5) ? string() : '"d"'}`); show(`yq${k}`) }
    else if (form === 'value') { out.push(`yq${k} = if ${test()}`, `    yqt${k} = ${number()}`, `    str.tostring(yqt${k})[1]`, 'else', `    ${string()}`); show(`yq${k}`) }
    else show(pick([`str.replace(${string()}, "1", "x")`, `yqs(str.length(${string()}))`, `nz(${string()}, "q") + "!"`]))
  }
  return out
}
