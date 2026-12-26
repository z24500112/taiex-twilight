// SPDX-License-Identifier: AGPL-3.0-only
//
// The site's Pine engine without a browser. executeChart() here takes the
// same arguments and resolves to the same result as executeChart() of
// web/tests/browser/pine-test-browser.cjs, but runs the engine in a Node
// worker thread (as the server's web/src/pine-screen-host.ts does) instead
// of a Web Worker in a sandboxed iframe of headless Chromium. The host side
// (answering the engine's reads from feeds, calendars, libraries, events;
// collecting the model) is the browser harness's, line for line.
//
// Two engines can sit behind it:
//   engine 'js'   web/dist/pine-preview/pine-runtime.js (or another runtime
//                 file) in a worker_threads Worker, messages by structured
//                 clone, exactly what the browser's worker receives;
//   engine 'rust' a child process (pine-rs pine-host) speaking the same
//                 messages as one JSON object per line on stdin/stdout, with
//                 NaN, ±Infinity and -0 written as {"$num":"NaN"|...|"-0"}.
// Either can record its whole conversation (prepare, execute, every read
// and its reply, logs, model, done…) as ndjson in capture-engine.cjs's
// format, {"dir":"in"|"out","m":…} a line ("in" = host to engine), so the
// Rust engine can later be fed exactly the same input.
//
// Use it in place of the browser harness:
//   const {withPineEngine, executeChart} = require('pine-rs/tools/node-engine.cjs')
//   await withPineEngine('web/dist/pine-preview', async (page, hash) => {
//     const run = await executeChart(page, source, bars, market, ...)
//   }, {engine: 'js', transcript: '<dir>'})
// or run an unchanged harness script with pine-rs/tools/headless.cjs, which
// puts this module where the script requires pine-test-browser.cjs.
'use strict'
const assert = require('node:assert/strict')
const {Worker} = require('node:worker_threads')
const {spawn} = require('node:child_process')
const {createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync} = require('node:fs')
const {createHash} = require('node:crypto')
const {createInterface} = require('node:readline')
const {createGzip} = require('node:zlib')
const Module = require('node:module')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const browserHarness = path.join(root, 'web', 'tests', 'browser', 'pine-test-browser.cjs')
const defaultPreview = path.join(root, 'web', 'dist', 'pine-preview')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// ---------------------------------------------------------------------------
// The wire format of the Rust host and of transcripts: JSON, one message a
// line. JSON has no NaN, Infinity or negative zero; they travel as
// {"$num":"NaN"|"Infinity"|"-Infinity"|"-0"} (capture-engine.cjs writes the
// first three the same way and -0 as 0). An undefined field is left out; an
// undefined array element, which JSON would turn into null, is
// {"$undef":true}: the engine reads events with args [kind, ticker, field,
// undefined], and the host matches the period with ===.
const marker = (value, key) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 1 && Object.hasOwn(value, key)
function toWire(key, value) {
  if (value === undefined) return Array.isArray(this) ? {$undef: true} : value
  return typeof value !== 'number' || (Number.isFinite(value) && !Object.is(value, -0)) ? value
    : {$num: Object.is(value, -0) ? '-0' : String(value)}
}
function fromWire(key, value) {
  if (marker(value, '$num') && typeof value.$num === 'string') return Number(value.$num)
  // A reviver returning undefined would leave a hole; the array puts it back.
  if (Array.isArray(value)) for (let i = 0; i < value.length; i++) if (marker(value[i], '$undef') && value[i].$undef === true) value[i] = undefined
  return value
}
const encodeLine = message => JSON.stringify(message, toWire) + '\n'
const decodeLine = line => JSON.parse(line, fromWire)

// One transcript file per engine: <dir>/<name>-<n>.ndjson(.gz).
let transcripts = 0
function openTranscript(dir, name, gzip) {
  if (!dir) return undefined
  mkdirSync(dir, {recursive: true})
  const file = path.join(path.resolve(dir), `${name ?? 'engine-' + process.pid}-${String(++transcripts).padStart(3, '0')}.ndjson${gzip ? '.gz' : ''}`)
  const sink = createWriteStream(file)
  const out = gzip ? createGzip() : sink
  if (gzip) out.pipe(sink)
  const closed = new Promise(resolve => sink.on('close', resolve))
  return {file, write: (dir, m) => out.write(JSON.stringify({dir, m}, toWire) + '\n'), end: () => { out.end(); return closed }}
}

