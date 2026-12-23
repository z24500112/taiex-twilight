// Records what the Node host and the JavaScript Pine engine say to each
// other, so the Rust engine can be given exactly the same input and its
// answer compared with the JavaScript engine's: the execute request with
// the chart's bars, every read the engine makes (other timeframes,
// calendars, libraries…) with the host's reply, and the engine's model.
//
// Load it before the host:
//   PINE_CAPTURE_DIR=<dir> node -r pine-rs/tools/capture-engine.cjs web/dist/pine-screen-host.cjs
// Each engine worker writes <dir>/engine-<pid>-<n>.ndjson, one message a
// line: {"dir":"in"|"out","m":…}. Numbers JSON cannot hold are written
// as {"$num":"NaN"|"Infinity"|"-Infinity"}.
'use strict'
const wt = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')

const dir = process.env.PINE_CAPTURE_DIR
if (!dir) throw Error('PINE_CAPTURE_DIR names the directory to write to')
fs.mkdirSync(dir, {recursive: true})

const encode = (key, value) => typeof value === 'number' && !Number.isFinite(value) ? {$num: String(value)} : value
const Base = wt.Worker
let count = 0
wt.Worker = class CapturedWorker extends Base {
  constructor(code, options) {
    super(code, options)
    const file = path.join(dir, `engine-${process.pid}-${++count}.ndjson`)
    const out = fs.createWriteStream(file)
    const write = (direction, m) => out.write(JSON.stringify({dir: direction, m}, encode) + '\n')
    const post = this.postMessage.bind(this)
    this.postMessage = (m, transfer) => { write('in', m); return post(m, transfer) }
    this.on('message', m => write('out', m))
    this.on('exit', () => out.end())
  }
}
