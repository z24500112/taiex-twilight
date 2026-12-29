// SPDX-License-Identifier: AGPL-3.0-only
//
// A chart that goes on (DESIGN.md §2.14), both engines beside each other: after every
// update what they tell has to be the same, the model, the logs, warnings and alerts,
// their order, and the whole context.
//
//   node pine-rs/tools/going.mjs live|replay --exe <pine-host> [--runtime <pine-runtime.js>]
//     [--tf 1D] [--bars 90] [--plan day|minute|evening|prices|hours] [--part i/n] [--show <n>] [--patches]
//     testdata[:<regex>] | templates | cases:<file> | <file> …
//
// The market of a live chart is that of the moment (`until` of market.cjs): the last
// minute is on its way, and what a request reads comes with it. A case file holds scripts separated by
// lines `=====`. LAST=1 lists the last two values of every plot after each update,
// TRACE=1 the reads. With --patches the Rust engine tells what an update changes of its
// model, which the page's own code puts together (web/src/pine-model-patch.ts; node with
// --experimental-strip-types). What the Rust engine does not go on with is listed as left (退回).
import {readFileSync, readdirSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url), root = path.resolve(import.meta.dirname, '../..')
const {startJsEngine, startRustEngine} = require('./node-engine.cjs'), {market, answers} = require('./market.cjs'), {events} = require('./events.cjs')
const {toColumns} = require('./columns.cjs'), {splitLibraries, answerLibrary} = require('./libraries.cjs')
const args = process.argv.slice(2), take = (name, d) => { const i = args.indexOf(name); return i < 0 ? d : args.splice(i, 2)[1] }
const exe = path.resolve(take('--exe', process.env.PINE_RUST_HOST ?? path.join(root, 'pine-rs/target/release/pine-host.exe'))), runtime = path.resolve(take('--runtime', path.join(root, 'web/dist/pine-runtime.js')))
const tf = take('--tf', '1D'), count = Number(take('--bars', 90)), [part, parts] = take('--part', '0/1').split('/').map(Number), show = Number(take('--show', 3)), planned = take('--plan', 'day')
const patches = args.includes('--patches') && args.splice(args.indexOf('--patches'), 1)
const {patched, unpacked, handedOut} = patches ? await import('../../web/src/pine-model-patch.ts') : {}
const live = args.shift() === 'live'

