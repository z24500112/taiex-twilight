// SPDX-License-Identifier: AGPL-3.0-only
//
// L3 for the requests (DESIGN-M3.md §M9): what the JavaScript engine runs on
// the bars of each request.security() and request.security_lower_tf() (the
// slices it compiles, captured as
// dump-transpiled.mjs does) against the slices of the Rust compiler
// (`__ir`, --keep-calls: before the calls that cannot fail are left out),
// statement by statement: every declaration, assignment, `if`, loop, hoisted
// built-in call and user call, in order, and the same of every user function.
// Every kind of plan is compared (§M1.4): the slice along the first way to the
// request, the projected operand, the function of a time tuple; which one a
// request gets, too.
//
//   node pine-rs/tools/slices-m3.mjs [--count 500] [--seed 1] [--generator gen-m3a.mjs] [--rust-host <exe>] [--show]
//   node pine-rs/tools/slices-m3.mjs --dir <directory> | <script.pine>...
//
// The records of arguments (`const pN = $.param(...)`) and in-place built-ins
// (`nz(p1)`) are no statements in the Rust IR and are left out on both sides;
// the operand of another request, which stays in the JavaScript text behind a
// guard that is false there, too. The operands a request is written in, and
// those the way to it goes through, count: it is made only where they are
// evaluated.
//
// The points of a chart (`chart.point.now(open)`) and the methods of a drawing
// (`x.get_y1()`) are called in place in the JavaScript text and have a line of
// their own in the Rust one, so they have no common order: which of them a
// program and each function calls, and how often, is compared. The values
// of `strategy.*` have no effect and stand in place, ahead of the statement or
// of the function (T215): every one the Rust slice reads must be in the
// JavaScript slice (`onlyJs` counts the slices with one more there); its
// constants (`strategy.long()`) are none in the Rust text.
import {spawn} from 'node:child_process'
import {readdirSync, readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import path from 'node:path'
import {createRequire} from 'node:module'
import {declaredInLoops, defaultRustHost, random, root, runtimeOption} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const acorn = createRequire(path.join(root, 'web', 'package.json'))('acorn')
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')
const {splitLibraries, answerLibrary} = require('./libraries.cjs')

const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf(name); return i >= 0 && !!args.splice(i, 1) }
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const count = +option('--count', 500), seed = +option('--seed', 1), show = flag('--show')
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const generator = option('--generator', 'gen-m3a.mjs')
const dir = option('--dir')
const files = dir ? readdirSync(dir).filter(f => f.endsWith('.pine')).map(f => path.join(dir, f)) : args
const {generateScript} = files.length ? {} : await import('./' + generator)

const child = spawn(rustHost, ['--keep-calls'], {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true})
const waiting = new Map()
createInterface({input: child.stdout}).on('line', line => {
  const m = JSON.parse(line)
  // The libraries of the script (libraries.cjs), one read after another.
  if (m.kind === 'read' && m.resource === 'library') child.stdin.write(JSON.stringify({kind: 'data', id: m.id, ...answerLibrary(libraries, m.args)}) + '\n')
  if (m.kind === 'reply') { waiting.get(m.id)?.(m); waiting.delete(m.id) }
})
let next = 0, libraries = new Map()
const rustIr = text => new Promise(resolve => {
  const {source, libraries: own} = splitLibraries(text)
  libraries = own
  const id = ++next; waiting.set(id, resolve); child.stdin.write(JSON.stringify({kind: '__ir', id, source}) + '\n') })

// ---------------------------------------------------------------------------
// The JavaScript side: a slice's program to its statements.

const keys = node => Object.entries(node).filter(([k]) => !['type', 'start', 'end'].includes(k)).flatMap(([, v]) => Array.isArray(v) ? v : [v])
  .filter(v => v && typeof v.type === 'string')
const dotted = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' && !node.computed ? `${dotted(node.object)}.${node.property.name}` : '?'
// Scopes and tuple temporaries are numbered in another order: fn1_x and fn7_x
// are one name, and so is a variable named like a namespace (`math_$1`, T148).
const slotName = name => name?.replace(/^(fn|if|els|for|whl|while|sw|blk|once)\d+_/, '$1_').replace(/_temp_\d+$/, '_temp').replace(/_\$\d+$/, '')
/** `f$request1`: the copy of `f` on the way to the request. */
const written = name => name.replace(/\$request\d+$/, '')
const slotOf = node => slotName(/^\$\$?\.(?:let|var|const)\.(.+)$/.exec(dotted(node))?.[1])
const builtin = name => name.replace(/\.any$/, '')
/** `'p3'`, `$$.id + 'p3'`, `$.stockCheckStringLength($$.id + 'p3')`: the site. */
const siteName = node => node?.type === 'BinaryExpression' ? siteName(node.right) : dotted(node?.callee) === '$.stockCheckStringLength' ? siteName(node.arguments[0]) : node?.type === 'Literal' ? String(node.value) : undefined
/** `dynamic_requests = false`: an operand with a request in it runs in every context. */
let fixed = false
/** `guard && guard && …`: the sites whose operand a statement serves, and the value. */
const guards = node => {
  const sites = []
  const tests = t => t.type === 'LogicalExpression' ? tests(t.left) && tests(t.right) : dotted(t.callee) === '$.stockRequestEvaluation' && (fixed && t.arguments[1].value === true || sites.push(siteName(t.arguments[0])) > 0)
  while (node?.type === 'ConditionalExpression' && tests(node.test)) node = node.consequent
  return {sites, node}
}
/** The site a guarded or bare `request.param(…, 'pN')` is of. */
const siteOf = node => { const p = guards(node).node; return dotted(p?.callee) === 'request.param' ? siteName(p.arguments[2]) : undefined }

