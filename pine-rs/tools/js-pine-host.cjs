// SPDX-License-Identifier: AGPL-3.0-only
//
// A stand-in for the Rust pine-host: the JavaScript engine behind the Rust
// host's protocol. It reads the host's messages from stdin, one JSON object
// a line, gives them to web/dist/pine-preview/pine-runtime.js in a worker
// thread, and writes each message of the engine to stdout the same way, with
// NaN, ±Infinity and -0 as {"$num":…}. Running the probes with it,
//   node pine-rs/tools/probe-headless.cjs --engine rust --rust-host pine-rs/tools/js-pine-host.cjs --out <dir>
// checks the wire format and the runner's "rust" path end to end: whatever
// differs from the committed reports is lost in JSON, not in the engine.
//
//   node pine-rs/tools/js-pine-host.cjs [<pine-runtime.js>]
'use strict'
const {createInterface} = require('node:readline')
const path = require('node:path')
const {decodeLine, encodeLine, startJsEngine, defaultPreview} = require('./node-engine.cjs')

const runtime = path.resolve(process.argv[2] ?? path.join(defaultPreview, 'pine-runtime.js'))
const write = m => process.stdout.write(encodeLine(m))
const engine = startJsEngine({runtime, console: false}, undefined, write,
  message => { write({kind: 'fatal', message}); process.exit(1) })
createInterface({input: process.stdin, crlfDelay: Infinity})
  .on('line', line => { if (line.trim()) engine.post(decodeLine(line)) })
  .on('close', () => { engine.close(); process.exit(0) })
