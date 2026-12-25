// SPDX-License-Identifier: AGPL-3.0-only
//
// Names and scopes the generators did not write (DESIGN.md §4): two `for … in`
// loops that declare one name (T171), variables named like a namespace beside
// its members (T148), `time`, `dayofweek` and the like as the value of a
// function, a branch, a switch or a loop and in tuples (T149), functions that
// count called in the bounds of loops (T173). Added at the end
// of the scripts of gen-phase5.mjs and gen-phase6.mjs (and so of the generators
// built on them), drawn from a generator of its own like gen-history.mjs.

const SPACES = {position: 'str.length(position.top_right)', size: 'str.length(size.tiny)', shape: 'str.length(shape.circle)', location: 'str.length(location.abovebar)', format: 'str.length(format.mintick)', xloc: 'str.length(xloc.bar_index)',
  font: 'str.length(font.family_default)', color: 'color.r(color.new(color.red, 20))', syminfo: 'str.length(syminfo.ticker)', timeframe: 'str.length(timeframe.period)', session: '(session.ismarket ? 1 : 2)', barstate: '(barstate.isfirst ? 1 : 2)',
  order: 'order.ascending', math: 'math.max(close, 3)', ta: 'ta.sma(close, 3)', str: 'str.length(str.tostring(close, "#.#"))', array: 'array.from(1.5, 2).get(0)', label: 'str.length(label.style_label_down)', plot: 'close', dayofweek: 'dayofweek.monday'}