const requests = new Set(['request.security', 'request.security_lower_tf'])

/** The enums' slots: no statement in the Rust IR runs for one. */
const enums = new Set()

/** What is called in place, in the tokens of either side. */
const inPlace = name => 'place ' + name
/** The methods of the drawings; not `clear`, which collections have too. */
const drawing = /^(?:delete|[gs]et_\w+|cell\w*|merge_cells)$/
const drawn = /^(?:label|line|box|linefill|polyline|table)$/

/** The functions of `strategy`; its other members but the constants are values. */
const orders = /^strategy\.(?:entry|order|exit|close|close_all|cancel|cancel_all|convert_to_account|convert_to_symbol|default_entry_qty|risk)$/
const constants = /^strategy\.(?:long|short|fixed|cash|percent_of_equity|commission|oca|direction)$/

/** The functions of the program being read. */
let ownFunctions = new Set()

/** The user calls of an expression in the order written, and its arrow functions. */
function calls(node, out, bodies) {
  if (!node) return
  if (node.type === 'ArrowFunctionExpression') { bodies.push(node.body); return }
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed) {
    const name = dotted(node.callee), method = node.callee.property.name, object = node.callee.object
    if (/^chart\.point\.\w+$/.test(name)) out.push(inPlace(name))
    else if (drawing.test(method) && !drawn.test(dotted(object))) out.push(inPlace(method))
    else if (dotted(object) === 'strategy' && !['any', 'param'].includes(method) && !orders.test(name) && !constants.test(name)) out.push('read ' + name)
  }
  // `b.wrap(x).i.w`, all that a function gives: called as in JavaScript.
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && ownFunctions.has(node.callee.name)) out.push('user ' + node.callee.name)
  if (node.type === 'CallExpression' && dotted(node.callee) === '$.call') {
    const f = node.arguments[0]
    out.push('user ' + dotted(f.type === 'CallExpression' ? f.arguments[0] : f).replace(/^\$M_/, ''))
  }
  // In the header of a `for`: `$.get(f, 0)(x)` (T173).
  if (node.type === 'CallExpression' && node.callee.type === 'CallExpression' && dotted(node.callee.callee) === '$.get' && node.callee.arguments[0]?.type === 'Identifier' && !/^(?:na|nz|int|float|bool|string)$/.test(node.callee.arguments[0].name)) out.push('user ' + node.callee.arguments[0].name)
  for (const k of keys(node)) calls(k, out, bodies)
}

function jsStatements(list, own, out) {
  for (const s of list) {
    const emit = (token, ...nodes) => {
      const users = [], bodies = []
      for (const n of nodes) calls(n, users, bodies)
      out.push(...token ? [token] : [], ...users)
      for (const b of bodies) if (b.type === 'BlockStatement') jsStatements(b.body, own, out); else { const u = [], inner = []; calls(b, u, inner); out.push(...u) }
    }
    switch (s.type) {
      case 'BlockStatement': jsStatements(s.body, own, out); break
      case 'FunctionDeclaration': break
      case 'VariableDeclaration': for (const d of s.declarations) {
        let init = d.init
        const served = guards(init)
        if (served.sites.some(s => !own.has(s))) continue
        init = served.node
        // Not what a request asks for: a call may stand there (`request.param(f())`).
        if (init?.type === 'AwaitExpression' && requests.has(dotted(init.argument.callee))) continue
        if (init?.type === 'AwaitExpression' && dotted(init.argument.callee) === 'request.footprint') init = init.argument
        // `let [i, x] = [...$.entries(f())][0] ?? []`: the first element of a loop's collection.
        if (d.id.type === 'ArrayPattern' && init?.type === 'LogicalExpression') { emit(undefined, init); continue }
        // `let [p, o] = $.toTuple(await $.call(f), 2)[0]`, in the value of a declaration.
        if (d.id.type === 'ArrayPattern' && init?.type === 'MemberExpression' && dotted(init.object?.callee) === '$.toTuple') { emit(undefined, init); continue }
        const name = d.id.name ?? ''
        if (d.id.type !== 'Identifier' || /^\$\$$|^\$stock/.test(name) || dotted(init?.callee) === '$.peekCtx' || dotted(init) === '$.data' || dotted(init) === '$.pine') continue
        const callee = init?.type === 'CallExpression' ? dotted(init.callee) : ''
        if (constants.test(callee)) continue
        if (callee.startsWith('strategy.') && callee !== 'strategy.any' && callee !== 'strategy.param' && !orders.test(callee)) { emit(undefined, init); continue }
        if (callee === 'na.any') { emit(undefined, ...init.arguments); continue }
        if (/^temp_\d+$/.test(name) && callee.includes('.') && !callee.startsWith('$.')) { emit(undefined, ...init.arguments); out.push('call ' + builtin(callee)) }
        else if (/^(?:temp|p)_?\d+$/.test(name)) emit(undefined, init)
        else if (s.kind === 'let' || s.kind === 'const') emit(/^__/.test(name) ? undefined : 'local', init)
      } break
      case 'ExpressionStatement': {
        const e = s.expression
        if (e.type === 'AssignmentExpression') {
          const slot = slotOf(e.left), value = e.right?.arguments?.[1]
          // A type or an enum, a function marked as a method: no statement here.
          if (slot && value?.type === 'ObjectExpression') enums.add(slot)
          if (e.left.object?.type === 'Identifier' && !e.left.object.name.startsWith('$$') && e.left.object.name !== '$' || value?.type === 'ObjectExpression' || dotted(value?.callee) === 'Type') break
          if (slot) { const op = /initVar|stockInitializedLoop/i.test(JSON.stringify(e.right).slice(0, 400)) ? 'initvar' : 'init'; emit(`${/undefined/.test(e.right.name ?? '') ? 'destroy' : op} ${slot}`, e.right) }
          else if (dotted(e.right?.callee) !== '$.stockFunctionParameter') emit(e.left.type === 'Identifier' ? 'local' : 'setfield', e.right)
        } else if (e.type === 'CallExpression' && dotted(e.callee) === '$.set') emit('set ' + slotOf(e.arguments[0]), ...e.arguments.slice(1))
        else if (e.type === 'CallExpression' && dotted(e.callee) === 'indicator') break
        else if (/stockCheckLoop/.test(dotted(e.callee))) break
        else emit(undefined, e)
        break
      }
      case 'IfStatement': emit('if', s.test); jsStatements([s.consequent], own, out); if (s.alternate) jsStatements([s.alternate], own, out); break
      case 'ForStatement': case 'ForOfStatement': emit('for', s.init ?? s.right, s.test); jsStatements([s.body], own, out); break
      case 'WhileStatement': emit('while', s.test); jsStatements([s.body], own, out); break
      case 'ReturnStatement': emit('return', s.argument); break
      // The Rust IR writes a switch as its discriminant and a chain of ifs.
      case 'SwitchStatement': {
        emit('local', s.discriminant)
        for (const c of s.cases) { if (c.test) emit('if', c.test); jsStatements(c.consequent.filter(x => x.type !== 'BreakStatement'), own, out) }
        break
      }
      case 'BreakStatement': out.push('break'); break
      case 'ContinueStatement': out.push('continue'); break
      default: out.push(s.type)
    }
  }
}

