// The Rust Pine engine of a build against its JavaScript one, in Chrome and
// through the stock page's whole shell (src/pine-engine.ts, the sandboxed frame,
// the worker, the module): the version 6 scripts of testdata and the templates,
// on daily bars, with the last bar still forming, on hours, and with the inputs
// changed and changed back; and on a chart that goes on, where the Rust engine
// shows the history and the other one takes over with the first bar that changes.
// The models, logs, warnings, alerts and contexts have to be the same.
//
//   node tests/browser/pine-browser-engine.cjs DIST REPORT [--pages <n>] [--only <regex>]
//
// Exit code 1 where a script differs in a way that is not known. The market is
// made up (pine-rs/tools/market.cjs); PINE_BROWSER_PATH as in
// pine-test-browser.cjs.
'use strict'
const {createHash} = require('node:crypto')
const {createServer} = require('node:http')
const {existsSync, readFileSync, readdirSync, writeFileSync} = require('node:fs')
const {availableParallelism} = require('node:os')
const path = require('node:path')
const {chromium} = require('playwright')
const {build} = require('esbuild')

const root = path.resolve(__dirname, '../../..'), web = path.join(root, 'web'), tools = path.join(root, 'pine-rs/tools')
const {market, answers} = require(path.join(tools, 'market.cjs'))
const {events} = require(path.join(tools, 'events.cjs'))
const {splitLibraries, answerLibrary} = require(path.join(tools, 'libraries.cjs'))
const {encodeLine, decodeLine} = require(path.join(tools, 'node-engine.cjs'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const argv = process.argv.slice(2)
const option = (name, fallback) => { const i = argv.indexOf(name); return i < 0 ? fallback : argv.splice(i, 2)[1] }
const pages = Number(option('--pages', Math.max(4, Math.min(16, availableParallelism()-4)))), only = new RegExp(option('--only', ''))
const [dist, report] = argv
if (!dist || !report) { console.error('node tests/browser/pine-browser-engine.cjs DIST REPORT'); process.exit(2) }

/** Files of a folder that are scripts of version 6; members' own are none of them. */
function scripts(folder, every) {
  return readdirSync(folder).filter(name => name.endsWith('.pine') && !/mupan/i.test(name)).sort()
    .map(name => ({name, text: readFileSync(path.join(folder, name), 'utf8')}))
    .filter(({text}) => every || /^\s*\/\/\s*@version\s*=\s*6\s*$/m.test(text))
}
const corpus = [...scripts(path.join(root, 'testdata')), ...scripts(path.join(web, 'src/pine-templates'), true).map(s => ({...s, name: 'pine-templates/' + s.name}))]
const corpusHash = sha256(corpus.map(({name, text}) => name + ' ' + sha256(text)).sort().join('\n'))
const chosen = corpus.filter(({name}) => only.test(name)).map(script => ({...script, ...splitLibraries(script.text)}))

const span = {from: '2025-10-01', to: '2026-02-11', since: '2025-01-01', future: 400}, own = market({...span, noise: 5}), other = market({...span, noise: 7})
// Any code is a stock but those the scripts take for one there is not.
const stocks = new Proxy({}, {get: (_, ticker) => /^(?:TWSE|TWSE_DLY|TPEX|TPEX_DLY):(?!9999|0000)\d{4,6}[A-Z]?$/.test(ticker) ? other : undefined})
const answer = answers(own, stocks, events())
const now = Date.parse('2026-02-11T18:00:00+08:00')
const forming = bars => bars.map((bar, i) => i === bars.length - 1 ? {...bar, forming: true} : bar)
const setting = (name, frame, bars, change = false) => ({name, bars, market: {...own.at(frame), chartStyle: 'candles'}, change})
/** The last bar with another close, and then the one behind it. */
const goingOn = (name, frame, count) => {
  const all = own.chart(frame, count), bars = forming(all.slice(0, -1)), last = bars.at(-1)
  const close = last.open, moved = {...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close)}
  return {...setting(name, frame, bars), updates: [[...bars.slice(0, -1), moved], forming(all)]}
}
const settings = [setting('1D, inputs changed and changed back', '1D', own.chart('1D', 40), true),
  setting('1D, last bar forming', '1D', forming(own.chart('1D', 40))), setting('60, last bar forming', '60', forming(own.chart('60', 40))),
  goingOn('1D, going on', '1D', 40)]

async function main() {
  const file = name => readFileSync(path.join(dist, name))
  // Both workers read one clock (`timenow`), that of the evening of the last bar.
  const clock = Buffer.from(`{const Real = Date; globalThis.Date = class Date extends Real {
  constructor(...given) { if (given.length) super(...given); else super(${now}) }
  static now() { return ${now} }
}}\n`)
  const worker = name => ['application/javascript', Buffer.concat([clock, file(name)])]
  const page = await build({entryPoints: [path.join(__dirname, 'pine-browser-engine-page.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, logLevel: 'error'})
  const served = {'/': ['text/html', '<!doctype html><meta charset="utf-8"><title>Pine engines</title><body><script src="/page.js"></script>'],
    '/page.js': ['application/javascript', page.outputFiles[0].contents], '/pine-sandbox.html': ['text/html', file('pine-sandbox.html')],
    '/pine-runtime.js': worker('pine-runtime.js'), '/pine-rust-worker.js': worker('pine-rust-worker.js'),
    '/pine-engine.wasm': ['application/wasm', file('pine-engine.wasm')]}
  const asked = {'/answer': text => { const [resource, args] = decodeLine(text); return encodeLine(answer(resource, args)) },
    '/library': text => { const [script, args] = JSON.parse(text); return JSON.stringify(answerLibrary(chosen[script].libraries, args)?.value ?? null) }}
  const server = createServer((request, response) => {
    const reply = asked[request.url], found = served[request.url]
    if (reply) {
      const parts = []
      request.on('data', part => parts.push(part)).on('end', () => {
        try { response.end(reply(Buffer.concat(parts).toString('utf8'))) } catch (error) { response.writeHead(500); response.end(String(error)) }
      })
    } else if (found) {
      response.setHeader('Content-Type', found[0])
      if (request.url !== '/pine-sandbox.html') response.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'")
      response.end(found[1])
    } else { response.writeHead(404); response.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = 'http://127.0.0.1:' + server.address().port + '/'
  const executablePath = [process.env.PINE_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(p => p && existsSync(p))
  const browser = await chromium.launch({headless: true, ...(executablePath && {executablePath})})
  const runs = settings.map(({name}) => ({name, scripts: chosen.length, corpus_sha256: corpusHash, same: 0, both_failed: 0, fell_back: [], clock: [], once: [], different: []}))
  const started = Date.now()
  let next = 0
  try {
    await Promise.all(Array.from({length: Math.min(pages, chosen.length)}, async () => {
      let context, view
      const open = async () => {
        await context?.close()
        context = await browser.newContext(); view = await context.newPage()
        await view.goto(address)
        await view.waitForFunction(() => window.comparePineEngines)
      }
      await open()
      for (let count = 1; next < chosen.length; count++) {
        const index = next++, {name, source} = chosen[index]
        // The answers and the workers of many scripts add up.
        if (count % 150 === 0) await open()
        const compare = async () => {
          try { return await view.evaluate(text => window.comparePineEngines(text), encodeLine({source, libraries: index, settings})) }
          catch (error) {
            await open()
            return {settings: Object.fromEntries(runs.map(run => [run.name, {kind: 'unexpected', detail: 'the page: ' + error.message}]))}
          }
        }
        let result = await compare()
        // A busy machine stops a loop (500 ms) of either engine: once more tells.
        const odd = runs.filter(run => result.settings[run.name].kind === 'unexpected' && !/\btimenow\b/.test(source))
        if (odd.length) {
          const before = result
          result = await compare()
          for (const run of odd) if (result.settings[run.name].kind !== 'unexpected') {
            const detail = String(before.settings[run.name].detail).slice(0, 400)
            run.once.push({script: name, detail})
            console.log(`${run.name}: ${name}, only the first time: ${detail}`)
          }
        }
        for (const run of runs) {
          const {kind, detail, bothFailed, fellBack} = result.settings[run.name]
          if (fellBack) run.fell_back.push(name)
          // The page has a clock of its own (when a forecast was published).
          if (kind === 'unexpected' && /\btimenow\b/.test(source)) run.clock.push(name)
          else if (kind) {
            run.different.push({script: name, kind})
            if (kind === 'unexpected') console.log(`${run.name}: ${name} ${String(detail).slice(0, 400)}`)
          } else { run.same++; if (bothFailed) run.both_failed++ }
        }
      }
    }))
  } finally {
    await browser.close()
    server.close()
  }
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0
  for (const run of runs) { run.fell_back.sort(order); run.clock.sort(order); run.once.sort((a, b) => order(a.script, b.script)); run.different.sort((a, b) => order(a.script, b.script)) }
  const result = {engine_sha256: sha256(file('pine-engine.wasm')), worker_sha256: sha256(file('pine-rust-worker.js')), runtime_sha256: sha256(file('pine-runtime.js')),
    chrome: browser.version(), runs}
  writeFileSync(report, JSON.stringify(result, null, 1) + '\n')
  for (const run of runs) {
    const kinds = {}
    for (const {kind} of run.different) kinds[kind] = (kinds[kind] ?? 0) + 1
    console.log(`${run.name}: ${run.scripts} scripts, ${run.same} the same (${run.both_failed} with the same error), ${run.fell_back.length} left to the JavaScript engine, ${run.clock.length} by the clock, ${run.once.length} only once, different ${JSON.stringify(kinds)}`)
  }
  console.log(`${Math.round((Date.now() - started) / 1000)} s`)
  return runs.some(run => run.different.some(({kind}) => kind === 'unexpected')) ? 1 : 0
}
main().then(code => { process.exitCode = code }, error => { console.error(error); process.exitCode = 1 })
