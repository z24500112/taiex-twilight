// SPDX-License-Identifier: AGPL-3.0-only
//
// L3 for the requests (DESIGN-M3.md §M9): what the JavaScript engine runs on
// the bars of each request.security() (the slices it compiles, captured as
// dump-transpiled.mjs does) against the slices of the Rust compiler
// (`__ir`, --keep-calls: before the calls that cannot fail are left out),
// statement by statement: every declaration, assignment, `if`, loop, hoisted
// built-in call and user call, in order, and the same of every user function.
// Every kind of plan is compared (§M1.4): the slice, the projected operand, the
// function of a time tuple, the whole script; which one a request gets, too.
//
//   node pine-rs/tools/slices-m3.mjs [--count 500] [--seed 1] [--generator gen-m3a.mjs] [--rust-host <exe>] [--show]
//   node pine-rs/tools/slices-m3.mjs --dir <directory> | <script.pine>...
//
// The records of arguments (`const pN = $.param(...)`) and in-place built-ins
// (`nz(p1)`) are no statements in the Rust IR and are left out on both sides;
// the operand of another request, which stays in the JavaScript text behind a
// guard that is false there, too.
import {spawn} from 'node:child_process'
import {readdirSync, readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import path from 'node:path'
import {createRequire} from 'node:module'
import {defaultRustHost, random, root, runtimeOption} from './diff-run.mjs'
const require = createRequire(import.meta.url)
const acorn = createRequire(path.join(root, 'web', 'package.json'))('acorn')
const {Oracle} = require('./engine-oracle.cjs')
const {market, answers} = require('./market.cjs')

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
  if (m.kind === 'reply') { waiting.get(m.id)?.(m); waiting.delete(m.id) }
})
let next = 0
const rustIr = source => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); child.stdin.write(JSON.stringify({kind: '__ir', id, source}) + '\n') })

// ---------------------------------------------------------------------------
// The JavaScript side: a slice's program to its statements.

const keys = node => Object.entries(node).filter(([k]) => !['type', 'start', 'end'].includes(k)).flatMap(([, v]) => Array.isArray(v) ? v : [v])
  .filter(v => v && typeof v.type === 'string')
const dotted = node => node?.type === 'Identifier' ? node.name : node?.type === 'MemberExpression' && !node.computed ? `${dotted(node.object)}.${node.property.name}` : '?'
// Scopes and tuple temporaries are numbered in another order: fn1_x and fn7_x
// are one name, and so is a variable named like a namespace (`math_$1`, T148).
const slotName = name => name?.replace(/^(fn|if|els|for|whl|while|sw|blk|once)\d+_/, '$1_').replace(/_temp_\d+$/, '_temp').replace(/_\$\d+$/, '')
const slotOf = node => slotName(/^\$\$?\.(?:let|var|const)\.(.+)$/.exec(dotted(node))?.[1])
const builtin = name => name.replace(/\.any$/, '')
const isGuard = node => node?.type === 'ConditionalExpression' && /^stockRequestEvaluation$/.test(node.test.callee?.property?.name ?? '')
/** `'p3'`, `$$.id + 'p3'`, `$.stockCheckStringLength($$.id + 'p3')`: the site. */
const siteName = node => node?.type === 'BinaryExpression' ? siteName(node.right) : dotted(node?.callee) === '$.stockCheckStringLength' ? siteName(node.arguments[0]) : node?.type === 'Literal' ? String(node.value) : undefined
/** The site a guarded or bare `request.param(…, 'pN')` is of. */
const siteOf = node => { const p = isGuard(node) ? node.consequent : node; return dotted(p?.callee) === 'request.param' ? siteName(p.arguments[2]) : undefined }
const guardSite = node => siteName(node.test.arguments?.[0])

/** The enums' slots: no statement in the Rust IR runs for one. */
const enums = new Set()

