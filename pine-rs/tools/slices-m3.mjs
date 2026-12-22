// SPDX-License-Identifier: AGPL-3.0-only
//
// L3 for the requests (DESIGN-M3.md §M9): what the JavaScript engine runs on
// the bars of each request.security() (the slices it compiles, captured as
// dump-transpiled.mjs does) against the slices of the Rust compiler
// (`__ir`, --keep-calls: before the calls that cannot fail are left out),
// statement by statement: every declaration, assignment, `if`, loop, hoisted
// built-in call and user call, in order, and the same of every user function.
//
//   node pine-rs/tools/slices-m3.mjs [--count 500] [--seed 1] [--generator gen-m3a.mjs] [--rust-host <exe>] [--show]
//   node pine-rs/tools/slices-m3.mjs <script.pine>...
//
// The records of arguments (`const pN = $.param(...)`) and in-place built-ins
// (`nz(p1)`) are no statements in the Rust IR and are left out on both sides;
// the operand of another request, which stays in the JavaScript text behind a
// guard that is false there, too.
import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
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
const files = args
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
// are one name.
const slotName = name => name?.replace(/^(fn|if|els|for|whl|while|sw|blk|once)\d+_/, '$1_').replace(/_temp_\d+$/, '_temp')
const slotOf = node => slotName(/^\$\$?\.(?:let|var|const)\.(.+)$/.exec(dotted(node))?.[1])
const builtin = name => name.replace(/\.any$/, '')
const isGuard = node => node?.type === 'ConditionalExpression' && /^stockRequestEvaluation$/.test(node.test.callee?.property?.name ?? '')
/** The site a guarded or bare `request.param(…, 'pN')` is of. */
const siteOf = node => { const p = isGuard(node) ? node.consequent : node; return dotted(p?.callee) === 'request.param' ? String(p.arguments[2]?.value ?? '') : undefined }
const guardSite = node => { let t = node.test; return t.arguments?.[0]?.value }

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

/** The last statement of a program, inside its last block. */
const lastOf = list => { const s = list.at(-1); return s?.type === 'BlockStatement' ? lastOf(s.body) : s }

function jsSlice(code) {
  const program = acorn.parse(code.replace(/; return _r;\s*$/, ''), {ecmaVersion: 'latest', allowReturnOutsideFunction: true})
  const arrow = program.body[0].declarations[0].init
  const body = arrow.body.body
  const last = lastOf(body), own = last?.type === 'VariableDeclaration' ? siteOf(last.declarations[0].init) : undefined
  if (!own) return undefined
  const main = [], functions = {}
  jsStatements(body, own, main)
  for (const f of body.filter(s => s.type === 'FunctionDeclaration')) { const out = []; jsStatements(f.body.body, own, out); functions[f.id.name.replace(/^\$M_/, '')] = out }
  // `const pN = request.param(...)` without its guard: the operand runs in
  // every context (it writes a collection, or is of candles and literals).
  return {main, functions, unguarded: !isGuard(last.declarations[0].init)}
}

// ---------------------------------------------------------------------------
// The Rust side: the lines of the dump.

