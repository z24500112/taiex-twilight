// SPDX-License-Identifier: AGPL-3.0-only
//
// Mutation test for the Rust Pine parser: takes v6 scripts from testdata/,
// breaks them in small random ways (characters, tokens, lines and
// indentation inserted, deleted, duplicated or moved), writes the mutants
// to a temporary directory and compares the Rust parser with the JavaScript
// engine's parser on them (parse-compare.mjs). Most mutants fail to parse,
// so this exercises the error paths: same message, same line and column.
//
//   node pine-rs/tools/parse-fuzz.mjs [--count N] [--seed S] [--show N]

import {spawnSync} from 'node:child_process'
import {mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

const argv = process.argv.slice(2)
let count = 3000, seed = 1, show = 10
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--count') count = Number(argv[++i])
  else if (argv[i] === '--seed') seed = Number(argv[++i])
  else if (argv[i] === '--show') show = Number(argv[++i])
}

// mulberry32
let state = seed >>> 0
const random = () => {
  state = (state + 0x6D2B79F5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = list => list[Math.floor(random() * list.length)]
const int = n => Math.floor(random() * n)

const sources = []
for (const entry of readdirSync(join(root, 'testdata'), {withFileTypes: true, recursive: true})) {
  if (!entry.isFile() || !entry.name.endsWith('.pine')) continue
  const text = readFileSync(join(entry.parentPath ?? entry.path, entry.name), 'utf8')
  if (/^\s*\/\/\s*@version\s*=\s*6\s*$/im.test(text) && text.length < 20000) sources.push(text)
}

const chars = [...'()[]{},.:=?<>+-*/%!"\'#\t \n;$&|\\_xA19'.split(''), '\r\n', '\u4e2d', '\u{1F600}']
const tokens = ['if ', 'else', 'else if ', '=>', ':=', '=', 'var ', 'varip ', '[', ']', '"""', "'''", 'type ', 'method ', 'enum ',
  'switch', 'for ', ' to ', ' by ', ' in ', 'export ', 'import ', 'once', ' and ', ' or ', 'not ', '#fff', '#12345678', '#1234567',
  '1e5', '.5', '1.', '1e+', 'text', 'range', '_', 'while ', 'break', 'continue', 'float ', 'array<float> ', 'int[] ', 'series ',
  'map<string, int>', '?', ' : ', 'f(', ')', 'na', 'true', '"a\\"b"', "'x", 'x =', 'x :=', '[a, b] =', '//', '// c\n', 'array.new<float>()',
  '(', ',', '.', 'return', 'as ', 'user/lib/1', 'max_bars_back(', 'request.security(', 'f()', '.x := 1', '$x', '\\\n']

function mutate(text) {
  const lines = text.split('\n')
  const at = () => int(text.length + 1)
  switch (int(9)) {
    case 0: { const i = at(); return text.slice(0, i) + text.slice(i + 1) }
    case 1: { const i = at(); return text.slice(0, i) + pick(chars) + text.slice(i) }
    case 2: { const i = at(); return text.slice(0, i) + pick(tokens) + text.slice(i) }
    case 3: { lines.splice(int(lines.length), 1); return lines.join('\n') }
    case 4: { const i = int(lines.length); lines.splice(i, 0, lines[i]); return lines.join('\n') }
    case 5: {
      const i = int(lines.length)
      const change = pick([' ', '  ', '    ', '\t', '      ', '-1', '-2', '-4'])
      lines[i] = change.startsWith('-') ? lines[i].replace(new RegExp('^ {0,' + change.slice(1) + '}'), '') : change + lines[i]
      return lines.join('\n')
    }
    case 6: { const i = int(Math.max(1, lines.length - 1)); [lines[i], lines[i + 1]] = [lines[i + 1] ?? '', lines[i]]; return lines.join('\n') }
    case 7: { const i = at(), n = 1 + int(12); return text.slice(0, i) + text.slice(i + n) }
    default: {
      // cut the script short
      return text.slice(0, at())
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), 'pine-rs-fuzz-'))
const files = []
for (let n = 0; n < count; n++) {
  let text = pick(sources)
  for (let k = 1 + int(3); k > 0; k--) text = mutate(text)
  const file = join(dir, `mutant-${String(n).padStart(5, '0')}.pine`)
  writeFileSync(file, text)
  files.push(file)
}
const list = join(dir, 'files.txt')
writeFileSync(list, files.join('\n') + '\n')
console.log(`${count} mutants of ${sources.length} scripts (seed ${seed}) in ${dir}`)
const result = spawnSync(process.execPath, [join(here, 'parse-compare.mjs'), '--show', String(show), '--list', list], {stdio: 'inherit'})
process.exit(result.status ?? 1)