const parse = code => acorn.parse(code.replace(/; return _r;\s*$/, ''), {ecmaVersion: 'latest', allowReturnOutsideFunction: true}).body[0].declarations[0].init.body.body

/** The tokens of a program compiled for the site `name`; `own`: it and the sites around it. */
function jsProgram(body, name, own) {
  const main = [], functions = {}
  let unguarded = true
  ownFunctions = new Set(body.filter(s => s.type === 'FunctionDeclaration').map(f => f.id.name))
  const operand = node => { if (siteOf(node) === name && guards(node).sites.includes(name)) unguarded = false; for (const k of keys(node)) operand(k) }
  body.forEach(operand)
  jsStatements(body, own, main)
  for (const f of body.filter(s => s.type === 'FunctionDeclaration')) { const out = []; jsStatements(f.body.body, own, out); functions[f.id.name.replace(/^\$M_/, '')] = out }
  // The function a copy is of stays in the text; it counts where it is called.
  const called = new Set(), work = [main]
  for (let next; (next = work.pop());) for (const t of next) {
    const f = t.startsWith('user ') && t.slice(5)
    if (f && !called.has(f)) { called.add(f); work.push(functions[f] ?? []) }
  }
  const plain = tokens => tokens.map(t => t.startsWith('user ') ? 'user ' + written(t.slice(5)) : t)
  const kept = {}
  for (const [f, tokens] of Object.entries(functions)) if (called.has(f)) kept[kept[written(f)] ? f.replace('$request', '$type') : written(f)] = plain(tokens)
  const copies = body.filter(s => s.type === 'FunctionDeclaration' && s.id.name !== written(s.id.name)).length
  return {main: plain(main), functions: kept, unguarded, copies}
}

/** The requests of a program in the order `buildLtfSlices` finds them: the site, and whether it stands in a function. */
function sitesOf(body) {
  const out = [], names = new Set(), records = new Map()
  // Two calls of `request.security_lower_tf()` alike share the record of the first (§M1.7).
  const note = node => { if (node.type === 'VariableDeclarator' && siteOf(node.init)) records.set(node.id.name, siteOf(node.init)); for (const k of keys(node)) note(k) }
  body.forEach(note)
  const walk = (node, inside) => {
    if (node.type === 'CallExpression' && requests.has(dotted(node.callee))) {
      const name = records.get(node.arguments[2]?.name) ?? node.arguments[2]?.name
      if (name && !names.has(name)) { names.add(name); out.push({name, inside}) }
    }
    if (node.type === 'FunctionDeclaration') inside = true
    for (const k of keys(node)) walk(k, inside)
  }
  for (const s of body) walk(s, false)
  return out
}

/** `request.param(…, $.stockRequestCaptureKey())` as the last statement: what it captures. */
const lifted = body => { const e = body?.at(-1)?.expression; return e?.type === 'CallExpression' && dotted(e.arguments[2]?.callee) === '$.stockRequestCaptureKey' ? e.arguments[0] : undefined }

/**
 * What the engine compiled before it ran the script, by request: its slices
 * (`time:pN` first, then `pN`), in the order of the requests; then the chart's
 * program, then the replay (the program with the operands). The programs of the
 * other ways to a request follow when the script gets there: each has a copy of
 * a function in it.
 */