function rustTokens(lines) {
  const out = []
  for (const line of lines) {
    const users = [...line.matchAll(/([\w$]+)\[_fn\d+\]\(/g)].map(m => 'user ' + m[1])
    const text = line.trim()
    let m
    if ((m = /^temp_\d+ = ([\w.]+)\[/.exec(text)) && !/^[\w$]+\[_fn/.test(text.replace(/^temp_\d+ = /, '')) && /^(?:\w+\.\w|plot|fixnan|input|alert|fill|hline|bgcolor|barcolor|label|line)/.test(m[1])) out.push(...users, 'call ' + m[1])
    else if (/^temp_\d+ = |^\S+ \(temp_\d+\) = param |^capture /.test(text)) out.push(...users)
    else if ((m = /^\d+: (init|initvar|initvar-loop|set|destroy) (\S+)/.exec(text))) out.push(`${m[1].replace('-loop', '')} ${slotName(m[2])}`, ...users)
    else if (/^\d+: local\d+ =/.test(text)) out.push('local', ...users)
    else if (/^\d+: setfield/.test(text)) out.push('setfield', ...users)
    else if ((m = /^\d+: (if|for|while|return|break|continue)\b/.exec(text))) out.push(m[1], ...users)
    else out.push(...users)
  }
  return out
}

function rustSlices(dump) {
  const out = []
  let current
  for (const line of dump.split('\n')) {
    if (/^request \d+ /.test(line)) { current = {lines: [], columns: false, everywhere: / everywhere true$/.test(line), direct: / direct true /.test(line), line: +/line (\d+)/.exec(line)[1]}; out.push(current); continue }
    if (!current) continue
    if (/^ {2}columns /.test(line)) current.columns = true
    else if (line.startsWith('  | ')) current.lines.push(line.slice(4))
  }
  return out.filter(s => s.columns || s.lines.length).map(s => {
    const functions = {}
    let main = [], target
    for (const line of s.lines) {
      const f = /^function \d+ (\S+?)\(/.exec(line)
      if (f) functions[f[1] + (functions[f[1]] ? '$type' + Object.keys(functions).length : '')] = target = []
      else if (line === 'main') target = main
      else if (/^(?:slot|declaration) /.test(line)) continue
      else target?.push(line)
    }
    return {columns: s.columns, everywhere: s.everywhere, direct: s.direct, main: rustTokens(main), functions: Object.fromEntries(Object.entries(functions).map(([k, v]) => [k, rustTokens(v)]))}
  })
}

// ---------------------------------------------------------------------------

const chart = market({from: '2025-12-15', to: '2026-02-11'})
const answer = answers(chart, {'TWSE:2317': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TWSE:2317'}), 'TPEX:6488': market({from: '2025-12-15', to: '2026-02-11', symbol: 'TPEX:6488'})})
const js = new Oracle({engine: 'js', runtime: await runtimeOption('plain'), dump: true})
const bars = chart.chart('1D', 3)
const tally = {scripts: 0, unsupported: 0, notCompiled: 0, merged: 0, slices: 0, columns: 0, same: 0, different: 0, onlyJs: 0, everywhere: 0}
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
  .filter(t => !enums.has(t.slice(5)) && !variables.test(t) && t !== 'local' && t !== 'setfield' && !/^call (?:fixnan$|color\.[a-z]+|math\.(?!sum$|random$)\w+)$/.test(t) || /^call color\.(?:new|rgb|from_gradient)$/.test(t))
/** A function's Pine name: overloads and specialisations are one name, their bodies together. */
const base = name => name.replace(/\$(?:overload|type)\d+/g, '')
const grouped = functions => {
  const out = {}
  for (const [name, body] of Object.entries(functions)) (out[base(name)] ??= []).push(plain(body.map(t => t.startsWith('user ') ? 'user ' + base(t.slice(5)) : t)).join(' | '))
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...new Set(v)].sort()]))
}
const first = (a, b) => { const i = Array.from({length: Math.max(a.length, b.length)}).findIndex((_, i) => a[i] !== b[i]); return i < 0 ? undefined : i }
for (let i = 0; i < (files.length || count); i++) {
  const source = files.length ? readFileSync(files[i], 'utf8') : generateScript(random(seed * 100003 + i), i)
  tally.scripts++
  const rust = await rustIr(source)
  if (rust.error) { tally[rust.error.startsWith('not supported') ? 'unsupported' : 'notCompiled']++; continue }
  const run = await js.run(source, bars, chart.at('1D'), {answer})
  const slices = run.code.map(jsSlice).filter(Boolean), ours = rustSlices(rust.value.dump)
  // Identical requests are one in the JavaScript program (§M1.7).
  if (slices.length !== ours.length) { tally.merged++; if (show) console.log(`script ${i}: ${slices.length} slices against ${ours.length}`); continue }
  slices.forEach((a, k) => {
    const b = ours[k]
    const [theirs, mine] = [a, b].map(s => stateful([...s.main, ...Object.values(s.functions).flat()]))
    for (const s of [a, b]) { s.main = plain(s.main.map(t => t.startsWith('user ') ? 'user ' + base(t.slice(5)) : t)); s.functions = grouped(s.functions) }
    if (b.columns) { tally.columns++; return }
    tally.slices++
    if (b.everywhere) tally.everywhere++
    // A method keeps its function in the JavaScript text even where nothing calls it.
    const used = new Set([...a.main, ...Object.values(a.functions).flat(), ...b.main, ...Object.values(b.functions).flat()].flatMap(t => [...t.matchAll(/user (\S+)/g)].map(m => m[1])))
    const parts = [['main', a.main, b.main], ...Object.keys({...a.functions, ...b.functions}).filter(f => used.has(f)).map(f => [f, a.functions[f] ?? ['(absent)'], b.functions[f] ?? ['(absent)']])]
    for (const t of a.main) seen.set(t.split(' ')[0], (seen.get(t.split(' ')[0]) ?? 0) + 1)
    // Rust compiles a function once per signature of argument types, and the
    // bodies may differ where a type decides how a value is written.
    const bad = parts.filter(([n, x, y]) => n === 'main' ? first(x, y) !== undefined : !x.every(t => y.includes(t)))
    if ([...theirs].some(v => !mine.has(v))) tally.onlyJs++
    if ([...mine].some(v => !theirs.has(v))) bad.push(['variables', [...theirs], [...mine]])
    // An operand of candles and literals alone has no guard either (R32, R40).
    if ((b.everywhere || b.direct) !== a.unguarded) bad.push(['everywhere', [String(a.unguarded)], [String(b.everywhere)]])
    if (!bad.length) { tally.same++; return }
    tally.different++
    if (show || tally.different <= 8) for (const [name, x, y] of bad) { const at = first(x, y); console.log(`script ${files[i] ?? i} request ${k} ${name}, statement ${at}\n  js:   ${x.slice(Math.max(0, at - 3), at + 5).join(' | ')}\n  rust: ${y.slice(Math.max(0, at - 3), at + 5).join(' | ')}`) }
  })
}
js.close()
child.stdin.end()
console.log(JSON.stringify({seed, generator: files.length ? undefined : generator, ...tally, statements: Object.fromEntries([...seen].sort((a, b) => b[1] - a[1]))}, null, 1))
process.exitCode = tally.different ? 1 : 0
