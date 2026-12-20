// SPDX-License-Identifier: AGPL-3.0-only
//
// Compares the Rust Pine parser (pine-rs/pine-syntax) with the JavaScript
// engine's parser (parse-oracle.mjs) over the .pine files of testdata/:
// the same files must parse, to the same tree (in PineTS's shape, with every
// recorded position), and the same files must fail, with the same message
// at the same line and column.
//
//   node pine-rs/tools/parse-compare.mjs [--versions 6|5,6 | --all] [--web-tests] [--fixtures]
//                                        [--show N] [--debug] [--list FILE] [FILE...]
//
// Without files it takes every testdata/**/*.pine whose first `//@version=`
// line names one of --versions (default 6); --all takes every version,
// also those the engine refuses before parsing (v1-v4, none). --list reads
// file paths from a file. --web-tests adds the scripts written out in
// web/tests/*.test.mjs, --fixtures the scripts of pine-syntax/tests/syntax.
// --debug uses the debug build.

import {spawnSync} from 'node:child_process'
import {mkdtempSync, openSync, closeSync, readdirSync, readFileSync, writeFileSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {webTestScripts} from './web-test-scripts.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const workspace = resolve(here, '..')

const argv = process.argv.slice(2)
let versions = [6], show = 5, debug = false, all = false, webTests = false, fixtures = false
const explicit = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--versions') versions = argv[++i].split(',').map(Number)
  else if (argv[i] === '--all') all = true
  else if (argv[i] === '--web-tests') webTests = true
  else if (argv[i] === '--fixtures') fixtures = true
  else if (argv[i] === '--list') explicit.push(...readFileSync(argv[++i], 'utf8').split(/\r?\n/).filter(Boolean).map(f => resolve(f)))
  else if (argv[i] === '--show') show = Number(argv[++i])
  else if (argv[i] === '--debug') debug = true
  else explicit.push(resolve(argv[i]))
}

function* walk(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.name.endsWith('.pine')) yield path
  }
}

// version.ts: the first `//@version=N` line.
const versionOf = source => {
  const match = /^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im.exec(source)
  return match ? Number(match[1]) : null
}

const corpus = []
for (const file of explicit.length ? explicit : walk(join(root, 'testdata'))) {
  const version = versionOf(readFileSync(file, 'utf8'))
  if (explicit.length || all || versions.includes(version)) corpus.push({file: file.replace(/\\/g, '/'), version})
}
corpus.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)

const work = mkdtempSync(join(tmpdir(), 'pine-rs-compare-'))
if (webTests) {
  webTestScripts(root).forEach((script, n) => {
    const file = join(work, `web-test-${String(n).padStart(4, '0')}.pine`).replace(/\\/g, '/')
    writeFileSync(file, script)
    corpus.push({file, version: 'web-tests'})
  })
}
if (fixtures) {
  for (const file of walk(join(workspace, 'pine-syntax/tests/syntax'))) corpus.push({file: file.replace(/\\/g, '/'), version: 'fixtures'})
}
const list = join(work, 'files.txt')
writeFileSync(list, corpus.map(c => c.file).join('\n') + '\n')

function run(name, command, args, cwd) {
  const outFile = join(work, name + '.ndjson')
  const out = openSync(outFile, 'w')
  const result = spawnSync(command, args, {cwd, stdio: ['ignore', out, 'pipe'], encoding: 'utf8', shell: false})
  closeSync(out)
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '')
    throw Error(`${name} failed with status ${result.status}`)
  }
  const timing = (result.stderr ?? '').split(/\r?\n/).filter(l => /lex\+parse/.test(l)).join(' ')
  return {lines: readFileSync(outFile, 'utf8').split('\n').filter(Boolean), timing}
}

const build = spawnSync('cargo', ['build', '-q', ...(debug ? [] : ['--release']), '-p', 'pine-syntax', '--example', 'parse-corpus'],
  {cwd: workspace, stdio: 'inherit', shell: process.platform === 'win32'})
if (build.status !== 0) throw Error('cargo build failed')
const exe = join(workspace, 'target', debug ? 'debug' : 'release', 'examples', 'parse-corpus' + (process.platform === 'win32' ? '.exe' : ''))
statSync(exe)

const oracle = run('oracle', process.execPath, ['--no-warnings', '--experimental-transform-types', join(here, 'parse-oracle.mjs'), '--time', '--list', list], root)
const rust = run('rust', exe, ['--time', '--list', list], root)
if (oracle.lines.length !== corpus.length || rust.lines.length !== corpus.length)
  throw Error(`line counts: corpus ${corpus.length}, oracle ${oracle.lines.length}, rust ${rust.lines.length}`)