function jsRequests(codes, ours) {
  const programs = codes.map(parse)
  const copied = body => body.some(s => s.type === 'FunctionDeclaration' && s.id.name !== written(s.id.name))
  while (programs.length && (copied(programs.at(-1)) || lifted(programs.at(-1)))) programs.pop()
  if (!programs.length) return undefined
  const replay = programs.at(-1), sites = sitesOf(replay)
  // A slice ends at its request: in the last copy of a function on the way, or
  // in the script's body. One whose operand went when it was merged into an
  // earlier request like it (§M1.7) is not cut at all, and still draws.
  // Arguments behind the operand (`currency = input.string(…)`) are records too,
  // and stay behind it.
  const known = new Set(sites.map(s => s.name))
  const names = node => known.has(siteOf(node)) ? [...keys(node).flatMap(names), siteOf(node)] : keys(node).flatMap(names)
  const draws = body => body.some(s => s.type === 'VariableDeclaration' && /^plot\w*\.any$/.test(dotted(s.declarations[0].init?.callee)))
  const order = f => +(/\$request(\d+)$/.exec(f.id.name)?.[1] ?? -1)
  const captures = body => {
    const copy = body.filter(s => s.type === 'FunctionDeclaration' && order(s) >= 0).sort((a, b) => order(b) - order(a))[0]
    return names(copy ?? {type: 'Program', body: body.filter(s => s.type !== 'FunctionDeclaration' && names(s).length).slice(-1)}).at(-1)
  }
  // Where the operand was lifted, its text tells (its calls have numbers of
  // their own).
  const plainText = node => JSON.stringify(node, (k, v) => k === 'start' || k === 'end' ? undefined : v)
  const operandOf = (node, name) => { if (siteOf(node) === name) return guards(node).node.arguments[0]; for (const k of keys(node)) { const found = operandOf(k, name); if (found) return found } }
  const timed = body => { const v = lifted(body); return v?.type === 'MemberExpression' && dotted(v.object?.callee) === '$.toTuple' }
  // The chart's program is the replay when every operand stays in it (none is
  // guarded, or runs in every context).
  const left = node => node.type === 'CallExpression' && dotted(node.callee) === '$.stockRequestEvaluation' && node.arguments[1].value === false || keys(node).some(left)
  const guarded = replay.some(left)
  const slices = programs.slice(0, guarded ? -2 : -1).filter(body => !draws(body)), used = new Set()
  return sites.map((site, k) => {
    const compiled = [], own = new Set([site.name, ...[...ours[k]?.within ?? [], ...ours[k]?.through ?? []].map(i => sites[i]?.name)])
    const text = plainText(operandOf({type: 'Program', body: replay}, site.name) ?? null)
    let at = slices.findIndex((body, i) => !used.has(i) && !timed(body) && (lifted(body) ? plainText(lifted(body)) === text : captures(body) === site.name))
    if (at < 0) at = slices.findIndex((body, i) => !used.has(i) && lifted(body) && !timed(body))
    const take = (i, kind) => { used.add(i); if (slices[i]) compiled.push({kind, ...jsProgram(slices[i], site.name, own)}) }
    // The function of a time tuple is compiled just ahead of it.
    if (site.inside && at > 0 && timed(slices[at - 1])) take(at - 1, 'Time')
    take(at, slices[at] && lifted(slices[at]) ? 'Projected' : 'Slice')
    return compiled
  })
}

// ---------------------------------------------------------------------------
// The Rust side: the lines of the dump.

