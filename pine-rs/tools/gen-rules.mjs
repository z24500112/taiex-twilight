// SPDX-License-Identifier: AGPL-3.0-only
//
// Small scripts for the checks of what a request asks for (`front/rules.rs`,
// the port of web/src/pine-request-rules.ts): functions in layers that call
// each other with arguments that change with a loop, with the bar or not at all;
// variables written from each other; requests at the script's level, in loops
// (one or two deep) and in functions; `calc_bars_count` through functions;
// drawings some functions down; every eighth with `dynamic_requests = false`;
// every fifth with its functions exported by a library. What a value changes with
// and what leads to no drawing are kept from one request to the next there:
// nearly half of these scripts end in one of the rules' errors, and which one of
// several is the test.
//
//   node pine-rs/tools/gen-rules.mjs [seed] [count]     print scripts
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-rules.mjs ...
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export function generateScript(r, index = 0) {
  const int = n => Math.floor(r() * n), pick = list => list[int(list.length)], chance = p => r() < p
  const library = chance(0.2), fixed = !library && chance(0.12), early = !library && chance(0.4)
  const globals = ['g0', 'g1', 'g2'].slice(0, 1 + int(3)), declared = globals.map(g => `var float ${g} = ${int(5)}.0`)
  const script = [`indicator("R${index}"${fixed ? ', dynamic_requests = false' : ''})`], functions = [], names = []
  let prefix = ''
  const call = (depth, given) => `${prefix}${pick(names)}(${value(depth - 1, given)}, ${chance(0.5) ? pick(['1', '2', '3']) : value(0, given)})`
  const value = (depth, given) => {
    const kind = int(depth > 0 ? 7 : 3), inner = () => value(depth - 1, given)
    if (kind < 2) return pick(given)
    if (kind === 2) return pick(['close', 'open', '2', 'bar_index'])
    if (kind < 5 && names.length) return call(depth, given)
    return kind === 5 ? `(${inner()} + ${inner()})` : `(${inner()} > 0 ? ${inner()} : ${inner()})`
  }
  for (let i = 0, count = 3 + int(4); i < count; i++) {
    const given = ['a', 'n', ...(early ? globals : [])], open = library && chance(0.6) ? 'export ' : ''
    if (chance(0.17)) functions.push(`${open}f${i}(float a, float n) => ${value(2, given)}`)
    else {
      const own = ['x', 'y', 'z'].slice(0, 1 + int(3)), all = [...given, ...own]
      functions.push(`${open}f${i}(float a, float n) =>`)
      own.forEach((x, k) => functions.push(`    ${chance(0.6) ? 'var ' : ''}float ${x} = ${value(1, [...given, ...own.slice(0, k)])}`))
      for (let k = int(4); k > 0; k--) functions.push(...chance(0.5) ? [`    ${pick(own)} := ${value(2, all)}`] : [`    if ${value(1, all)} > ${int(9)}`, `        ${pick(own)} := ${value(2, all)}`])
      if (chance(0.25)) functions.push('    for q = 0 to 1', `        ${pick(own)} := ${value(1, [...all, 'q'])}`)
      if (chance(0.12)) functions.push(pick(['    label.new(bar_index, a, "x")', '    line.new(bar_index, a, bar_index + 1, a)']))
      if (chance(0.18)) functions.push(`    float asked = request.security(syminfo.tickerid, "D", ${value(1, chance(0.4) ? all : ['close', '2'])})`, `    asked + ${value(1, all)}`)
      else functions.push(...chance(0.3) ? [`    if ${value(1, all)} > 1`, `        ${value(1, all)}`, '    else', `        ${value(1, all)}`] : [`    ${value(2, all)}`])
    }
    names.push(`f${i}`)
  }
  if (library) {
    prefix = 'l.'
    // Only what is exported can be called.
    const exported = functions.flatMap(l => /^export (f\d+)/.exec(l)?.[1] ?? [])
    if (!exported.length) functions[functions.findIndex(l => l.startsWith('f'))] = 'export ' + functions.find(l => l.startsWith('f'))
    names.splice(0, names.length, ...exported.length ? exported : ['f0'])
    script.push('import U/Rules/1 as l', ...declared)
  } else script.push(...early ? [...declared, ...functions] : [...functions, ...declared])
  const outside = ['close', 'open', ...globals]
  script.push('float r = 0.0')
  for (const g of globals) if (chance(0.6)) script.push(`${g} := ${value(2, outside)}`)
  for (let i = 0, count = 1 + int(3); i < count; i++) {
    const loop = chance(0.55), nested = loop && chance(0.3), inside = [...outside, ...(loop ? ['i'] : []), ...(nested ? ['j'] : [])]
    const used = chance(0.35) ? inside : outside, pad = ' '.repeat(loop ? nested ? 8 : 4 : 0)
    if (loop) script.push('for i = 1 to 2')
    if (nested) script.push('    for j = 1 to 2')
    if (chance(0.4)) script.push(`${pad}${pick(globals)} := ${value(1, inside)}`)
    if (!fixed && chance(0.2)) {
      const count = chance(0.6) ? `int(${pick(names.map(f => `${prefix}${f}(2, 3)`))})` : `int(${value(1, chance(0.5) ? ['2', '3'] : used)})`
      script.push(`${pad}bars${i} = request.security_lower_tf(syminfo.tickerid, "60", ${pick(['close', 'open'])}, calc_bars_count = ${count})`, `${pad}r += bars${i}.size()`)
    } else script.push(`${pad}r += request.security(syminfo.tickerid, "D", ${value(2, used)})`)
  }
  for (const g of globals) if (chance(0.4)) script.push(`${g} := ${value(2, outside)}`)
  script.push('plot(r)', ...globals.map(g => `plot(${g})`))
  if (chance(0.6)) script.push('if barstate.islast', '    label.new(bar_index, high, str.tostring(r))')
  const behind = library ? ['//=== library U/Rules/1', '//@version=6', 'library("Rules")', ...functions] : []
  return ['//@version=6', ...script, ...behind].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const seed = +(process.argv[2] ?? 1), count = +(process.argv[3] ?? 5)
  for (let i = 0; i < count; i++) console.log(generateScript(random(seed * 100003 + i), i) + '\n// ' + '-'.repeat(60))
}