// Generated temporaries are numbered by parse order; number them by first
// appearance (keys visited in sorted order) on both sides.
function canonical(value) {
  const maps = new Map()
  const rename = text => {
    const match = /^(__for_up|__once_|__loopValue_)(\d+)$/.exec(text)
    if (!match) return text
    if (!maps.has(match[1])) maps.set(match[1], new Map())
    const map = maps.get(match[1])
    if (!map.has(text)) map.set(text, match[1] + map.size)
    return map.get(text)
  }
  const visit = v => {
    if (typeof v === 'string') return rename(v)
    if (Array.isArray(v)) return v.map(visit)
    if (v && typeof v === 'object') {
      const out = {}
      for (const key of Object.keys(v).sort()) if (v[key] !== undefined) out[key] = visit(v[key])
      return out
    }
    return v
  }
  return visit(value)
}

// First difference between two JSON values: [path, left, right] or null.
function difference(a, b, path = '$') {
  if (a === b) return null
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return [path, a, b]
  if (Array.isArray(a) !== Array.isArray(b)) return [path, a, b]
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = difference(a[i], b[i], `${path}[${i}]`)
      if (d) return d
    }
    return null
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  for (const key of keys) {
    const d = difference(a[key], b[key], `${path}.${key}`)
    if (d) return d
  }
  return null
}

const brief = v => {
  const text = JSON.stringify(v)
  return text === undefined ? 'undefined' : text.length > 300 ? text.slice(0, 300) + '…' : text
}

const byVersion = new Map()
const counter = version => {
  if (!byVersion.has(version)) byVersion.set(version, {
    total: 0, sameTree: 0, sameError: 0, treeDiffers: 0, errorDiffers: 0, onlyJsParses: 0, onlyRustParses: 0, mismatches: []})
  return byVersion.get(version)
}

for (let i = 0; i < corpus.length; i++) {
  const js = JSON.parse(oracle.lines[i]), rs = JSON.parse(rust.lines[i])
  if (js.file !== corpus[i].file || rs.file !== corpus[i].file) throw Error('file order differs at ' + i)
  const c = counter(corpus[i].version)
  c.total++
  const name = relative(root, corpus[i].file).replace(/\\/g, '/')
  if (js.ok && rs.ok) {
    const d = difference(canonical(js.ast), canonical(rs.ast))
    if (!d) c.sameTree++
    else {
      c.treeDiffers++
      c.mismatches.push(`樹不同 ${name}\n    位置 ${d[0]}\n    JS   ${brief(d[1])}\n    Rust ${brief(d[2])}`)
    }
  } else if (!js.ok && !rs.ok) {
    // "Unexpected character" on a character outside the BMP names its lone
    // high surrogate, which a Rust string cannot hold: Rust names U+FFFD,
    // what a browser shows for the lone surrogate.
    js.error.text = js.error.text.toWellFormed()
    js.error.message = js.error.message.toWellFormed()
    const same = js.error.text === rs.error.text && js.error.line === rs.error.line && js.error.column === rs.error.column &&
      js.error.message === rs.error.message
    if (same) c.sameError++
    else {
      c.errorDiffers++
      c.mismatches.push(`錯誤不同 ${name}\n    JS   ${brief(js.error)}\n    Rust ${brief(rs.error)}`)
    }
  } else if (js.ok) {
    c.onlyJsParses++
    c.mismatches.push(`只有 JS 能解析 ${name}\n    Rust ${brief(rs.error)}`)
  } else {
    c.onlyRustParses++
    c.mismatches.push(`只有 Rust 能解析 ${name}\n    JS   ${brief(js.error)}`)
  }
}

console.log('版本 | 檔案 | 同樹 | 同錯誤 | 樹不同 | 錯誤不同 | 只有JS解析 | 只有Rust解析')
for (const [version, c] of [...byVersion].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
  console.log(`${typeof version === 'number' ? 'v' : ''}${version} | ${c.total} | ${c.sameTree} | ${c.sameError} | ${c.treeDiffers} | ${c.errorDiffers} | ${c.onlyJsParses} | ${c.onlyRustParses}`)
}
for (const [version, c] of byVersion) {
  if (!c.mismatches.length) continue
  console.log(`\nv${version} 前 ${Math.min(show, c.mismatches.length)} 筆不一致（共 ${c.mismatches.length} 筆）：`)
  for (const m of c.mismatches.slice(0, show)) console.log('  ' + m)
}
console.log('\n時間：' + oracle.timing + '；' + rust.timing)
console.log('輸出：' + work)