/** Reads a transcript back: [{dir, m}, …]. */
async function readTranscript(file) {
  const input = file.endsWith('.gz') ? createReadStream(file).pipe(require('node:zlib').createGunzip()) : createReadStream(file)
  const entries = []
  for await (const line of createInterface({input, crlfDelay: Infinity})) if (line.trim()) entries.push(decodeLine(line))
  return entries
}

// ---------------------------------------------------------------------------
// The JavaScript engine in a worker thread. The prelude gives the bundle the
// global scope of a browser worker: self, postMessage, onmessage and
// addEventListener('message') (the replay clock listens with it). The
// sandbox's Content-Security-Policy (connect-src 'none') stops every network
// request, so fetch fails here too, and a browser worker only logs an
// unhandled rejection, where a Node worker would stop. The worker gets an
// empty environment: the bundle reads process.env only for PineTS switches
// that a browser never has.
const workerPrelude = `const {parentPort}=require('node:worker_threads');global.self=global;
{const listeners=[];
self.addEventListener=(type,listener)=>{if(type==='message'&&!listeners.includes(listener))listeners.push(listener)};
self.removeEventListener=(type,listener)=>{const i=listeners.indexOf(listener);if(type==='message'&&i>=0)listeners.splice(i,1)};
self.postMessage=m=>parentPort.postMessage(m);
parentPort.on('message',data=>{const event={data};for(const listener of [...listeners])listener.call(self,event);self.onmessage?.(event)});}
globalThis.fetch=()=>Promise.reject(new TypeError('Failed to fetch'));
delete globalThis.WebSocket;delete globalThis.EventSource;
process.on('unhandledRejection',()=>{});
`
const runtimes = new Map()
function workerSource(runtimePath) {
  if (!runtimes.has(runtimePath)) runtimes.set(runtimePath, readFileSync(runtimePath, 'utf8'))
  return runtimes.get(runtimePath)
}

function startJsEngine(settings, prelude, deliver, fail) {
  const worker = new Worker(workerPrelude + (prelude ?? '') + workerSource(settings.runtime),
    {eval: true, stdout: true, stderr: true, env: {}})
  let closed = false
  // The browser shows the worker's console in DevTools only.
  for (const stream of [worker.stdout, worker.stderr]) {
    if (settings.console) stream.on('data', chunk => process.stderr.write(chunk))
    else stream.resume()
  }
  worker.on('message', m => { if (!closed) deliver(m) })
  worker.on('error', error => { if (!closed) fail(error?.message || '無法啟動 Pine 引擎') })
  worker.on('exit', code => { if (!closed) fail('Pine 引擎意外結束（代碼 ' + code + '）') })
  return {
    post: m => { if (!closed) worker.postMessage(m) },
    close: () => { closed = true; void worker.terminate() },
  }
}

// The Rust engine as a child process: each message one JSON line.
function requireRustHost(exe) {
  if (!exe) throw Error('engine "rust" 需要 rustHost（pine-host 執行檔路徑），或設定 PINE_RUST_HOST')
  if (!existsSync(exe)) throw Error(`找不到 Rust pine-host 執行檔：${exe}（請先在 pine-rs 執行 cargo build --release -p pine-host）`)
  return exe
}

// A host written in JavaScript (js-pine-host.cjs, the protocol's stand-in)
// runs on this Node.
/** The longest line of the Rust host's output read (below V8's string limit). */
const MAX_LINE = 400 * 1024 * 1024
const LINE_TOO_LONG = 'Rust pine-host 輸出的一行超過 Node 能處理的長度'

