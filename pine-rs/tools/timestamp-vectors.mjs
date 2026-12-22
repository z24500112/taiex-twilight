// SPDX-License-Identifier: AGPL-3.0-only
//
// Date strings (`timestamp("…")`, web/src/pine-timestamp.ts) read by Node and
// by the Rust port of V8's `Date.parse` (pine-std/src/timestamp.rs): random
// strings built from the pieces dates are written with, whole and damaged.
//
//   cargo build --release -p pine-std --example timestamp
//   node pine-rs/tools/timestamp-vectors.mjs [count] [seed]
import {spawnSync} from 'node:child_process'
import path from 'node:path'
import {random, root} from './diff-run.mjs'

const count = +(process.argv[2] ?? 200000), r = random(+(process.argv[3] ?? 1))
const pick = list => list[Math.floor(r() * list.length)], chance = p => r() < p, int = n => Math.floor(r() * n)
const pad = (n, w = 2) => String(n).padStart(w, '0')

// parsePineTimestampString(dateString), as the site has it.
function reference(dateString) {
  const text = dateString.trim()
  if (/(?:z|[+-]\d{2}:?\d{2})$/i.test(text)) return Date.parse(text)
  if (/\b(?:GMT|UTC)(?:[+-]\d{1,4}(?::\d{2})?)?$|\s(?:[ECMP][DS]T|UT)$/i.test(text)) return Date.parse(text)
  const iso = Date.parse(text.replace(/\s+/, 'T') + 'Z')
  return Number.isNaN(iso) ? Date.parse(text + ' UTC') : iso
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'January', 'september', 'DECEMBER', 'Sept', 'Ja', 'Foo']
const ZONES = ['', '', '', 'Z', ' UTC', ' GMT', ' GMT+8', ' UTC-0500', ' +0800', '+08:00', '-03:30', ' EST', ' PDT', ' GMT+5:30', ' UT', ' +08', 'z', ' CET', ' (Taipei)']
const clock = () => pick(['', '', ` ${pad(int(25))}:${pad(int(61))}`, ` ${pad(int(24))}:${pad(int(60))}:${pad(int(61))}`, ` ${int(13)}:${pad(int(60))} ${pick(['AM', 'PM', 'am'])}`,
  ` ${pad(int(24))}:${pad(int(60))}:${pad(int(60))}.${int(100000)}`, ` ${int(30)}`, ` ${pad(int(24))}`])
const year = () => pick([2000 + int(40), 1970 + int(60), int(100), 1000 + int(9000), int(10000), pad(int(10000), 4)])
function date() {
  switch (int(8)) {
    case 0: case 1: return `${pad(year(), 4)}-${pad(int(14))}-${pad(int(33))}${clock().replace(' ', pick(['T', ' ', 'T', '  ', 't']))}`
    case 2: return `${int(33)} ${pick(MONTHS)} ${year()}${clock()}`
    case 3: return `${pick(MONTHS)} ${int(33)}${pick(['', ','])} ${year()}${clock()}`
    case 4: return `${int(14)}/${int(33)}/${year()}${clock()}`
    case 5: return `${pick(['Mon', 'Tuesday', 'xyz'])}${pick([',', ''])} ${int(33)} ${pick(MONTHS)} ${year()}${clock()}`
    case 6: return `${pad(year(), 4)}${pick(['-', '/', '.'])}${int(14)}${pick(['-', '/', '.'])}${int(33)}${clock()}`
    default: return `${pick(['+', '-', ''])}${pad(int(1000000), 6)}-${pad(int(13))}-${pad(int(32))}${pick(['', 'T00:00', 'T12:30:15'])}`
  }
}
function damage(s) {
  const i = int(s.length + 1)
  return pick([s.slice(0, i) + s.slice(i + 1), s.slice(0, i) + pick([' ', '-', ':', '.', 'T', '1', '0', '/', '+', '(x)', ',', 'a', '中']) + s.slice(i), s.slice(0, i), s])
}
const texts = Array.from({length: count}, () => { let s = date() + pick(ZONES); if (chance(0.35)) s = damage(s); if (chance(0.05)) s = damage(s); return s })
const escape = s => [...s].map(c => /[\x20-\x5b\x5d-\x7e]/.test(c) ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('')
const exe = path.join(root, 'pine-rs/target/release/examples/timestamp' + (process.platform === 'win32' ? '.exe' : ''))
const done = spawnSync(exe, {input: texts.map(escape).join('\n') + '\n', maxBuffer: 1 << 28, encoding: 'utf8'})
const lines = done.stdout.split('\n')
let same = 0, local = 0, valid = 0
const different = []
texts.forEach((text, i) => {
  const js = reference(text), rust = lines[i]
  if (rust === 'local') { local++; if (Number.isNaN(js)) different.push([text, js, rust]); return }
  if (!Number.isNaN(js)) valid++
  if (Object.is(js, rust === 'NaN' ? NaN : Number(rust))) same++
  else different.push([text, js, rust])
})
console.log(JSON.stringify({count, same, valid, local, different: different.length}))
for (const d of different.slice(0, 30)) console.log(JSON.stringify(d))
process.exitCode = different.length ? 1 : 0
