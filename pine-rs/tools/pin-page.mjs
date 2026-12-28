// SPDX-License-Identifier: AGPL-3.0-only
//
// Pins what the JavaScript engine answers the stock page (web/src/pine-engine.ts),
// for pine-host/tests/page.rs: `prepare`, a run with every input and setting of the
// dialog given, its warnings, alerts and logs, and all the page asks of it behind
// the model (`context`). A case file holds scripts separated by lines `=====`; a
// first line `// …` names one, and `// @ …` says on what it runs, one or more of
//
//   frame=60   the chart's timeframe            style=heikinashi   its candles
//   forming    the last bar is not finished     view=3,-2          the bars it shows
//   change     other values of the inputs, and some settings of the dialog
//   live       a chart that goes on: its last bar comes once more as it was, and with
//              another close, one behind it, and two at once; without `forming` that bar
//              is over from the start
//   replay     bar replay: one bar more, and two
//
// What a request of such a chart reads is what there is by then (`reads`, one for each
// time of the market).
//
//   node pine-rs/tools/pin-page.mjs pine-rs/pine-host/tests/page-cases.txt
//     → pine-rs/pine-host/tests/page-cases.json
// PINE_RUNTIME: another build of the JavaScript engine than web/dist's.
// PINE_RUST_HOST: the Rust engine, which is asked for its questions alone: on a chart that
// goes on it reads from its last bar on where the other reads a whole window again.
import {readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {startJsEngine, startRustEngine, encodeLine} = require('./node-engine.cjs'), {market, answers} = require('./market.cjs'), {events} = require('./events.cjs'), {toColumns} = require('./columns.cjs')

const now = Date.parse('2026-02-11T18:00:00+08:00')
const clock = `const NativeDate = Date; globalThis.Date = class Date extends NativeDate { constructor(...a) { if (a.length) super(...a); else super(${now}) } static now() { return ${now} } };\n`
const span = {from: '2026-01-26', to: '2026-02-11', since: '2026-01-01'}
/** The market, what is read in it, and what was. */
const world = until => {
  const more = until && {to: until[0], until: {time: Date.parse(until[0] + 'T' + until[1] + '+08:00'), share: until[2]}}
  const own = market({...span, noise: 5, ...more}), other = market({...span, noise: 7, ...more})
  return {own, answer: answers(own, {'TWSE:2317': other}, events()), reads: {}}
}
const worlds = [world(), ...[['2026-02-09', '10:07:30', 0.4], ['2026-02-09', '10:07:40', 0.8], ['2026-02-09', '13:25:00', 1], ['2026-02-10', '09:31:10', 0.5], ['2026-02-12', '13:25:00', 1]].map(world)]
const [{own}] = worlds
const runtime = path.resolve(process.env.PINE_RUNTIME ?? path.join(import.meta.dirname, '../../web/dist/pine-runtime.js'))
const contexts = [['variables', 'strategy', 'warnings'], ['trades'], ['plots'], ['meta'], null]
const file = process.argv[2], cases = []
const exe = path.resolve(process.env.PINE_RUST_HOST ?? path.join(import.meta.dirname, '../target/release/pine-host.exe'))
/** Pins what is read in a world: the answer the engine gets. */
const read = (at, m, columns) => {
  const {answer, reads} = worlds[at], r = answer(m.resource, m.args)
  // The JavaScript engine leaves an unused last argument undefined.
  const args = m.args.slice(0, m.args.findLastIndex(a => a !== undefined) + 1)
  const value = m.resource === 'bars' && r.error === undefined ? toColumns(r.value) : r.value
  reads[encodeLine([m.resource, args]).trim()] ??= JSON.parse(encodeLine(r.error === undefined ? {value} : r))
  return {kind: 'data', id: m.id, ...r, ...columns && r.error === undefined && {value}}
}
/** What the Rust engine asks for on the way through the same messages. */
async function questions(talk) {
  let hear
  const engine = startRustEngine({rustHost: exe, rustArgs: ['--whole-context', '--goes-on']}, undefined, m => hear(m), message => hear({kind: 'fatal', message}))
  for (const {rust, at} of talk) await new Promise(resolve => {
    hear = m => { if (m.kind === 'read') engine.post(read(at, m, true)); else if (['done', 'error', 'reply', 'fatal'].includes(m.kind)) resolve() }
    engine.post(rust)
  })
  engine.close()
}

/** Another value the dialog would take for each input. */
const others = inputs => Object.fromEntries(inputs.map(i => [i.key, i.type === 'int' ? Math.min(i.max ?? 1e9, i.defval + 1) : i.type === 'float' ? i.defval + 0.5 : i.type === 'bool' ? !i.defval
  : i.type === 'source' ? 'high' : i.type === 'color' ? 'rgba(18, 52, 86, 0.45)' : i.options?.length ? i.options.at(-1) : i.defval]))

for (const block of readFileSync(file, 'utf8').split(/^=====\n/m)) {
  const name = /^\/\/ (?!@)(.*)\n/.exec(block)?.[1] ?? '', options = Object.fromEntries((/^\/\/ @ (.*)$/m.exec(block)?.[1] ?? '').split(' ').filter(Boolean).map(o => [...o.split('='), true].slice(0, 2)))
  const body = block.replace(/^\/\/ .*\n(\/\/ @ .*\n)?/, ''), source = '//@version=6\n' + (/^(indicator|strategy)\(/m.test(body) ? '' : 'indicator("t")\n') + body
  const frame = options.frame ?? '1D', all = own.chart(frame, 12)
  // The worlds a chart that goes on comes through, and its bars in them.
  const way = options.live ? options.forming ? [1, 1, 2, 3, 3, 4, 5] : [3, 3, 4, 5] : options.replay ? [0, 0, 0] : [0]
  const from = options.live && worlds[way[0]].own.bars(frame).at(-11).time
  const shown = i => worlds[i].own.bars(frame).filter(b => b.time >= from).map(({date, missing, gapBefore, auctionCloseTime, forming, ...b}) => ({...b, volume: b.volume ?? NaN, ...forming && {forming}}))
  const charts = options.live ? way.map(shown) : options.replay ? [9, 10, 12].map(n => all.slice(0, n)) : [options.forming ? all.map((b, i) => i === 11 ? {...b, forming: true} : b) : all]
  const [bars] = charts
  let at = way[0]
  // Each case has a worker of its own: the drawings are numbered from 0.
  let hear
  const engine = startJsEngine({runtime}, clock, m => hear(m), message => hear({kind: 'fatal', message}))
  const say = (message, last) => new Promise(resolve => {
    const heard = []
    hear = m => {
      if (m.kind === 'read') return engine.post(read(at, m))
      heard.push(JSON.parse(encodeLine(m)))
      if (['done', 'error', 'reply', 'fatal'].includes(m.kind)) resolve(heard)
      // What it tells behind a model on a chart that goes on; it says no `done` there.
      if (m.kind === last) setTimeout(() => { heard.push({kind: 'done'}); resolve(heard) }, 20)
    }
    engine.post(message)
  })
  const talk = [], told = [], step = async (message, rust = message, last) => {
    const heard = await say(message, last)
    talk.push({say: JSON.parse(encodeLine(rust)), world: at, heard})
    told.push({rust, at})
    return heard
  }
  const [{value: prepared}] = await step({kind: 'prepare', id: 1, source, instanceId: 'x'})
  if (prepared) {
    const defaults = list => Object.fromEntries((list ?? []).map(i => [i.key, i.defval])), inputs = options.change ? others(prepared.inputs) : defaults(prepared.inputs)
    const props = {...defaults(prepared.props), ...options.change && {overlay: true, precision: 4, max_labels_count: 3, ...prepared.props.some(p => p.key === 'pyramiding') && {pyramiding: 2, initial_capital: 50000, commission_value: 0.1, risk_free_rate: 5}}}
    const [left, right] = (options.view ?? '').split(',').map(Number), visibleRange = options.view && {left: bars[left].time, right: bars.at(right).time}
    const mode = options.live ? 'live' : 'static', request = {mode, market: {...own.at(frame), chartStyle: options.style ?? 'candles'}, inputs, props, visibleRange, requestLimit: 40, chartTheme: 'dark', historyState: 'complete'}
    const last = options.live && 'model'
    const heard = await step({kind: 'execute', source, instanceId: 'x', request: {...request, bars}}, {kind: 'execute', source, instanceId: 'x', request: {...request, ...options.replay && {replay: true}, now, bars: toColumns(bars)}}, last)
    if (heard.at(-1).kind === 'done') for (const select of contexts) await step({kind: 'context', id: 2, ...select && {select}})
    // The Rust engine hears of the bars from the last one it has. It does not go on
    // with a strategy.
    if (heard.at(-1).kind === 'done' && !/^strategy\(/m.test(source)) for (let i = 1; i < charts.length; i++) {
      at = way[i]
      const known = charts[i - 1].at(-1).time
      const heard = await step({kind: 'bars', bars: charts[i]}, {kind: 'bars', now, bars: toColumns(charts[i].filter(b => b.time >= known))}, last)
      if (heard.at(-1).kind !== 'done') break
      await step({kind: 'context', id: 2})
    }
  }
  engine.close()
  if (options.live || options.replay) await questions(told)
  cases.push({name, talk})
}
// The Rust engine asks for the chart's own symbol where the other has it at hand.
for (const {reads, answer} of worlds) reads[encodeLine(['symbol', [own.symbol]]).trim()] = answer('symbol', [own.symbol])
writeFileSync(file.replace(/\.txt$/, '.json'), JSON.stringify({reads: worlds.map(w => w.reads), cases}) + '\n')
console.log(cases.length + ' 個案例')
