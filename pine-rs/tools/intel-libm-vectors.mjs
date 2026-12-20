// SPDX-License-Identifier: AGPL-3.0-only
//
// Usage: node --experimental-strip-types pine-rs/tools/intel-libm-vectors.mjs <out.bin> [count]
//
// Records the results of the JavaScript engine's math functions
// (web/src/pine-libm.ts, web/src/pine-numbers.ts) for `count` (default
// 200000) deterministic pseudo-random arguments per function, drawn to reach
// the rarely taken paths too: every bit pattern, huge trigonometric
// arguments, exp near overflow and underflow, subnormal logarithms, pow with
// negative bases, integer exponents and results at the edges of the range.
// The ignored test `matches_the_javascript_engine` of pine-num compares:
//
//     PINE_NUM_JS_VECTORS=<out.bin> cargo test -p pine-num --release -- --ignored
//
// It also prints the JavaScript engine's nanoseconds per call on the inputs
// of pine-rs/pine-num/examples/bench.rs.
//
// Format: for each function in `names` order, a u32 count, then per case the
// argument bits (u64), the second argument bits for pow (u64) and the result
// bits (u64), all little-endian.
import {writeFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const libm = await import(pathToFileURL(resolve(root, 'web/src/pine-libm.ts')).href)
const numbers = await import(pathToFileURL(resolve(root, 'web/src/pine-numbers.ts')).href)
const [out, countText] = process.argv.slice(2)
if (!out) throw Error('usage: intel-libm-vectors.mjs <out.bin> [count]')
const count = Number(countText ?? 200000)

// splitmix64, so that the Rust benchmark can draw the same numbers.
let state = 0x9e3779b97f4a7c15n
function next() {
  state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n)
  let z = state
  z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n)
  z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn)
  return z ^ (z >> 31n)
}
const view = new DataView(new ArrayBuffer(8))
const fromBits = b => { view.setBigUint64(0, b); return view.getFloat64(0) }
const toBits = x => { view.setFloat64(0, x); return view.getBigUint64(0) }
const unit = () => Number(next() >> 11n) / 2 ** 53
const uniform = (lo, hi) => lo + (hi - lo) * unit()
const any = () => fromBits(next())
const pick = list => list[Number(next() % BigInt(list.length))]
// A double whose binary exponent is uniform in [lo, hi].
const scaled = (lo, hi) => (1 + unit()) * 2 ** Math.floor(uniform(lo, hi + 1))
const signed = x => (next() & 1n ? -x : x)
// Neighbours of x, a few ulps away.
const near = x => fromBits(BigInt.asUintN(64, toBits(x) + BigInt(Math.floor(uniform(-8, 9)))))
const specials = [0, -0, Infinity, -Infinity, NaN, 1, -1, 0.5, -0.5, 2, -2, Number.MIN_VALUE, -Number.MIN_VALUE,
  2 ** -1022, Number.MAX_VALUE, -Number.MAX_VALUE, Math.PI, Math.PI / 2, Math.PI / 4, Math.E, 10, 0.1, 1e-300, 1e300]

