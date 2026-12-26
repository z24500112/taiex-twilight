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
//
//   node pine-rs/tools/pin-page.mjs pine-rs/pine-host/tests/page-cases.txt
//     → pine-rs/pine-host/tests/page-cases.json
import {readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {startJsEngine, encodeLine} = require('./node-engine.cjs'), {market, answers} = require('./market.cjs'), {events} = require('./events.cjs'), {toColumns} = require('./columns.cjs')

const now = Date.parse('2026-02-11T18:00:00+08:00')
const clock = `const NativeDate = Date; globalThis.Date = class Date extends NativeDate { constructor(...a) { if (a.length) super(...a); else super(${now}) } static now() { return ${now} } };\n`
const span = {from: '2026-01-26', to: '2026-02-11', since: '2026-01-01'}, own = market({...span, noise: 5}), other = market({...span, noise: 7})
const answer = answers(own, {'TWSE:2317': other}, events())
const runtime = path.resolve(import.meta.dirname, '../../web/dist/pine-runtime.js')
const contexts = [['variables', 'strategy', 'warnings'], ['trades'], ['plots'], ['meta'], null]
const file = process.argv[2], reads = {}, cases = []

/** Another value the dialog would take for each input. */
const others = inputs => Object.fromEntries(inputs.map(i => [i.key, i.type === 'int' ? Math.min(i.max ?? 1e9, i.defval + 1) : i.type === 'float' ? i.defval + 0.5 : i.type === 'bool' ? !i.defval
  : i.type === 'source' ? 'high' : i.type === 'color' ? 'rgba(18, 52, 86, 0.45)' : i.options?.length ? i.options.at(-1) : i.defval]))

for (const block of readFileSync(file, 'utf8').split(/^=====\n/m)) {
  const name = /^\/\/ (?!@)(.*)\n/.exec(block)?.[1] ?? '', options = Object.fromEntries((/^\/\/ @ (.*)$/m.exec(block)?.[1] ?? '').split(' ').filter(Boolean).map(o => [...o.split('='), true].slice(0, 2)))
  const body = block.replace(/^\/\/ .*\n(\/\/ @ .*\n)?/, ''), source = '//@version=6\n' + (/^(indicator|strategy)\(/m.test(body) ? '' : 'indicator("t")\n') + body
  const frame = options.frame ?? '1D', all = own.chart(frame, 12), bars = options.forming ? all.map((b, i) => i === 11 ? {...b, forming: true} : b) : all
  // Each case has a worker of its own: the drawings are numbered from 0.
  let hear
  const engine = startJsEngine({runtime}, clock, m => hear(m), message => hear({kind: 'fatal', message}))
  const say = message => new Promise(resolve => {
    const heard = []
    hear = m => {
      if (m.kind === 'read') {
        const r = answer(m.resource, m.args)
        // The JavaScript engine leaves an unused last argument undefined.
        const args = m.args.slice(0, m.args.findLastIndex(a => a !== undefined) + 1)
        reads[encodeLine([m.resource, args]).trim()] = JSON.parse(encodeLine(r.error === undefined ? {value: m.resource === 'bars' ? toColumns(r.value) : r.value} : r))
        return engine.post({kind: 'data', id: m.id, ...r})
      }
      heard.push(JSON.parse(encodeLine(m)))
      if (['done', 'error', 'reply', 'fatal'].includes(m.kind)) resolve(heard)
    }
    engine.post(message)
  })
  const talk = [], step = async (message, rust = message) => { const heard = await say(message); talk.push({say: JSON.parse(encodeLine(rust)), heard}); return heard }
  const [{value: prepared}] = await step({kind: 'prepare', id: 1, source, instanceId: 'x'})
  if (prepared) {
    const defaults = list => Object.fromEntries((list ?? []).map(i => [i.key, i.defval])), inputs = options.change ? others(prepared.inputs) : defaults(prepared.inputs)
    const props = {...defaults(prepared.props), ...options.change && {overlay: true, precision: 4, max_labels_count: 3, ...prepared.props.some(p => p.key === 'pyramiding') && {pyramiding: 2, initial_capital: 50000, commission_value: 0.1, risk_free_rate: 5}}}
    const [left, right] = (options.view ?? '').split(',').map(Number), visibleRange = options.view && {left: bars[left].time, right: bars.at(right).time}
    const request = {mode: 'static', market: {...own.at(frame), chartStyle: options.style ?? 'candles'}, inputs, props, visibleRange, requestLimit: 40, chartTheme: 'dark', historyState: 'complete'}
    const heard = await step({kind: 'execute', source, instanceId: 'x', request: {...request, bars}}, {kind: 'execute', source, instanceId: 'x', request: {...request, now, bars: toColumns(bars)}})
    if (heard.at(-1).kind === 'done') for (const select of contexts) await step({kind: 'context', id: 2, ...select && {select}})
  }
  engine.close()
  cases.push({name, talk})
}
// The Rust engine asks for the chart's own symbol where the other has it at hand.
reads[encodeLine(['symbol', [own.symbol]]).trim()] = answer('symbol', [own.symbol])
writeFileSync(file.replace(/\.txt$/, '.json'), JSON.stringify({reads, cases}) + '\n')
console.log(cases.length + ' 個案例')
