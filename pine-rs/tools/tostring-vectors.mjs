// SPDX-License-Identifier: AGPL-3.0-only
//
// String(x) of JavaScript against pine_num::js::number_to_string on random
// doubles, decimal-looking prices, exact ties between two shortest digit
// strings (integers plus k/2^m at large magnitudes) and subnormals.
//
//   cargo build --release --manifest-path pine-rs/Cargo.toml -p pine-num --example js_tostring
//   node pine-rs/tools/tostring-vectors.mjs [count]
import {spawnSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exe = path.join(root, 'target', 'release', 'examples', process.platform === 'win32' ? 'js_tostring.exe' : 'js_tostring')
const count = +(process.argv[2] ?? 200000)
let seed = 12345
const rand = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 }
const view = new DataView(new ArrayBuffer(8))
const values = []
for (let i = 0; i < count; i++) {
  const kind = i % 5
  let x
  if (kind === 0) { view.setUint32(0, Math.floor(rand() * 2 ** 32)); view.setUint32(4, Math.floor(rand() * 2 ** 32)); x = view.getFloat64(0) }
  else if (kind === 1) x = Math.round(rand() * 1e7) / 100 + Math.round(rand() * 1e5) / 1000
  else if (kind === 2) x = Math.floor(rand() * 2 ** (30 + Math.floor(rand() * 30))) + Math.floor(rand() * 64) / 2 ** (1 + Math.floor(rand() * 6))
  else if (kind === 3) x = Math.floor(rand() * 100000) * 5e-324
  else x = (Math.floor(rand() * 1e6) / (1 + Math.floor(rand() * 999))) * 10 ** (Math.floor(rand() * 40) - 20)
  if (!Number.isFinite(x)) x = rand()
  values.push(x)
}
const hex = values.map(x => { view.setFloat64(0, x); return view.getBigUint64(0).toString(16).padStart(16, '0') }).join('\n') + '\n'
const run = spawnSync(exe, [], {input: hex, maxBuffer: 1 << 30, encoding: 'utf8'})
if (run.status !== 0) throw Error(run.stderr || 'js_tostring failed')
const lines = run.stdout.split('\n')
let different = 0
for (let i = 0; i < values.length; i++) {
  if (String(values[i]) !== lines[i]) { if (different++ < 10) console.log(`${String(values[i])} js, ${lines[i]} rust`) }
}
console.log(JSON.stringify({count: values.length, different}))
process.exitCode = different ? 1 : 0