/** The lines to add to a script; none for most. */
export function scopeTail(script) {
  let h = 668265263
  for (let i = 0; i < script.length; i++) h = Math.imul(h ^ script.charCodeAt(i), 16777619) >>> 0
  const r = () => {
    h = h + 0x6d2b79f5 | 0
    let t = Math.imul(h ^ h >>> 15, 1 | h)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  const pick = list => list[Math.floor(r() * list.length)], chance = p => r() < p
  if (!chance(0.35)) return []
  const out = [], plots = (script.match(/\bplot\w*\(/g) ?? []).length
  const show = text => plots + out.filter(l => l.startsWith('plot(')).length < 55 ? out.push(`plot(${text})`) : out.push(`log.info(str.tostring(${text}))`)
  const test = () => pick(['close > open', 'bar_index % 2 == 0', 'bar_index % 3 == 1', 'high > high[1]', 'bar_index > 4'])
  const number = () => pick(['bar_index', 'close', 'open - close', 'hl2 * 2', 'ta.sma(close, 3)'])
  const helper = () => pick(['time', 'time_close', 'dayofweek', 'hour', 'month', 'time', 'dayofmonth'])
  const moment = () => chance(0.6) ? helper() : `${test()} ? ${helper()} : ${pick([helper(), 'na', 'close', '5'])}`
  let k = 0
  const forIn = pad => {
    const name = `zw${k}`, over = () => pick(['array.from(1, 2)', 'array.from(1.5, bar_index)', 'array.from(close, open, 3)']), second = chance(0.7), kept = chance(0.3)
    // The second loop has a name of its own: in JavaScript two loops share the
    // variable they both declare (DESIGN.md §4 T171).
    // Both a `var` or both plain: the traces name `$.var.x` and `$.let.x` alike.
    const loop = name => out.push(`${pad}for ${pick([`zx${k}`, `[zi${k}, zx${k}]`])} in ${over()}`, ...kept
      ? [`${pad}    var ${name} = ${number()}`, `${pad}    ${name} += zx${k}`] : [`${pad}    ${name} = ${number()} * zx${k}`, ...chance(0.3) ? [`${pad}    if ${test()}`, `${pad}        ${name} := ${name} + 1`] : []], `${pad}    zs${k} += nz(${name}${pick(['[1]', '[1]', '', '[2]'])})`)
    out.push(`${pad}zs${k} = 0.0`)
    loop(name)
    if (second) loop(`${name}b`)
    return `zs${k}`
  }
  for (let i = 1 + Math.floor(r() * 3); i > 0; i--) {
    k++
    const form = pick(['forin', 'bounds', 'bounds', 'forin.function', 'name', 'name', 'name.top', 'time', 'time', 'time.tuple', 'time.tuple', 'time.value'])
    if (form === 'forin') show(forIn(''))
    else if (form === 'bounds') {
      // In a function only without parameters: arguments are kept by place.
      const none = chance(0.5), call = () => `zg${k}(${none ? '' : pick(['1', '2', 'bar_index', 'int(close)'])}) % ${pick([2, 3, 4])}`, own = none && chance(0.6), pad = own ? '    ' : ''
      out.push(`zg${k}(${none ? '' : 'x'}) =>`, '    var zn = 0', `    zn += ${pick(['1', '2'])}`, none ? '    zn' : '    zn + x', ...own ? [`zf${k}() =>`] : [], `${pad}zs${k} = 0`)
      for (let j = 1 + Math.floor(r() * 3); j > 0; j--) out.push(`${pad}for zi${k} = ${pick(['0', call()])} to ${pick([call(), call(), '4'])}${chance(0.2) ? ` by ${call()} + 1` : ''}`, `${pad}    zs${k} += ${10 ** (j - 1)}`)
      if (own) { out.push(`    zs${k}`); show(`zf${k}()`); show(`zf${k}()`) } else show(`zs${k}`)
      if (chance(0.4)) show(`zg${k}(${none ? '' : '1'})`)
    } else if (form === 'forin.function') { out.push(`zf${k}(x) =>`); const v = forIn('    '); out.push(`    ${v} + x`); show(`zf${k}(1)`); if (chance(0.5)) show(`zf${k}(close)`) }
    else if (form === 'name') {
      const [name, member] = pick(Object.entries(SPACES))
      if (new RegExp(`(?<![.\\w])${name}(?![\\w.(])`).test(script)) continue
      out.push(`zf${k}(x) =>`, ...chance(0.5) ? [`    zm = ${member}`] : [], `    ${name} = x * 2`, `    zn = ${member}`, `    ${name} + zn + nz(${name}[1])`)
      show(`zf${k}(${number()})`)
      if (chance(0.6)) show(member)
      if (chance(0.4)) { out.push(`zo${k} = 0.0`, `if ${test()}`, `    ${name} = ${number()}`, `    zo${k} := ${name} + ${member}`); show(`zo${k}`) }
    } else if (form === 'name.top') {
      const [name, member] = pick(Object.entries(SPACES))
      if (new RegExp(`(?<![.\\w])${name}(?![\\w.(])`).test(script + out.join('\n'))) continue
      out.push(`${name} = ${member} + ${number()}`)
      show(`${name} + ${name}[1]`); show(member)
    } else if (form === 'time') {
      const lines = pick([() => [`    ${moment()}`], () => [`    if ${test()}`, `        ${moment()}`, '    else', `        ${moment()}`], () => ['    switch', `        ${test()} => ${moment()}`, `        => ${moment()}`], () => ['    zt = x', `    ${helper()}`]])()
      out.push(`zf${k}(x) =>`, ...lines, `zv${k} = zf${k}(${number()})`)
      show(`zv${k}`); if (chance(0.5)) show(`zv${k}[1]`)
    } else if (form === 'time.tuple') {
      const tuple = () => `[${moment()}, x, ${moment()}]`
      out.push(`zf${k}(x) =>`, ...chance(0.4) ? [`    if ${test()}`, `        ${tuple()}`, '    else', `        ${tuple()}`] : [`    ${tuple()}`], `[za${k}, zb${k}, zc${k}] = zf${k}(${number()})`)
      show(`za${k}`); show(`zc${k}`); if (chance(0.5)) show(`za${k}[1]`)
    } else {
      out.push(...pick([() => [`zv${k} = switch bar_index % 3`, `    0 => ${moment()}`, `    1 => ${moment()}`, `    => ${helper()}`], () => [`zv${k} = if ${test()}`, `    zt${k} = ${helper()}`, `    zt${k}`, 'else', `    ${moment()}`], () => [`zv${k} = for zi${k} = 0 to 2`, `    ${moment()}`]])())
      show(`zv${k}`); if (chance(0.5)) show(`zv${k}[1]`)
    }
  }
  return out
}