// The same engine as a module for the browser (pine-wasm, a .wasm file): it runs in
// this very thread, and a read has to be answered within its delivery (`post` of
// the `data` message), as engine-oracle.cjs does.
const modules = new Map()
function startWasmEngine(file, args, deliver, fail) {
  const {PineEngine} = require('../pine-wasm/engine.mjs')
  if (!modules.has(file)) modules.set(file, new WebAssembly.Module(readFileSync(file)))
  const flags = {rawPlots: '--raw-plots', timing: '--timing', trace: '--trace', strategy: '--strategy', keepCalls: '--keep-calls', prefetch: '--prefetch'}
  for (const a of args) if (!Object.values(flags).includes(a)) throw Error(`pine-wasm 沒有選項 ${a}`)
  let closed = false, answer
  const engine = new PineEngine(modules.get(file), {
    ...Object.fromEntries(Object.entries(flags).map(([name, a]) => [name, args.includes(a)])),
    send: text => { if (!closed) deliver(decodeLine(text)) },
    read: text => {
      answer = undefined
      deliver(decodeLine(text))
      if (answer === undefined) throw Error('pine-wasm 的讀取沒有當場得到回答')
      return answer
    },
  })
  return {
    engine,
    post: m => {
      if (closed) return
      if (m.kind === 'data') { answer = encodeLine(m); return }
      try { engine.message(encodeLine(m)) } catch (error) { if (!closed) fail(error.message) }
    },
    close: () => { closed = true },
  }
}

function startRustEngine(settings, prelude, deliver, fail) {
  const exe = requireRustHost(settings.rustHost)
  if (/\.wasm$/i.test(exe)) return startWasmEngine(exe, settings.rustArgs ?? [], deliver, fail)
  if (prelude) throw Error('Rust pine-host 尚不支援重播時鐘（replayStartAt）')
  const [command, args] = /\.[cm]?js$/i.test(exe) ? [process.execPath, [exe, ...settings.rustArgs ?? []]] : [exe, settings.rustArgs ?? []]
  const child = spawn(command, args, {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true})
  let closed = false
  child.on('error', error => { if (!closed) fail(`無法啟動 Rust pine-host（${exe}）：${error.message}`) })
  // "close" comes after the last line of its output was read.
  child.on('close', (code, signal) => { if (!closed) fail(`Rust pine-host 意外結束（代碼 ${code ?? signal}），尚未完成這次執行`) })
  child.stdin.on('error', () => {}) // a host that exited early; "close" reports it
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  // Lines split by hand: a line longer than a JavaScript string can be
  // (a script printing a string that doubles every bar, with --raw-plots and
  // --trace) ends the engine with `LINE_TOO_LONG` instead of crashing Node.
  let parts = [], length = 0, dropped = false
  const onLine = line => {
    if (closed || !line.trim()) return
    let m
    try { m = decodeLine(line) }
    catch { return fail('Rust pine-host 輸出的不是一行 JSON：' + line.slice(0, 200)) }
    deliver(m)
  }
  child.stdout.on('data', chunk => {
    let from = 0
    for (;;) {
      const nl = chunk.indexOf(10, from)
      const end = nl < 0 ? chunk.length : nl
      if (!dropped) {
        length += end - from
        if (length > MAX_LINE) {
          dropped = true
          parts = []
          if (!closed) { fail(LINE_TOO_LONG); child.kill() }
        } else parts.push(chunk.subarray(from, end))
      }
      if (nl < 0) break
      if (!dropped) onLine(Buffer.concat(parts).toString('utf8').replace(/\r$/, ''))
      parts = []; length = 0; dropped = false
      from = nl + 1
    }
  })
  return {
    post: m => { if (!closed && child.stdin.writable) child.stdin.write(encodeLine(m)) },
    close: () => {
      closed = true
      child.stdin.end()
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill() }, 2000).unref()
    },
  }
}

const backends = {js: startJsEngine, rust: startRustEngine}

