// SPDX-License-Identifier: AGPL-3.0-only
//
// The JavaScript the engine really runs for a script (DESIGN.md §0.3), and
// what it produced: the transpiled program, the raw context.plots, the model.
//
//   node pine-rs/tools/dump-transpiled.mjs <script.pine> [bars=12] [--runtime plain|server|<pine-runtime.js>]
//        [--no-code] [--raw] [--model] [--bars-file <bars.json>]
//
// Bars are DESIGN.md §0.3's synthetic daily bars unless --bars-file names a
// JSON array of {time, closeTime, open, high, low, close, volume}.
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {Oracle, defaultMarket, defaultRuntime} = require('./engine-oracle.cjs')
const {runtimeOption} = require('./server-runtime.cjs')

const args = process.argv.slice(2)
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
const flag = name => { const i = args.indexOf(name); return i >= 0 && !!args.splice(i, 1) }
const runtime = await runtimeOption(option('--runtime') ?? defaultRuntime)
const barsFile = option('--bars-file')
const noCode = flag('--no-code'), showRaw = flag('--raw'), showModel = flag('--model')
const [scriptPath, n = '12'] = args
if (!scriptPath) {
  process.stderr.write('usage: node pine-rs/tools/dump-transpiled.mjs <script.pine> [bars] [--raw] [--model] [--no-code]\n')
  process.exit(2)
}
const source = readFileSync(scriptPath, 'utf8')
const day = 86400000, t0 = Date.UTC(2026, 0, 5, 1)
const bars = barsFile ? JSON.parse(readFileSync(barsFile, 'utf8')) : Array.from({length: +n}, (_, i) => ({time: t0 + i * day,
  closeTime: t0 + i * day + 16200000, open: 100 + i, high: 102 + i + i % 3, low: 98 + i - i % 2, close: 98 + i + (i * 7) % 5,
  volume: 1000 + 10 * i}))
const oracle = new Oracle({engine: 'js', runtime, dump: !noCode, raw: showRaw})
const run = await oracle.run(source, bars, defaultMarket)
oracle.close()
const show = v => JSON.stringify(v, (k, x) => typeof x === 'number' && !Number.isFinite(x) ? String(x) : Object.is(x, -0) ? '-0' : x === undefined ? '<undefined>' : x)
for (const code of run.code) console.log(code)
if (run.error) console.log('ERROR ' + run.error)
if (showRaw) console.log('RAW ' + show(run.raw))
if (showModel || !showRaw) console.log('MODEL ' + show(run.model))
console.error(`(${run.ms.toFixed(1)} ms)`)