// ---------------------------------------------------------------------------
// The scripts.
const list = [], text = file => readFileSync(file, 'utf8')
for (const source of args) {
  if (source.startsWith('testdata')) {
    const folder = path.join(root, 'testdata'), only = new RegExp(source.split(':')[1] ?? '.')
    for (const f of readdirSync(folder)) if (f.endsWith('.pine') && only.test(f) && /@version=6/.test(text(path.join(folder, f)))) list.push([f, text(path.join(folder, f))])
  } else if (source === 'templates') {
    const folder = path.join(root, 'web/src/pine-templates')
    for (const f of readdirSync(folder)) if (f.endsWith('.pine')) list.push([f, text(path.join(folder, f))])
  } else if (source.startsWith('cases:')) {
    text(source.slice(6)).split('=====\n').forEach((b, i) => list.push([path.basename(source) + '#' + i, /^\/\/ ?@version/m.test(b) ? b : '//@version=6\n' + (/^(indicator|strategy)\(/m.test(b) ? '' : 'indicator("t")\n') + b]))
  } else list.push([path.basename(source), text(source)])
}

// ---------------------------------------------------------------------------
// What happens: a name, the day (of those below), the time, how far the last minute has
// come, and more. `revise`: a bar that was over has another close; `other`: only the
// other stocks move.
const days = ['2026-02-02', '2026-02-03', '2026-02-04', '2026-02-05', '2026-02-06', '2026-02-09']
const plans = {
  day: [['第一次', 0, '10:07:30', 0.4], ['變動', 0, '10:07:40', 0.8], ['回落', 0, '10:07:50', 0.2], ['同一天後來', 0, '10:31:10', 0.6], ['相同', 0, '10:31:10', 0.6], ['收盤', 0, '13:25:00', 1], ['收盤後相同', 0, '13:25:00', 1],
    ['新的一根', 1, '09:00:20', 0.3], ['中午', 1, '12:00:30', 0.7], ['收盤2', 1, '13:25:00', 1], ['跳過一天', 3, '09:30:10', 0.5], ['一次收兩根', 4, '13:25:00', 1], ['修正', 4, '13:25:00', 1, {revise: 0.5}],
    ['修正後', 5, '09:01:10', 0.5], ['只有別檔變', 5, '09:01:10', 0.5, {other: 0.9}], ['之後', 5, '11:00:10', 0.5]],
  minute: [['第一次', 0, '10:07:30', 0.4], ['變動', 0, '10:07:40', 0.8], ['回落', 0, '10:07:50', 0.2], ['下一分', 0, '10:08:10', 0.6], ['相同', 0, '10:08:10', 0.6], ['再下一分', 0, '10:09:20', 0.5], ['十分', 0, '10:10:00', 1],
    ['十五分', 0, '10:15:30', 0.5], ['收盤', 0, '13:25:00', 1], ['收盤後相同', 0, '13:25:00', 1], ['隔天', 1, '09:00:20', 0.3], ['隔天2', 1, '09:01:20', 0.3]],
  evening: [['收盤後', 0, '13:30:00', 1], ['相同', 0, '13:30:00', 1], ['新的一根', 1, '09:00:20', 0.3], ['變動', 1, '12:00:30', 0.7], ['收盤', 1, '13:25:00', 1], ['新的又收完', 2, '13:25:00', 1], ['又新的一根', 3, '09:31:20', 0.3]],
  // Many prices in a bar, for the orders that meet them; now and then only others move.
  prices: [['第一次', 0, '09:12:30', 0.4], ...[0, 1, 2].flatMap(day => Array.from({length: 14}, (_, i) => {
    const minute = 9 * 60 + 13 + i * 18 + i * i % 7, at = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:30`
    return [`${day}-${i}`, day, i === 13 ? '13:25:00' : at, i === 13 ? 1 : (i * 5 % 9 + 1) / 10, ...i % 5 === 4 ? [{other: 0.95}] : []]
  }))],
  hours: [['第一次', 0, '10:00:00', 1], ['多一根', 0, '11:00:00', 1], ['多兩根', 0, '13:25:00', 1], ['隔天', 1, '10:00:00', 1], ['隔天又兩根', 1, '12:00:00', 1]],
  replay: [['第一次', 0, '13:25:00', 1], ['多一根', 1, '13:25:00', 1], ['再一根', 2, '13:25:00', 1], ['相同', 2, '13:25:00', 1], ['多兩根', 4, '13:25:00', 1], ['又一根', 5, '13:25:00', 1]],
}
// A chart that is replayed has what came after it at hand.
const later = live ? undefined : [5, 7].map(noise => market({from: '2025-10-01', to: '2026-02-11', noise}))
const stock = /^(TWSE|TPEX|TWSE_DLY|TPEX_DLY|TAIFEX):[0-9A-Z_]+!?$/
const steps = plans[live || planned === 'hours' ? planned : 'replay'].map(([name, day, at, share, {revise, other: moved} = {}]) => {
  const to = days[day], time = Date.parse(`${to}T${at}+08:00`), span = {from: '2025-10-01', to}
  const own = market({...span, noise: 5, until: {time, share}}), other = market({...span, noise: 7, until: {time, share: moved ?? share}})
  const [first, second] = later ?? [own, other], answer = answers(first, new Proxy({}, {get: (_, ticker) => typeof ticker === 'string' && stock.test(ticker) ? second : undefined}), events())
  const chart = own.bars(tf).map(({date, missing, gapBefore, auctionCloseTime, forming, ...b}) => ({...b, volume: b.volume ?? NaN, ...forming && {forming}}))
  if (revise) { const b = chart.at(-1); b.close += revise; b.high = Math.max(b.high, b.close) }
  return {name, own, answer, chart, now: time, reason: moved && 'secondary'}
})
const from = steps[0].chart[Math.max(0, steps[0].chart.length - count)].time
for (const step of steps) step.chart = step.chart.filter(b => b.time >= from)

// ---------------------------------------------------------------------------
// The engines, with the clock of the update.
const clock = `let clockNow = ${steps[0].now}; self.addEventListener('message', ({data}) => { const now = data.now ?? data.request?.now; if (now) clockNow = now }); { const NativeDate = Date; globalThis.Date = class Date extends NativeDate { constructor(...a) { if (a.length) super(...a); else super(clockNow) } static now() { return clockNow } } }\n`
class Talker {
  constructor(rust) { this.rust = rust; this.start() }
  start() {
    this.dead = false
    const deliver = m => this.hear?.(m), fail = message => { this.dead = true; this.hear?.({kind: 'fatal', message}) }
    this.engine = this.rust ? startRustEngine({rustHost: exe, rustArgs: ['--whole-context', '--goes-on', ...patches ? ['--patches'] : []]}, undefined, deliver, fail) : startJsEngine({runtime}, clock, deliver, fail)
  }
  renew() { this.engine.close(); this.start() }
  /** Sends a message; what is heard until `last`, and for `more` milliseconds. */
  say(message, last, {answer, name}, libraries, more = 0) {
    if (this.dead) this.renew()
    return new Promise(resolve => {
      const heard = [], end = () => { clearTimeout(timer); this.hear = undefined; resolve(heard) }
      const timer = setTimeout(() => { heard.push({kind: 'timeout'}); this.dead = true; end() }, 20000)
      this.hear = m => {
        if (m.kind === 'read') {
          const r = m.resource === 'library' ? {value: answerLibrary(libraries, m.args)?.value ?? null} : answer(m.resource, m.args)
          if (process.env.TRACE) console.log(this.rust ? 'Rust' : 'JS  ', name, m.resource, JSON.stringify(m.args), Array.isArray(r.value) ? r.value.length : '')
          return this.engine.post({kind: 'data', id: m.id, ...r, ...this.rust && m.resource === 'bars' && r.error === undefined && {value: toColumns(r.value)}})
        }
        if (patches && this.rust && m.kind === 'model') {
          this.model = 'patch' in m ? patched(this.model, unpacked(m.patch)) : unpacked(m.value)
          m = {kind: 'model', value: handedOut(this.model)}
        }
        heard.push(m)
        if (m.kind === 'fatal') end(); else if (last(m)) more ? setTimeout(end, more) : end()
      }
      this.engine.post(message)
    })
  }
}
const js = new Talker(false), rust = new Talker(true), ended = m => ['done', 'error', 'reply'].includes(m.kind)
/** The inputs and settings as the page gives them: all as declared. */
const dialog = ({inputs, props = []}) => ({inputs: Object.fromEntries(inputs.map(i => [i.key, i.defval])), props: Object.fromEntries(props.filter(p => p.key !== 'precision' && p.key !== 'currency').map(p => [p.key, p.defval]))})

async function run(engine, source, libraries) {
  // A chart of its own: what was kept for another script's requests is gone.
  engine.dead ||= !engine.rust
  const [reply] = await engine.say({kind: 'prepare', id: 1, source, instanceId: 'x'}, ended, steps[0], libraries)
  if (!reply?.value) return [{error: reply?.error ?? reply?.message ?? reply?.kind}]
  const out = []
  for (const [i, step] of steps.entries()) {
    const known = steps[i - 1]?.chart.at(-1).time
    // The Rust engine hears of the bars from the last one it has.
    const bars = engine.rust ? toColumns(i ? step.chart.filter(b => b.time >= known) : step.chart) : step.chart.map(b => ({...b}))
    const message = i ? {kind: 'bars', bars, reason: step.reason, now: step.now}
      : {kind: 'execute', source, instanceId: 'x', request: {mode: live ? 'live' : 'static', ...!live && {replay: true}, bars, market: {...step.own.at(tf), chartStyle: 'candles'}, ...dialog(reply.value), requestLimit: 40, chartTheme: 'dark', historyState: 'complete', now: step.now}}
    // Of a live chart the JavaScript engine says no `done`.
    const heard = await engine.say(message, m => m.kind === 'error' || m.kind === (live && !engine.rust ? 'model' : 'done'), step, libraries, engine.rust ? 0 : 4)
    const [context] = await engine.say({kind: 'context', id: 2}, m => m.kind === 'reply', step, libraries), of = kind => heard.filter(m => m.kind === kind).map(({kind, ...m}) => m)
    out.push({model: of('model')[0]?.value, error: heard.find(m => ['error', 'fatal'].includes(m.kind))?.message, warnings: of('warning'), alerts: of('alert'), logs: of('logs'),
      context: context?.value ?? context?.error, order: heard.map(m => m.kind).filter((k, i, all) => k !== 'done' && k !== all[i - 1]).join('、')})
    if (!out.at(-1).model) break
  }
  return out
}

// ---------------------------------------------------------------------------
// The names an engine makes up are its own (web/tests/browser/pine-browser-engine-page.ts).
const lists = ['lines', 'labels', 'boxes', 'polylines', 'linefills', 'tables'], drawn = /^(.*):(line|label|box|polyline|linefill|table):(\d+)#(\d+)/
function tidy({model, context}) {
  if (model) {
    const items = lists.flatMap(l => model[l] ?? []), numbers = {}
    for (const item of items) { const id = drawn.exec(item.id); if (id) (numbers[id[2]] ??= new Set()).add(+id[3]) }
    const orders = Object.fromEntries(Object.entries(numbers).map(([k, all]) => [k, new Map([...all].sort((a, b) => a - b).map((n, i) => [n, i]))]))
    const named = id => { const x = drawn.exec(id); return x && orders[x[2]]?.has(+x[3]) ? `${x[1]}:${x[2]}:${orders[x[2]].get(+x[3])}#${x[4]}` : id }
    for (const item of items) { item.id = named(item.id); for (const side of ['line1', 'line2']) if (item[side]?.id) item[side] = {...item[side], id: named(item[side].id)} }
  }
  if (context?.variables) {
    const own = {}, inner = []
    for (const [written, value] of Object.entries(context.variables)) {
      const name = written.replace(/_\$\d+$/, ''), block = /^(?:(if|els|for|whl|fn)\d+_)?(temp_\d+$)?(.*)$/.exec(name)
      if (/^__stock_/.test(block[3]) || /___once_/.test(name) || value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).some(v => typeof v !== 'string')) continue
      if (block[1] || block[2]) inner.push(JSON.stringify([block[2] ? 'temp' : block[3], value])); else own[name] = value
    }
    context.variables = own; context.inner = inner.sort()
  }
}
/** Where two answers differ first. */
function difference(a, b, at = '') {
  if (Object.is(a, b)) return
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return `${at}：網頁引擎 ${shown(a)}｜Rust ${shown(b)}`
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) { const found = difference(a[key], b[key], at + '/' + key); if (found) return found }
}
const shown = v => (typeof v === 'number' ? String(v) : JSON.stringify(v) ?? '沒有').slice(0, 160)

const counts = {}, UNSUPPORTED = 'not supported yet: '
for (const [i, [name, script]] of list.entries()) {
  if (i % parts !== part) continue
  const {source, libraries} = splitLibraries(script), a = await run(js, source, libraries), b = await run(rust, source, libraries)
  for (const step of [...a, ...b]) tidy(step)
  let verdict
  for (let k = 0; k < Math.max(a.length, b.length) && !verdict; k++) {
    const x = a[k] ?? {}, y = b[k] ?? {}
    if (String(y.error).startsWith(UNSUPPORTED)) { verdict = '退回：' + y.error.slice(UNSUPPORTED.length); break }
    // The Rust engine names variables that only constants use.
    const own = x.context?.variables, all = y.context?.variables
    if (own && all) for (const key of Object.keys(all)) if (!(key in own)) delete all[key]
    // The system's own power function rounds its last bit otherwise; the module in the browser has the page's.
    const [mine, theirs] = [x, y].map(step => step.context?.strategy)
    if (mine && theirs && Math.abs(mine.cagr - theirs.cagr) < 1e-11) theirs.cagr = mine.cagr
    const parts = ['model', 'error', 'warnings', 'alerts', 'logs', 'context', 'order'].filter(p => difference(x[p], y[p]))
    if (parts.length) { verdict = `不同（${steps[k].name}）：${parts.join('、')}`; if (show > 3) console.log(`    ${name} ${steps[k].name} ${parts.map(p => p + difference(x[p], y[p])).join('\n      ').slice(0, 900)}`) }
  }
  if (process.env.LAST) for (let k = 0; k < a.length; k++) console.log(steps[k].name, ...[a, b].map((o, i) => (i ? '｜Rust ' : 'JS ') + (o[k]?.model?.series ?? []).map(s => s.points?.slice(-2).map(p => p.value).join('/')).join(' ')))
  ;(counts[verdict ?? (a.at(-1).error ? '相同（同樣的錯誤）' : a.length < steps.length ? '相同（沒有圖）' : '相同')] ??= []).push(name)
}
for (const [kind, names] of Object.entries(counts).sort((a, b) => b[1].length - a[1].length)) console.log(String(names.length).padStart(5), kind, kind.startsWith('相同') ? '' : names.slice(0, show).join(' '))
js.engine.close(); rust.engine.close(); process.exit(Object.keys(counts).some(k => k.startsWith('不同')) ? 1 : 0)