// ---------------------------------------------------------------------------
// Engine settings: explicit options first, then the page's, then the
// environment (PINE_ENGINE, PINE_RUST_HOST, PINE_RUNTIME, PINE_TRANSCRIPT_DIR,
// PINE_TRANSCRIPT_NAME, PINE_TRANSCRIPT_GZIP=1, PINE_ENGINE_CONSOLE=1).
function engineSettings(options = {}, base = {}, dist) {
  const env = process.env
  const pick = (key, envKey) => options[key] ?? base[key] ?? (envKey && env[envKey] !== '' ? env[envKey] : undefined)
  const engine = pick('engine', 'PINE_ENGINE') ?? 'js'
  assert.ok(backends[engine], `未知的 engine：${engine}（只有 js 或 rust）`)
  const runtime = path.resolve(pick('runtime', 'PINE_RUNTIME') ?? path.join(dist ?? base.dist ?? defaultPreview, 'pine-runtime.js'))
  return {engine, runtime, rustHost: pick('rustHost', 'PINE_RUST_HOST'), rustArgs: pick('rustArgs'),
    transcript: pick('transcript', 'PINE_TRANSCRIPT_DIR'), transcriptName: pick('transcriptName', 'PINE_TRANSCRIPT_NAME'),
    transcriptGzip: !!(pick('transcriptGzip') ?? env.PINE_TRANSCRIPT_GZIP === '1'),
    console: !!(pick('console') ?? env.PINE_ENGINE_CONSOLE === '1')}
}

/**
 * withPineBrowser(dist, run) without a browser: calls run(page, hash) with a
 * page for executeChart(). hash is the sha256 of the runtime file (engine
 * 'js') or of the pine-host executable (engine 'rust'). page.exposeFunction
 * keeps the browser harness's hostData hook (readPineSiteData) working.
 */
async function withPineEngine(dist, run, options = {}) {
  const settings = engineSettings(options, {}, dist)
  const hash = settings.engine === 'rust' ? sha256(readFileSync(requireRustHost(settings.rustHost))) : sha256(readFileSync(settings.runtime))
  const functions = {}
  const page = {headless: true, dist, ...settings, functions,
    exposeFunction: async (name, fn) => { functions[name] = fn }}
  await run(page, hash)
}

// The browser harness's replay clock, as it puts it before the worker.
// Kept identical: web/tests/browser/pine-test-browser.cjs, replayClock.
const replayClock = `{
  let observedAt;
  addEventListener('message', ({data}) => {
    if (Number.isSafeInteger(data.replayAt)) observedAt = data.replayAt;
  });
  const NativeDate = Date;
  self.Date = new Proxy(NativeDate, {
    construct(target, args, receiver) {
      return Reflect.construct(target, args.length || observedAt === undefined ? args : [observedAt], receiver);
    },
    apply(target, receiver, args) {
      return observedAt === undefined ? Reflect.apply(target, receiver, args) : new NativeDate(observedAt).toString();
    },
    get(target, key, receiver) {
      return key === 'now' ? () => observedAt ?? NativeDate.now() : Reflect.get(target, key, receiver);
    },
  });
}\n`

/**
 * executeChart() of web/tests/browser/pine-test-browser.cjs: same arguments,
 * same result ({prepared, rendered, warnings, status, message?, plots?,
 * drawings?, tables?, colors?, levels?, logs?, …}). The last argument also
 * takes engine ('js'|'rust'), rustHost, rustArgs, runtime, transcript (a
 * directory), transcriptName and transcriptGzip, over the page's settings.
 * The body below follows the browser harness's page function line for line;
 * only the transport differs.
 */