const draw = {
  sin: () => pick([any, () => signed(scaled(-30, 3)), () => uniform(-10, 10), () => signed(scaled(3, 1023)),
    () => near(Math.round(uniform(-1e6, 1e6)) * Math.PI / 2), () => signed(scaled(-1074, -1022)), () => pick(specials)])(),
  exp: () => pick([any, () => uniform(-750, 710), () => uniform(-20, 20), () => signed(scaled(-60, 2)),
    () => near(pick([709.782712893384, -745.1332191019411, -708.3964185322641, 0])), () => pick(specials)])(),
  log: () => pick([any, () => scaled(-1074, 1023), () => near(1), () => 1 + signed(scaled(-60, -1)),
    () => uniform(0, 1e5), () => scaled(-1074, -1023), () => pick(specials)])(),
  pow: () => pick([
    () => [any(), any()],
    () => [scaled(-30, 30), uniform(-50, 50)],
    () => [signed(scaled(-30, 30)), Math.round(uniform(-60, 60))],
    () => [near(1), signed(scaled(0, 70))],
    () => [scaled(-1074, 1023), signed(scaled(-60, 12))],
    () => [uniform(0, 2000), uniform(-3, 3)],
    () => [signed(scaled(-5, 5)), pick([0.5, -0.5, 1, -1, 2, 3, -2, 1 / 3, 1e10, -1e10, 2 ** 53, 2 ** 53 + 2, 2 ** 64])],
    () => [pick(specials), pick(specials)],
    () => [pick(specials), any()],
    () => [any(), pick(specials)],
  ])(),
  asin: () => pick([any, () => uniform(-1, 1), () => near(pick([1, -1, 0.5, -0.5, 0.975])), () => signed(scaled(-60, -1)), () => pick(specials)])(),
  atan: () => pick([any, () => uniform(-10, 10), () => signed(scaled(-60, 70)), () => near(pick([0.4375, 1.1875, 2.4375, 2 ** 66])), () => pick(specials)])(),
  pineLog: () => pick([any, () => scaled(-1074, 1023), () => near(1), () => uniform(0, 1e5), () => scaled(-1074, -1023), () => pick(specials)])(),
}
draw.cos = draw.tan = draw.sin
draw.log10 = draw.log
draw.acos = draw.asin
const names = ['sin', 'cos', 'tan', 'exp', 'log', 'log10', 'pow', 'asin', 'acos', 'atan', 'pineLog']
const call = {...libm, pineLog: numbers.pineLog}

const chunks = []
for (const name of names) {
  const n = name === 'pow' ? 2 * count : count
  const header = Buffer.alloc(4)
  header.writeUInt32LE(n)
  chunks.push(header)
  const width = name === 'pow' ? 24 : 16
  const body = Buffer.alloc(n * width)
  for (let i = 0; i < n; i++) {
    let at = i * width
    if (name === 'pow') {
      const [x, y] = draw.pow()
      body.writeBigUInt64LE(toBits(x), at); body.writeBigUInt64LE(toBits(y), at + 8); at += 16
      body.writeBigUInt64LE(toBits(call.pow(x, y)), at)
    } else {
      const x = draw[name]()
      body.writeBigUInt64LE(toBits(x), at)
      body.writeBigUInt64LE(toBits(call[name](x)), at + 8)
    }
  }
  chunks.push(body)
}
writeFileSync(out, Buffer.concat(chunks))

// Timing on the benchmark inputs of examples/bench.rs.
state = 0x0123456789abcdefn
const inputs = 4096
const benchInputs = {
  sin: () => uniform(-10, 10), exp: () => uniform(-20, 20), log: () => uniform(1, 2000),
  pow: () => [uniform(0.5, 2000), uniform(-3, 3)], asin: () => uniform(-1, 1), atan: () => uniform(-10, 10),
}
benchInputs.cos = benchInputs.tan = benchInputs.sin
benchInputs.log10 = benchInputs.pineLog = benchInputs.log
benchInputs.acos = benchInputs.asin
const timings = {}
for (const name of names) {
  const xs = Array.from({length: inputs}, benchInputs[name])
  const fn = call[name]
  let sink = 0
  const run = rounds => {
    const start = process.hrtime.bigint()
    for (let r = 0; r < rounds; r++) for (const x of xs) sink += name === 'pow' ? fn(x[0], x[1]) : fn(x)
    return Number(process.hrtime.bigint() - start) / (rounds * inputs)
  }
  run(5)
  timings[name] = Math.round(run(name === 'pineLog' ? 10 : 25))
  if (sink === 42) process.stdout.write('')
}
process.stdout.write(JSON.stringify({out, count, nsPerCall: timings}) + '\n')