function rustTokens(lines) {
  const out = []
  let returned
  for (const line of lines) {
    const users = [...line.matchAll(/([\w$]+)\[_fn\d+\]\(/g)].map(m => 'user ' + m[1])
    for (const [, name] of line.matchAll(/(chart\.point\.\w+)\[/g)) users.push(inPlace(name))
    for (const [, name] of line.matchAll(/\b(?:label|line|box|linefill|polyline|table)\.(\w+)\[method\]/g)) if (drawing.test(name)) users.push(inPlace(name))
    for (const [, name] of line.matchAll(/\?\.table\.(\w+)\(/g)) if (drawing.test(name)) users.push(inPlace(name))
    for (const [, name] of line.matchAll(/\b(strategy\.\w+)(?:\.\w+)?\[/g)) if (!orders.test(name)) users.push('read ' + name)
    const text = line.trim()
    // Behind the `return` of a loop's value: nothing runs it.
    const before = returned
    returned = /^( *)\d+: return\b/.exec(line)?.[1]
    if (before !== undefined && before === returned && /: return null$/.test(line)) continue
    let m
    if ((m = /^temp_\d+ = (strategy(?:\.\w+)?)(?:\.\w+)*\[/.exec(text))) out.push(...users, ...m[1] === 'strategy' || orders.test(m[1]) ? ['call ' + m[1]] : [])
    else if (/^temp_\d+ = (?:chart\.point\.|\w+\.\w+\[method\])/.test(text)) out.push(...users)
    else if ((m = /^temp_\d+ = ([\w.]+)\[/.exec(text)) && !/^[\w$]+\[_fn/.test(text.replace(/^temp_\d+ = /, '')) && /^(?:\w+\.\w|plot|fixnan|input|alert|fill|hline|bgcolor|barcolor|label|line|timestamp)$|^(?:\w+\.\w|plot|fixnan|input)/.test(m[1])) out.push(...users, 'call ' + m[1])
    // Not the history of the variable.
    else if ((m = /^temp_\d+ = (time|time_close|year|month|weekofyear|dayofmonth|dayofweek|hour|minute|second)\[\]\(/.exec(text))) out.push(...users, 'call ' + m[1])
    else if (/^temp_\d+ = |^\S+ \(temp_\d+\) = param |^capture /.test(text)) out.push(...users)
    else if ((m = /^\d+: (init|initvar|initvar-loop|set|destroy) (\S+)/.exec(text))) out.push(`${m[1].replace('-loop', '')} ${slotName(m[2])}`, ...users)
    else if (/^\d+: local\d+ =/.test(text)) out.push('local', ...users)
    else if (/^\d+: setfield/.test(text)) out.push('setfield', ...users)
    else if ((m = /^\d+: (if|for|while|return|break|continue)\b/.exec(text))) out.push(m[1], ...users)
    else out.push(...users)
  }
  return out
}

/** The requests of the Rust program by where they are written, with what was compiled for each. */
function rustRequests(dump, text, named) {
  const sites = new Map(), called = new Set([...dump.split(/^request \d+ line /m)[0].matchAll(/request\.security\[(\d+)\]\(/g)].map(m => m[1]))
  // Or a slice has it where it is not made.
  for (const [, i] of dump.matchAll(/\(request (\d+) not made/g)) called.add(i)
  let site, current
  for (const line of dump.split('\n')) {
    const r = /^request \d+ line (\d+) column (-?\d+) instance (\d+) /.exec(line)
    if (r) {
      const at = r.slice(1).map(Number), key = at.join(':')
      // A function lowered for several signatures: one written request.
      const index = /^request (\d+)/.exec(line)[1]
      site = {at, key, index: +index, called: called.has(index), within: [], through: [], way: [], columns: false, everywhere: / everywhere true\b/.test(line), direct: / direct true /.test(line), compiled: []}
      if (!sites.has(key)) sites.set(key, [])
      sites.get(key).push(site)
      current = undefined
      continue
    }
    if (!site) continue
    const place = /^ {2}within (\[.*\]) through (\[.*\]) way (\[.*\])$/.exec(line)
    if (place) [site.within, site.through, site.way] = place.slice(1).map(x => JSON.parse(x))
    const kind = /^ {2}compiled (\w+)$/.exec(line)?.[1]
    if (kind) site.compiled.push(current = {kind, lines: []})
    else if (/^ {2}columns /.test(line)) { site.columns = true; current = undefined }
    else if (/^ {2}runs/.test(line)) current = undefined
    else if (current && line.startsWith('  | ')) current.lines.push(line.slice(4))
  }
  const program = lines => {
    const functions = {}
    let main = [], target
    for (const line of lines) {
      const f = /^function \d+ (\S+?)\(/.exec(line)
      if (f) functions[f[1] + (functions[f[1]] ? '$type' + Object.keys(functions).length : '')] = target = []
      else if (line === 'main') target = main
      else if (/^(?:slot|declaration) /.test(line)) continue
      else target?.push(line)
    }
    return {main: rustTokens(main), functions: Object.fromEntries(Object.entries(functions).map(([k, v]) => [k, rustTokens(v)]))}
  }
  // A library's request has the line it has there. Its functions stand where the
  // script imports it, ahead of the script's own requests, behind those of
  // the libraries it imports itself.
  const asks = (source, s) => source?.split('\n')[s.at[0] - 1]?.slice(s.at[1] - 1).startsWith('request.')
  const linked = new Set()
  const link = source => { for (const [, path] of source.matchAll(/^import (\S+)/gm)) if (libraries.has(path) && !linked.has(path)) { link(libraries.get(path) ?? ''); linked.add(path) } }
  link(text)
  const borrowed = s => !linked.size || asks(text, s) ? 0 : [...linked].findIndex(path => asks(libraries.get(path), s)) - linked.size
  // One in the condition of a `while` has no name in the JavaScript text (§4 T234).
  const tested = s => [text, ...libraries.values()].some(t => { const line = t?.split('\n')[s.at[0] - 1] ?? ''; return /^\s*(?:(?:(?:var|varip) )?(?:\w+ )?(?:\[[^\]]*\]|\S+) :?= )?while\b/.test(line) && line.slice(s.at[1] - 1).startsWith('request.') })
  // The JavaScript text has one function for all signatures: the first way to it.
  const earlier = (a, b) => { const i = a.way.findIndex((w, i) => w !== b.way[i]); return i < 0 ? a.way.length - b.way.length : a.way[i] - (b.way[i] ?? -1) }
  const requests = [...sites.values()].map(copies => ({...copies.filter(c => c.columns || c.compiled.length).sort(earlier)[0], copies: copies.map(c => c.index), called: copies.some(c => c.called)})).filter(s => s.at && !(named && tested(s) && ++tally.tested))
    .sort((a, b) => borrowed(a) - borrowed(b) || a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2])
  // One in the operand of another is awaited ahead of it. One whose value
  // nothing reads is gone from both programs.
  const at = i => requests.find(s => s.copies.includes(i)), order = []
  const made = s => s.called || [...s.within, ...s.through].some(i => at(i) !== s && made(at(i)))
  const parent = s => at(s.within.at(-1))
  const place = s => { for (const inner of requests) if (parent(inner) === s) place(inner); if (made(s)) order.push(s) }
  for (const s of requests) if (!parent(s)) place(s)
  const index = list => list.map(i => order.indexOf(at(i)))
  return order.map(s => ({...s, within: index(s.within), through: index(s.through), compiled: s.compiled.map(c => ({kind: c.kind, ...program(c.lines)}))}))
}

// ---------------------------------------------------------------------------

const chart = market({from: '2025-12-15', to: '2026-02-11'})
const answer = answers(chart, {'TWSE:2317': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TWSE:2317'}), 'TPEX:6488': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TPEX:6488'})})
const js = new Oracle({engine: 'js', runtime: await runtimeOption('plain'), dump: true})
const bars = chart.chart('1D', 3)
const tally = {scripts: 0, unsupported: 0, notCompiled: 0, unmatched: 0, tested: 0, requests: 0, slices: 0, columns: 0, same: 0, reordered: 0, different: 0, onlyJs: 0, everywhere: 0, unread: 0, ended: 0, projected: 0, tables: 0, twice: 0, inPlace: 0, otherWay: 0, places: 0, kinds: {}}
const seen = new Map()
// JavaScript locals (loop counters, discriminants, the results of loops), pure
// functions of a loop's header, casts (`box(na)`) and constant getters have no fixed place in the
// two texts and no effect; a field's assignment is recognised in the Rust text
// only (the traces of the runs compare those); a folded tint is color._stockTint in JavaScript.
// So are the built-in variables of `ta`: those without a state (`ta.tr`) stand
// where they are read in the Rust text, the others are hoisted, twice where a
// function is compiled for two signatures (each copy has its state), and the
// JavaScript text keeps those of another site's operand, which nothing reads.
// None can fail. Their order is left out, not their presence: every one the
// Rust slice runs must be in the JavaScript slice (`onlyJs` counts the
// slices with one more there), and gen-m3a.mjs compares their values. The Rust
// name of an `array.from` of ints is array.__from_int (T92).
const variables = /^call ta\.(?:tr|iii|wvad|obv|pvt|accdist|nvi|pvi|wad)$/
const stateful = tokens => new Set(tokens.filter(t => variables.test(t) && !/\.(?:tr|iii|wvad)$/.test(t)))
// The variables a block with a value is written with (DESIGN.md §1.10.1) have
// numbers of each engine's own. The JavaScript text puts what a function or a
// branch at its end gives into one more, for the past in it (`ownVariable`),
// which nothing sets again: the Rust text, where a past is the function's
// anyway, has none, and the functions called in it stand behind the `return`.
// What stands in it is compared. What the body of a `for … in` declares is the
// block's around it in the JavaScript text and the loop's in the Rust one
// (§4 T261): its name alone counts.
let looped = new Set()
const made = tokens => {
  const set = new Set(tokens.filter(t => t.startsWith('set ')).map(t => t.slice(4))), out = []
  let behind
  for (const t of tokens) {
    if (/^init \w*__stock_value\d+$/.test(t) && !set.has(t.slice(5))) behind ??= []
    else if (behind && t.startsWith('user ')) behind.push(t)
    else { out.push(t.replace(/__stock_(value|first|switch|part|state)\d+/g, '__stock_$1')); if (behind && !t.startsWith('call ')) { out.push(...behind); behind = undefined } }
  }
  return out.map(t => t.replace(/^(init|initvar|set) [a-zA-Z]+\d*_(\w+?)(?:\$\d+)?$/, (all, how, name) => looped.has(name) || name === 'temp' && looped.size || name.startsWith('__stock_') ? `${how} ${name}` : all))
}
// `var t = table.new(…)`: the JavaScript text hands `$.initVar` a function that
// makes it, whose call is none here, behind what its arguments call; the Rust one
// makes it in the `if` of a first value (`tables` counts those).
const tableOnce = tokens => {
  const out = []
  for (let i = 0; i < tokens.length; i++) {
    const name = /^initvar (\w+)$/.exec(tokens[i + 1] ?? '')?.[1]
    if (tokens[i] === 'initvar __stock_first' && name && tokens[i + 2] === 'if' && tokens[i + 3] === 'set __stock_first') {
      const end = tokens.indexOf('set ' + name, i + 4)
      if (end > 0 && tokens[end - 1] === 'call table.new') { out.push(...tokens.slice(i + 4, end - 1), 'initvar ' + name); i = end; tally.tables++; continue }
    }
    out.push(tokens[i])
  }
  return out
}
// `if c: a else: b` at a function's end either returns from its branches or sets a
// variable that is returned: the same steps in the same order. By then the
// JavaScript text has put `a` into a variable of its own, the Rust text has not,
// so one may do the first and the other the second, and what a part of a tuple
// calls may stand ahead of all of it or of the part (`ended` counts those).
const direct = tokens => tokens.filter(t => t !== 'init __stock_value').map(t => t === 'set __stock_value' ? 'return' : t).filter((t, i, all) => t !== 'return' || all[i - 1] !== 'return')
const settled = tokens => {
  const out = []
  let run = []
  const end = () => { if (run.length) out.push(...run.filter(t => t !== 'return').sort(), ...run.includes('return') ? ['return'] : []); run = [] }
  for (const t of direct(tokens)) if (t.startsWith('call ') || t === 'return') run.push(t); else { end(); out.push(t) }
  end()
  return out
}
// `plot(f(x).a.b)`: the JavaScript text calls `f` twice (§4 T262), the Rust one
// once (`twice` counts those).
const single = (tokens, source) => tokens.filter((t, i) => {
  if (!t.startsWith('user ') || t !== tokens[i - 1]) return true
  const name = base(t.slice(5)).split('$').at(-1)
  return !new RegExp(`\\b${name}\\(.*\\)\\.\\w+\\.\\w`).test(source)
})
const plain = tokens => tableOnce(made(tokens)).map(t => t.replace('color._stockTint', 'color.new').replace('array.__from_int', 'array.from').replace(/^call syminfo\.__(prefix|ticker)$/, 'call syminfo.$1'))
  .filter(t => !t.startsWith('place ') && !t.startsWith('read ') && !enums.has(t.slice(5)) && !variables.test(t) && !/^call (?:request\.(?:merge|unmade|intrabar)|bgcolor|barcolor|plot(?:shape|char|arrow)|alertcondition)$/.test(t) && t !== 'local' && t !== 'setfield' && !/^call (?:fixnan$|(?:box|label|line|linefill|polyline|table)$|color\.[a-z]+|math\.(?!sum$|random$)\w+)$/.test(t) || /^call color\.(?:new|rgb|from_gradient)$/.test(t))
const places = tokens => tokens.filter(t => t.startsWith('place ')).sort()
/** A function's Pine name: overloads and specialisations are one name, their bodies together. */
const base = name => name.replace(/\$(?:overload|type)\d+/g, '')
const grouped = functions => {
  const out = {}
  for (const [name, body] of Object.entries(functions)) (out[base(name)] ??= []).push(plain(body.map(t => t.startsWith('user ') ? 'user ' + base(t.slice(5)) : t)).join(' | '))
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...new Set(v)].sort()]))
}
// The engine hoists the built-ins of an argument that holds a history record of
// an expression, `f(ta.cum(1) * (ta.change(x) > (c + 1)[1] ? …))`, in an order
// `pine-sema/src/order.rs` does not know; only which of two errors comes first
// could show it. Slices that differ in nothing else are counted apart.
const runs = tokens => { const out = []; let run = []; const end = () => { out.push(...run.sort()); run = [] }; for (const t of tokens) if (/^call (?:ta|math|str)\./.test(t)) run.push(t); else { end(); out.push(t) } end(); return out.join('|') }
const first = (a, b) => { const i = Array.from({length: Math.max(a.length, b.length)}).findIndex((_, i) => a[i] !== b[i]); return i < 0 ? undefined : i }
for (let i = 0; i < (files.length || count); i++) {
  const source = files.length ? readFileSync(files[i], 'utf8') : generateScript(random(seed * 100003 + i), i)
  tally.scripts++
  looped = declaredInLoops(source)
  fixed = /^(?:indicator|strategy)\(.*\bdynamic_requests\s*=\s*false/m.test(source)
  const rust = await rustIr(source)
  if (rust.error) { tally[rust.error.startsWith('not supported') ? 'unsupported' : 'notCompiled']++; continue }
  const run = await js.run(source, bars, chart.at('1D'), {answer})
  let ours = rustRequests(rust.value.dump, splitLibraries(source).source, false), theirs = jsRequests(run.code, ours)
  if (theirs?.length !== ours.length) theirs = jsRequests(run.code, ours = rustRequests(rust.value.dump, splitLibraries(source).source, true))
  if (theirs?.length !== ours.length) { tally.unmatched++; console.log(`script ${files[i] ?? i}: ${theirs?.length} requests against ${ours.length}`); continue }
  theirs.forEach((compiled, k) => {
    const request = ours[k]
    tally.requests++
    if (request.columns) { tally.columns++; return }
    if (request.everywhere) tally.everywhere++
    const report = (kind, name, at, x, y) => { if (show || tally.different <= 8) console.log(`script ${files[i] ?? i} request ${k} (${request.key}) ${kind} ${name}, statement ${at}\n  js:   ${x.slice(Math.max(0, at - 3), at + 5).join(' | ')}\n  rust: ${y.slice(Math.max(0, at - 3), at + 5).join(' | ')}`) }
    const kinds = [compiled, request.compiled].map(c => c.map(p => p.kind).join(' '))
    // What a function ends with stands in a variable of its own in the JavaScript
    // text, for the past in it, and then the operand is no longer taken out: the
    // slice runs, the Rust program the operand alone.
    if (kinds[0] === 'Slice' && kinds[1] === 'Projected' && Object.values(compiled[0].functions).flat().some(t => /__stock_value/.test(t))) { tally.projected++; return }
    if (kinds[0] !== kinds[1]) { tally.different++; report('plan', kinds.join(' against '), 0, [], []); return }
    compiled.forEach((a, n) => {
      const b = request.compiled[n], kind = a.kind
      // The first way of the text goes through a request whose value nothing
      // reads, which is never made: the Rust program does not have that way.
      if (kind === 'Slice' && a.copies !== request.way.length) { tally.otherWay++; return }
      const [variable, own] = [a, b].map(s => stateful([...s.main, ...Object.values(s.functions).flat()]))
      const [reads, ownReads] = [a, b].map(s => new Set([...s.main, ...Object.values(s.functions).flat()].filter(t => t.startsWith('read '))))
      for (const s of [a, b]) s.places = {main: places(s.main).join(' | '), functions: Object.entries(s.functions).map(([f, body]) => [base(f), places(body).join(' | ')])}
      for (const s of [a, b]) { s.main = plain(s.main.map(t => t.startsWith('user ') ? 'user ' + base(t.slice(5)) : t)); s.functions = grouped(s.functions) }
      tally.slices++
      tally.kinds[kind] = (tally.kinds[kind] ?? 0) + 1
      // The functions the program calls. The JavaScript text also has those
      // only another request's operand calls, and every method.
      const used = new Set(), work = [a, b].flatMap(s => s.main.map(t => [s, t]))
      for (let next; (next = work.pop());) {
        const [side, text] = next
        for (const [, name] of text.matchAll(/user (\S+)/g)) if (!used.has(name)) { used.add(name); for (const s of [a, b]) for (const t of s.functions[name] ?? []) work.push([s, t]) }
      }
      const parts = [['main', a.main, b.main], ...Object.keys({...a.functions, ...b.functions}).filter(f => used.has(f)).map(f => [f, a.functions[f] ?? ['(absent)'], b.functions[f] ?? ['(absent)']])]
      for (const t of a.main) seen.set(t.split(' ')[0], (seen.get(t.split(' ')[0]) ?? 0) + 1)
      // Rust compiles a function once per signature of argument types, and the
      // bodies may differ where a type decides how a value is written.
      let bad = parts.filter(([n, x, y]) => n === 'main' ? first(x, y) !== undefined : !x.every(t => y.includes(t)))
      // `t += nz(strategy.opentrades.profit(i))` of a `t` nothing reads: the
      // JavaScript text keeps the call, which was hoisted out of it, the Rust
      // one the assignment around it.
      const unread = ([n, x, y]) => {
        const named = new Set(x.flatMap(t => t.split(' | ')).filter(t => /^(?:init|initvar|set) /.test(t)).map(t => t.split(' ')[1]))
        const kept = list => list.filter(t => !/^(?:init|set) /.test(t) || named.has(t.split(' ')[1]))
        return n === 'main' ? first(x, kept(y)) === undefined : x.every(t => y.some(u => kept(u.split(' | ')).join(' | ') === t))
      }
      if (bad.length && ownReads.size && /strategy\.(?:open|closed)trades\.\w+\(/.test(source) && bad.some(unread)) { tally.unread++; bad = bad.filter(p => !unread(p)) }
      const closes = ([n, x, y]) => { const list = t => settled(t.split(' | ')).join(' | '); return n === 'main' ? list(x.join(' | ')) === list(y.join(' | ')) : x.every(t => y.some(u => list(u) === list(t))) }
      if (bad.length && bad.some(closes)) { tally.ended++; bad = bad.filter(p => !closes(p)) }
      const doubled = ([n, x, y]) => { const list = t => single(t.split(' | '), source).join(' | '); return n === 'main' ? list(x.join(' | ')) === list(y.join(' | ')) : x.every(t => y.some(u => list(u) === list(t))) }
      if (bad.length && bad.some(doubled)) { tally.twice++; bad = bad.filter(p => !doubled(p)) }
      // `c ? a : switch …` (CE10150 on TradingView) stays a function called in place
      // in the JavaScript text: what is called is compared, not the statements.
      const called = tokens => tokens.filter(t => /^(?:call|user) /.test(t)).sort().join(' | ')
      const placeless = ([n, x, y]) => n === 'main' && /\? .* : (?:switch|if)\b/.test(source) && called(x) === called(y)
      if (bad.length && bad.some(placeless)) { tally.inPlace++; bad = bad.filter(p => !placeless(p)) }
      const placed = (s, f) => s.places.functions.filter(([n]) => n === f).map(([, t]) => t)
      if (a.places.main || b.places.main) tally.places++
      if (a.places.main !== b.places.main) bad.push(['places', [a.places.main], [b.places.main]])
      for (const f of used) {
        const [x, y] = [placed(a, f), placed(b, f)]
        if (x.some(t => t)) tally.places++
        if (!x.every(t => y.includes(t)) || y.some(t => t) && !x.some(t => t)) bad.push(['places of ' + f, x, y])
      }
      if ([...variable].some(v => !own.has(v)) || [...reads].some(v => !ownReads.has(v))) tally.onlyJs++
      if ([...ownReads].some(v => !reads.has(v))) bad.push(['variables', [...reads], [...ownReads]])
      if ([...own].some(v => !variable.has(v))) bad.push(['variables', [...variable], [...own]])
      // An operand of candles and literals alone has no guard either (R32, R40).
      if (kind !== 'Projected' && kind !== 'Time' && (request.everywhere || request.direct) !== a.unguarded) bad.push(['everywhere', [String(a.unguarded)], [String(request.everywhere)]])
      if (!bad.length) { tally.same++; return }
      if (bad.every(([n, x, y]) => n === 'main' ? runs(x) === runs(y) : !/^(?:variables|everywhere|places)/.test(n) && x.every(t => y.some(u => runs(t.split(' | ')) === runs(u.split(' | ')))))) { tally.reordered++; return }
      tally.different++
      for (const [name, x, y] of bad) report(kind, name, first(x, y), x, y)
    })
  })
}
js.close()
child.stdin.end()
console.log(JSON.stringify({seed, generator: files.length ? undefined : generator, ...tally, statements: Object.fromEntries([...seen].sort((a, b) => b[1] - a[1]))}, null, 1))
process.exitCode = tally.different ? 1 : 0