function executeChart(page, source, bars, market, trades = false, plotTitles = [], feeds = [], events = [], mode = 'static', props = {}, updates = [],
  {drawings: captureDrawings = false, polylines: capturePolylines = false, tables: captureTables = false, series: captureSeries = false, rendering: captureRendering = false, colors: captureColors = false, inputs: captureInputs = false, reads: captureReads = false,
    seriesTitles: captureSeriesTitles = false, plotStyles = false, priceLevels = false, frames: captureFrames = false, drawingFrames: captureDrawingFrames = false, logs: captureLogs = false, fullDiagnostic = false,
    queuedUpdates = false, replayStartAt, requestLimit, libraries = [], calendars = {}, initialInputs, inputUpdates = [], hostData = false, plotRange, alerts: captureAlerts = false, timeout: timeoutMs = 30_000,
    engine, rustHost, rustArgs, runtime, transcript, transcriptName, transcriptGzip} = {}) {
  assert.ok(!inputUpdates.length || mode === 'static' && !trades, 'Input updates require a static indicator replay')
  if (replayStartAt !== undefined) {
    assert.ok(!queuedUpdates && Number.isSafeInteger(replayStartAt) && updates.every(update=>Number.isSafeInteger(update.replayAt)),
      'Clocked replays need a delivery time on each sequential frame')
  }
  const clockPrelude=replayStartAt===undefined?undefined:replayClock
  const settings = engineSettings(Object.fromEntries(Object.entries({engine, rustHost, rustArgs, runtime, transcript, transcriptName, transcriptGzip})
    .filter(([, value]) => value !== undefined)), page ?? {})
  // page.evaluate() hands the page a copy; the queues below are consumed.
  updates = [...updates]; inputUpdates = [...inputUpdates]
  const window = {readPineSiteData: page?.functions?.readPineSiteData}
  return new Promise((resolve, reject) => {
    let prepared = false, rendered = false, warnings = 0, missing = false, settled = false, alertsDrained = false
    const plots = {}
    const reads = [], frames = [], drawingFrames = [], logs = [], logFrames = [], inputFrames = [], alerts = []
    const captureInputFrames = inputUpdates.length > 0
    let model, firstLog = 0, firstRead = 0
    const expectedLiveModels=updates.length+1
    let liveModels=0
    let drawings, polylines, tables, series, seriesTitles, rendering, colors, inputs, styles, levels
    const record = openTranscript(settings.transcript, settings.transcriptName, settings.transcriptGzip)
    let engineChannel
    const send = msg => { if (settled) return; record?.write('in', msg); engineChannel.post(msg) }
    // The site's delayed TWSE ticker serves the same stored company and
    // candles. Prefer an exact fixture if both ticker IDs were captured.
    const storedTicker = ticker => typeof ticker==='string' && /^TWSE_DLY:(?:[0-9]{4}|00[0-9]{2,4}[A-Z]?)$/.test(ticker)
      ? ticker.replace(/^TWSE_DLY:/,'TWSE:') : undefined
    const finish = (status, message='', fills) => {
      if (settled) return
      settled = true; clearTimeout(timeout)
      // {kind:'dispose'}: the sandbox terminates the worker.
      engineChannel?.close()
      const result = {prepared, rendered, warnings, status, ...(message && {message:fullDiagnostic?message:message.slice(0,240)}),
        ...(fills && {fills}), ...(plotTitles.length && {plots}), ...(drawings && {drawings}), ...(capturePolylines && {polylines}),
        ...(tables && {tables}), ...(series && {series}), ...(seriesTitles && {seriesTitles}), ...(rendering && {rendering}), ...(colors && {colors}), ...(inputs && {inputs}), ...(captureReads && {reads}), ...(captureFrames && {frames}),
        ...(captureDrawingFrames && {drawingFrames}), ...(plotStyles && {styles}), ...(priceLevels && {levels}),
        ...(captureLogs && {logs,logFrames}), ...(captureInputFrames && {inputFrames}), ...(captureAlerts && {alerts})}
      if (record) record.end().then(() => resolve(result), reject)
      else resolve(result)
    }
    const finishModel = () => {
      // The worker posts a bar's alerts after the model of its execution.
      if (captureAlerts && !settled && !alertsDrained) { alertsDrained = true; setTimeout(finishModel, 1000); return }
      if (missing || !trades) finish(missing?'fixture-data':'model')
      else send({kind:'context',id:2,select:['strategy','trades']})
    }
    const timeout = setTimeout(() => finish('timeout'), timeoutMs)
    const onmessage = (m) => {
      if (m.kind === 'connected') send({kind:'prepare',source,id:1,instanceId:'corpus'})
      else if (m.kind === 'reply' && m.id === 1) {
        if (m.error) return finish(missing?'fixture-data':'diagnostic',m.error)
        prepared = true
        if (captureInputs) inputs = m.value.inputs
        send({kind:'execute',source,instanceId:'corpus',replayAt:replayStartAt,request:{mode,bars,market,props,requestLimit,inputs:initialInputs}})
      } else if (m.kind === 'read') {
        if(captureReads)reads.push([m.resource,...m.args.slice(0,m.resource==='library'?3:2)])
        if(hostData && (m.resource==='bars'||m.resource==='symbol')) {
          Promise.resolve().then(()=>window.readPineSiteData(m.resource,m.args)).then(value=>send({kind:'data',id:m.id,...value}),error=>{
            missing=true
            send({kind:'data',id:m.id,error:error.message})
          })
          return
        }
        if(m.resource==='calendar' && calendars[m.args[0]]){
          send({kind:'data',id:m.id,value:calendars[m.args[0]]});return
        }
        if(m.resource==='library'){
          const [author,name,version]=m.args
          const library=libraries.find(item=>item.author===author&&item.name===name&&item.version===version)
          if(library){send({kind:'data',id:m.id,value:library.source});return}
        }
        if(m.resource==='footprints'){
          const [symbol,tf,range]=m.args
          const feed=feeds.find(f=>f.symbol===symbol && f.timeframe===tf && (f.footprintsByTicks||Array.isArray(f.footprints)))
          if(feed?.footprintsByTicks){
            const rows=feed.footprintsByTicks[range?.ticksPerRow]
            if(!Array.isArray(rows))throw Error('Unexpected footprint row width: '+range?.ticksPerRow)
            send({kind:'data',id:m.id,value:rows});return
          }
          if(feed){send({kind:'data',id:m.id,value:feed.footprints});return}
        }
        // Pine Seeds come from their own resource, answered like events.
        if (m.resource === 'seed') {
          const [from,symbol] = m.args
          const found = events.find(e=>e.kind==='seed' && e.ticker===from && e.field===symbol)
          if (found) {
            if(found.error)send({kind:'data',id:m.id,error:found.error.message,status:found.error.status})
            else send({kind:'data',id:m.id,value:found.dataset})
            return
          }
        }
        if (m.resource === 'events') {
          const [kind,ticker,field,period] = m.args
          const matches = (e,symbol) => e.kind===kind && e.ticker===symbol && e.field===field && e.period===period
          const alias=storedTicker(ticker)
          const found = events.find(e=>matches(e,ticker)) ?? (alias && events.find(e=>matches(e,alias)))
          if (found) {
            if(found.error)send({kind:'data',id:m.id,error:found.error.message,status:found.error.status})
            else send({kind:'data',id:m.id,value:found.dataset})
            return
          }
        }
        if (m.resource === 'symbol' && m.args[0] === market.symbol && feeds.length) {
          send({kind:'data',id:m.id,value:market.symbolInfo})
          return
        }
        if(m.resource==='symbol'){
          const info=feeds.find(feed=>feed.symbol===m.args[0]&&feed.symbolInfo)?.symbolInfo
          if(info){send({kind:'data',id:m.id,value:info});return}
          const alias=storedTicker(m.args[0])
          const stored=alias && feeds.find(feed=>feed.symbol===alias&&feed.symbolInfo)?.symbolInfo
          if(stored){send({kind:'data',id:m.id,value:{...stored,tickerid:m.args[0],prefix:'TWSE_DLY'}});return}
        }
        if(m.resource==='symbol' && m.args[0].split(';')[0]===market.symbol && feeds.some(feed=>feed.symbol===m.args[0])){
          send({kind:'data',id:m.id,value:{...market.symbolInfo,tickerid:m.args[0]}})
          return
        }
        if (m.resource === 'bars') {
          const [ticker,tf,range] = m.args
          const alias=storedTicker(ticker)
          const feed = feeds.find(f => f.symbol===ticker && f.timeframe===tf) ??
            (alias && feeds.find(f=>f.symbol===alias && f.timeframe===tf))
          if (feed) {
            if (feed.error) {
              send({kind:'data',id:m.id,error:feed.error.message,status:feed.error.status})
              return
            }
            const values = feed.bars.filter(b => (range?.from==null || b.time>=range.from) && (range?.to==null || b.time<=range.to))
            send({kind:'data',id:m.id,value:range?.limit==null?values:values.slice(-range.limit)})
            return
          }
        }
        missing = true
        send({kind:'data',id:m.id,error:'測試行情未提供此外部資源 ('+[m.resource,...(m.args??[]).slice(0,2).map(String)].join(' ')+')'})
      } else if (m.kind === 'logs') {
        if(captureLogs)for(const entry of m.value)logs.push(entry)
      } else if (m.kind === 'model') {
        rendered = true
        if (captureInputs && m.value.inputs.some(i=>i.pineActiveId !== undefined)) inputs = m.value.inputs
        if(captureInputFrames)model=m.value
        if(captureLogs)logFrames.push(logs.length)
        if (captureDrawings) drawings = {lines:m.value.lines,boxes:m.value.boxes,linefills:m.value.linefills??[]}
        if (capturePolylines) polylines = m.value.polylines ?? []
        if (captureTables) tables = m.value.tables??[]
        // The colors the chart paints: each plot's default color, plotcandle and
        // plotbar colors by bar, bgcolor ranges and barcolor bars.
        if (captureColors) colors = {styles:Object.fromEntries(m.value.series.map(s=>[s.title,s.style?.color??null])),
          candles:Object.fromEntries(m.value.series.filter(s=>Array.isArray(s.bars)).map(s=>[s.title,
            s.bars.flatMap((b,i)=>b?[{time:b.time,color:s.barColors?.[i]?.color??null}]:[])])),
          backgrounds:(m.value.backgrounds??[]).map(({from,to,color})=>({from,to,color})), barColors:m.value.barColors??[]}
        if (captureRendering) rendering = {labels:m.value.labels??[], fills:m.value.fills, anchorTime:m.value.anchorTime,
          ids:Object.fromEntries(m.value.series.map(s=>[s.title,s.id])),
          styles:Object.fromEntries(m.value.series.map(s=>[s.title,{color:s.style?.color,display:s.display}]))}
        if (captureSeries) series = m.value.series.map(s=>s.points)
        if (captureSeriesTitles) seriesTitles = m.value.series.map(s=>s.title)
        if (plotStyles) styles=m.value.series.map(s=>({title:s.title,kind:s.kind,style:s.style}))
        if (priceLevels) levels=(m.value.priceLines??[]).map(({title,price,color,width,lineStyle})=>({title,price,color,width,lineStyle}))
        if (captureFrames) frames.push(m.value.series.map(s=>s.points))
        if (captureDrawingFrames) drawingFrames.push({drawings:{lines:m.value.lines},rendering:{labels:m.value.labels}})
        // Export only the observed time range to the test process. The worker
        // and its model still receive and calculate the complete input history.
        for (const s of m.value.series) if (plotTitles.includes(s.title)) plots[s.title] = plotRange
          ? s.points.filter(p=>p.time>=plotRange[0]&&p.time<=plotRange[1]) : s.points
        // plotcandle and plotbar: "<title>.open" and so on read that price of each bar.
        for (const title of plotTitles) {
          const field=/^(.*)\.(open|high|low|close)$/.exec(title)
          const candles=field&&m.value.series.find(s=>s.title===field[1]&&Array.isArray(s.bars))
          if(!candles)continue
          const points=candles.bars.flatMap(b=>b?[{time:b.time,value:Number.isFinite(b[field[2]])?b[field[2]]:null}]:[])
          plots[title]=plotRange?points.filter(p=>p.time>=plotRange[0]&&p.time<=plotRange[1]):points
        }
        if(mode==='live') {
          if(queuedUpdates){
            liveModels++
            if(liveModels===1)for(const update of updates)send({kind:'bars',bars:update.bars,reason:update.reason??'update'})
            if(liveModels===expectedLiveModels)finishModel()
            return
          }
          const update=updates.shift()
          if(update){
            feeds=update.feeds??feeds
            send({kind:'bars',bars:update.bars,reason:update.reason??'update',replayAt:update.replayAt})
          }else finishModel()
        }
      }
      else if (m.kind === 'warning') warnings++
      // What the chart's alerts log lists: alert() and alertcondition() on live bars.
      else if (m.kind === 'alert') { if (captureAlerts) alerts.push(m.value) }
      else if (m.kind === 'done') {
        // The legacy worker acknowledges each delivered snapshot with "done".
        // For a live replay the final model, after all updates, owns completion.
        if(mode==='live' && rendered)return
        if(captureInputFrames && model){
          inputFrames.push({values:model.inputValues,
            ...(captureInputs && {enabled:model.inputs.map(input=>input.pineActive !== false)}),
            plots:Object.fromEntries(model.series.filter(s=>plotTitles.includes(s.title)).map(s=>[s.title,s.points])),
            logs:logs.slice(firstLog), reads:reads.slice(firstRead)})
          model=undefined
          firstLog=logs.length; firstRead=reads.length
          const next=inputUpdates.shift()
          if(next){send({kind:'update',inputs:next});return}
        }
        if (rendered) finishModel()
        else finish(missing?'fixture-data':'no-model')
      } else if (m.kind === 'reply' && m.id === 2) {
        if (!Array.isArray(m.value?.trades) && !(m.value?.strategy && m.value.trades==null))
          finish('diagnostic',m.error || 'Missing trade ledger')
        else finish('model','',m.value.trades??[])
      } else if (m.kind === 'fatal' || m.kind === 'error') finish(missing?'fixture-data':'diagnostic',m.message)
    }
    // A throw in the page's handler is an uncaught page error: the run then
    // ends by its timeout, as in the browser.
    const deliver = m => {
      if (settled) return
      record?.write('out', m)
      try { onmessage(m) }
      catch (error) { process.stderr.write('executeChart: ' + (error?.stack ?? error) + '\n') }
    }
    // The sandbox reports a worker that fails to start or throws as fatal
    // (its own message, not the engine's: not in the transcript).
    const fail = message => {
      if (settled) return
      try { onmessage({kind:'fatal', message}) }
      catch (error) { process.stderr.write('executeChart: ' + (error?.stack ?? error) + '\n') }
    }
    try {
      engineChannel = backends[settings.engine](settings, clockPrelude, deliver, fail)
    } catch (error) {
      clearTimeout(timeout); settled = true
      record?.end()
      return reject(error)
    }
    // The sandbox says "connected" once its worker exists.
    onmessage({kind:'connected'})
  })
}