/** The user calls of an expression in the order written, and its arrow functions. */
function calls(node, out, bodies) {
  if (!node) return
  if (node.type === 'ArrowFunctionExpression') { bodies.push(node.body); return }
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
        if (isGuard(init)) { if (guardSite(init) !== own) continue; init = init.consequent }
        if (init?.type === 'AwaitExpression') continue
        const name = d.id.name ?? ''
        if (d.id.type !== 'Identifier' || /^\$\$$|^\$stock/.test(name) || dotted(init?.callee) === '$.peekCtx' || dotted(init) === '$.data' || dotted(init) === '$.pine') continue
        const callee = init?.type === 'CallExpression' ? dotted(init.callee) : ''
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

/** The tokens of a program compiled for the site `own`. */
function jsProgram(body, own) {
  const main = [], functions = {}
  let unguarded = true
  const operand = node => { if (siteOf(node) === own && isGuard(node)) unguarded = false; for (const k of keys(node)) operand(k) }
  body.forEach(operand)
  jsStatements(body, own, main)
  for (const f of body.filter(s => s.type === 'FunctionDeclaration')) { const out = []; jsStatements(f.body.body, own, out); functions[f.id.name.replace(/^\$M_/, '')] = out }
  return {main, functions, unguarded}
}

/**
 * The requests of a program in the order `buildLtfSlices` finds them: the site,
 * whether it stands in a function, and whether in an IIFE (it has no slice).
 */
function sitesOf(body) {
  const out = [], names = new Set()
  const walk = (node, inside, arrow) => {
    if (node.type === 'CallExpression' && dotted(node.callee) === 'request.security') {
      const name = node.arguments[2]?.name
      if (name && !names.has(name)) { names.add(name); out.push({name, inside, arrow}) }
    }
    if (node.type === 'FunctionDeclaration') inside = true
    if (node.type === 'ArrowFunctionExpression') arrow = true
    for (const k of keys(node)) walk(k, inside, arrow)
  }
  for (const s of body) walk(s, false, false)
  return out
}

/** `request.param(…, $.stockRequestCaptureKey())` as the last statement: what it captures. */
const lifted = body => { const e = body?.at(-1)?.expression; return e?.type === 'CallExpression' && dotted(e.arguments[2]?.callee) === '$.stockRequestCaptureKey' ? e.arguments[0] : undefined }

/**
 * What the engine compiled, by request: its slices (`time:pN` first, then
 * `pN`), in the order of the requests; then the chart's program, then the
 * replay (the program with the operands).
 */
function jsRequests(codes, ours) {
  const programs = codes.map(parse)
  if (!programs.length) return undefined
  const replay = programs.at(-1), sites = sitesOf(replay)
  const needed = sites.filter(s => !s.arrow).length
  if (programs.length < needed + 1) return undefined
  // An identical request that was merged into an earlier one (§M1.7) leaves a
  // slice without its operand, which nothing runs.
  const names = node => siteOf(node) !== undefined ? [siteOf(node)] : keys(node).flatMap(names)
  const has = programs.map(body => new Set(body.flatMap(names)))
  // So does one whose value nothing reads; where its operand was lifted, the
  // text of the operand tells (its calls have numbers of their own).
  const plainText = node => JSON.stringify(node, (k, v) => k === 'start' || k === 'end' ? undefined : v)
  const operandOf = (node, name) => { if (siteOf(node) === name) return (isGuard(node) ? node.consequent : node).arguments[0]; for (const k of keys(node)) { const found = operandOf(k, name); if (found) return found } }
  const lone = (body, name) => { const own = operandOf({type: 'Program', body: replay}, name), value = lifted(body); return !own || !value || dotted(value.object?.callee) === '$.toTuple' || plainText(value) === plainText(own) }
  let next = 0
  return sites.map((site, k) => {
    const compiled = []
    // A site in an IIFE compiles nothing but, maybe, a time tuple: what comes
    // next may be the next site's.
    const timed = site.inside && (!site.arrow || ours[k]?.compiled[0]?.kind === 'Time')
    if (!site.arrow || timed) while (next < programs.length - 2 && (lifted(programs[next]) ? !lone(programs[next], site.name) : !has[next].has(site.name))) next++
    const take = kind => { compiled.push({kind, ...jsProgram(programs[next], site.name)}); next++ }
    const value = lifted(programs[next])
    if (timed && value?.type === 'MemberExpression' && dotted(value.object?.callee) === '$.toTuple') take('Time')
    if (site.arrow) compiled.push({kind: 'Whole', ...jsProgram(replay, site.name)})
    else take(lifted(programs[next]) ? 'Projected' : 'Slice')
    return compiled
  })
}

// ---------------------------------------------------------------------------
// The Rust side: the lines of the dump.

function rustTokens(lines) {
  const out = []
  for (const line of lines) {
    const users = [...line.matchAll(/([\w$]+)\[_fn\d+\]\(/g)].map(m => 'user ' + m[1])
    const text = line.trim()
    let m
    if ((m = /^temp_\d+ = ([\w.]+)\[/.exec(text)) && !/^[\w$]+\[_fn/.test(text.replace(/^temp_\d+ = /, '')) && /^(?:\w+\.\w|plot|fixnan|input|alert|fill|hline|bgcolor|barcolor|label|line|timestamp|year|month|weekofyear|dayofmonth|dayofweek|hour|minute|second)/.test(m[1])) out.push(...users, 'call ' + m[1])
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
function rustRequests(dump) {
  const sites = new Map(), called = new Set([...dump.split(/^request \d+ line /m)[0].matchAll(/request\.security\[(\d+)\]\(/g)].map(m => m[1]))
  let site, current
  for (const line of dump.split('\n')) {
    const r = /^request \d+ line (\d+) column (-?\d+) instance (\d+) /.exec(line)
    if (r) {
      // Nothing reads what it gives: the call is gone from both programs.
      if (!called.has(/^request (\d+)/.exec(line)[1])) { site = undefined; continue }
      const at = r.slice(1).map(Number), key = at.join(':')
      // A function lowered for several signatures: one written request.
      site = {at, key, columns: false, everywhere: / everywhere true$/.test(line), direct: / direct true /.test(line), compiled: []}
      if (!sites.has(key)) sites.set(key, [])
      sites.get(key).push(site)
      current = undefined
      continue
    }
    if (!site) continue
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
  return [...sites.values()].map(copies => copies.find(c => c.columns || c.compiled.length)).filter(Boolean)
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2])
    .map(s => ({...s, compiled: s.compiled.map(c => ({kind: c.kind, ...program(c.lines)}))}))
}

// ---------------------------------------------------------------------------

const chart = market({from: '2025-12-15', to: '2026-02-11'})
const answer = answers(chart, {'TWSE:2317': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TWSE:2317'}), 'TPEX:6488': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TPEX:6488'})})
const js = new Oracle({engine: 'js', runtime: await runtimeOption('plain'), dump: true})
const bars = chart.chart('1D', 3)
const tally = {scripts: 0, unsupported: 0, notCompiled: 0, unmatched: 0, requests: 0, slices: 0, columns: 0, same: 0, reordered: 0, different: 0, onlyJs: 0, everywhere: 0, kinds: {}}
const seen = new Map()
// JavaScript locals (loop counters, discriminants, the results of loops), pure
// functions of a loop's header and constant getters have no fixed place in the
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
const plain = tokens => tokens.map(t => t.replace('color._stockTint', 'color.new').replace('array.__from_int', 'array.from'))
  .filter(t => !enums.has(t.slice(5)) && !variables.test(t) && !/^call (?:request\.merge|bgcolor|barcolor|plot(?:shape|char|arrow)|alertcondition)$/.test(t) && t !== 'local' && t !== 'setfield' && !/^call (?:fixnan$|color\.[a-z]+|math\.(?!sum$|random$)\w+)$/.test(t) || /^call color\.(?:new|rgb|from_gradient)$/.test(t))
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
  const rust = await rustIr(source)
  if (rust.error) { tally[rust.error.startsWith('not supported') ? 'unsupported' : 'notCompiled']++; continue }
  const run = await js.run(source, bars, chart.at('1D'), {answer})
  const ours = rustRequests(rust.value.dump), theirs = jsRequests(run.code, ours)
  if (theirs?.length !== ours.length) { tally.unmatched++; console.log(`script ${files[i] ?? i}: ${theirs?.length} requests against ${ours.length}`); continue }
  theirs.forEach((compiled, k) => {
    const request = ours[k]
    tally.requests++
    if (request.columns) { tally.columns++; return }
    if (request.everywhere) tally.everywhere++
    const report = (kind, name, at, x, y) => { if (show || tally.different <= 8) console.log(`script ${files[i] ?? i} request ${k} (${request.key}) ${kind} ${name}, statement ${at}\n  js:   ${x.slice(Math.max(0, at - 3), at + 5).join(' | ')}\n  rust: ${y.slice(Math.max(0, at - 3), at + 5).join(' | ')}`) }
    const kinds = [compiled, request.compiled].map(c => c.map(p => p.kind).join(' '))
    if (kinds[0] !== kinds[1]) { tally.different++; report('plan', kinds.join(' against '), 0, [], []); return }
    compiled.forEach((a, n) => {
      const b = request.compiled[n], kind = a.kind
      const [variable, own] = [a, b].map(s => stateful([...s.main, ...Object.values(s.functions).flat()]))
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
      const bad = parts.filter(([n, x, y]) => n === 'main' ? first(x, y) !== undefined : !x.every(t => y.includes(t)))
      if ([...variable].some(v => !own.has(v))) tally.onlyJs++
      if ([...own].some(v => !variable.has(v))) bad.push(['variables', [...variable], [...own]])
      // An operand of candles and literals alone has no guard either (R32, R40).
      if (kind !== 'Projected' && kind !== 'Time' && (request.everywhere || request.direct) !== a.unguarded) bad.push(['everywhere', [String(a.unguarded)], [String(request.everywhere)]])
      if (!bad.length) { tally.same++; return }
      if (bad.every(([n, x, y]) => n === 'main' ? runs(x) === runs(y) : !['variables', 'everywhere'].includes(n) && x.every(t => y.some(u => runs(t.split(' | ')) === runs(u.split(' | ')))))) { tally.reordered++; return }
      tally.different++
      for (const [name, x, y] of bad) report(kind, name, first(x, y), x, y)
    })
  })
}
js.close()
child.stdin.end()
console.log(JSON.stringify({seed, generator: files.length ? undefined : generator, ...tally, statements: Object.fromEntries([...seen].sort((a, b) => b[1] - a[1]))}, null, 1))
process.exitCode = tally.different ? 1 : 0
