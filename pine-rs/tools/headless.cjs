// SPDX-License-Identifier: AGPL-3.0-only
//
// Runs an unchanged browser-harness script (scripts/pine-v6-probe.cjs,
// scripts/pine-v6-logs.cjs, scripts/pine-taiwan-v6-realtime.cjs, the
// scripts/pine-taiwan-*.cjs replays…) without a browser: where the script
// requires web/tests/browser/pine-test-browser.cjs it gets
// pine-rs/tools/node-engine.cjs's withPineBrowser and executeChart, which run
// the engine in a Node worker thread (or the Rust pine-host).
//
//   node pine-rs/tools/headless.cjs [--engine js|rust] [--rust-host <exe>] [--runtime <pine-runtime.js>]
//        [--transcript <dir>] [--transcript-name <name>] [--transcript-gzip] [--engine-console]
//        <script.cjs> <the script's own arguments…>
//
// e.g. node pine-rs/tools/headless.cjs scripts/pine-v6-probe.cjs web/dist/pine-preview \
//        testdata/pine-tv-taiwan-v6-math-20261203.json <scratch>/pine-v6-probe-math.json
//
// The scripts import web/src/*.ts, so Node needs --experimental-strip-types;
// without it this file starts itself again with it. Options before the
// script's name are this file's; everything after it is the script's.
'use strict'
const path = require('node:path')
const {spawnSync} = require('node:child_process')

if (!process.features.typescript) {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', ...process.execArgv, __filename, ...process.argv.slice(2)],
    {stdio: 'inherit'})
  process.exit(child.status ?? 1)
}

const argv = process.argv.slice(2)
const defaults = {}
const flags = {'--engine': 'engine', '--rust-host': 'rustHost', '--runtime': 'runtime', '--transcript': 'transcript', '--transcript-name': 'transcriptName'}
while (argv.length && argv[0].startsWith('--')) {
  const flag = argv.shift()
  if (flag === '--transcript-gzip') defaults.transcriptGzip = true
  else if (flag === '--engine-console') defaults.console = true
  else if (flags[flag] && argv.length) defaults[flags[flag]] = argv.shift()
  else { process.stderr.write(`headless.cjs：不認得的選項 ${flag}\n`); process.exit(2) }
}
const script = argv.shift()
if (!script) {
  process.stderr.write('用法：node pine-rs/tools/headless.cjs [--engine js|rust] [--rust-host <exe>] [--transcript <dir>] <script.cjs> <參數…>\n')
  process.exit(2)
}
for (const key of ['runtime', 'rustHost', 'transcript']) if (defaults[key]) defaults[key] = path.resolve(defaults[key])

require('./node-engine.cjs').installAsBrowserHarness(defaults)
const file = path.resolve(script)
process.argv = [process.argv[0], file, ...argv]
require(file)