// ---------------------------------------------------------------------------
// In place of the browser harness. The harness's other exports
// (parseChartExport, compareChartSeries, replayInputs) are its own, loaded
// without Playwright; withPineBrowser and executeChart are this module's.
function browserHarnessExports() {
  const load = Module._load
  Module._load = function (request, parent, ...rest) {
    if (request === 'playwright' && parent?.filename === browserHarness)
      return {chromium: {executablePath: () => '', launch: () => { throw Error('無瀏覽器模式不啟動瀏覽器') }}}
    return load.call(this, request, parent, ...rest)
  }
  try { return require(browserHarness) }
  finally { Module._load = load }
}

/** Makes require('…/web/tests/browser/pine-test-browser.cjs') return this
 *  module's executeChart and withPineBrowser, with these default settings
 *  ({engine, rustHost, runtime, transcript, …}). */
function installAsBrowserHarness(defaults = {}) {
  const original = browserHarnessExports()
  const exports = {...original,
    withPineBrowser: (dist, run) => withPineEngine(dist, run, defaults),
    executeChart, headless: true}
  require.cache[browserHarness].exports = exports
  return exports
}

module.exports = {withPineEngine, withPineBrowser: withPineEngine, executeChart, installAsBrowserHarness, engineSettings,
  startJsEngine, startRustEngine, readTranscript, encodeLine, decodeLine, toWire, fromWire, browserHarness, defaultPreview}
