// SPDX-License-Identifier: AGPL-3.0-only
//
// Pins what the JavaScript engine gives for the snippets of a case file, for
// the Rust tests to replay (pine-host/tests/phase8.rs). A case file holds
// snippets separated by lines `=====`; a snippet's first line `// …` names
// it, `//@version=6` and `indicator("t")` are added where it has none.
// Six daily bars of 2330 from 2026-01-05.
//
//   node pine-rs/tools/pin-cases.mjs pine-rs/pine-host/tests/phase8-cases.txt
//     → pine-rs/pine-host/tests/phase8-cases.json
import {readFileSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
const require = createRequire(import.meta.url)
const {Oracle, defaultMarket} = require('./engine-oracle.cjs')

const day = 86400000, t0 = Date.UTC(2026, 0, 5, 1)
const bars = Array.from({length: 6}, (_, i) => ({time: t0 + i * day, closeTime: t0 + i * day + 16200000, open: 100 + i, high: 102 + i + i % 3,
  low: 98 + i - i % 2, close: 98 + i + (i * 7) % 5, volume: 1000 + 10 * i}))
const file = process.argv[2]
const text = v => v === undefined ? 'undefined' : Object.is(v, -0) ? '-0' : typeof v === 'string' ? JSON.stringify(v) : String(v)
const js = new Oracle({engine: 'js', raw: true, trace: false})
const cases = []
for (const block of readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split(/^=====\n/m)) {
  const name = /^\/\/ (.*)\n/.exec(block)?.[1] ?? ''
  const body = block.replace(/^\/\/ .*\n/, '')
  const source = '//@version=6\n' + (/^(indicator|strategy)\(/m.test(body) ? '' : 'indicator("t")\n') + body
  const r = await js.run(source, bars, defaultMarket)
  const plots = (r.raw ?? []).filter(p => !p.key.startsWith('__')).map(p => [p.key, p.data.map(d => text(d[1]) + (d[2] === undefined ? '' : ' ' + text(d[2]))).join('|')])
  cases.push({name, source, ...r.error ? {error: r.error} : {plots}, ...r.logs.length ? {logs: r.logs.map(l => l.level + ' ' + l.text)} : {},
    ...r.model ? {labels: r.model.labels.length, texts: [...new Set(r.model.labels.map(l => l.text ?? ''))].slice(0, 6)} : {}})
}
js.close()
writeFileSync(file.replace(/\.txt$/, '.json'), JSON.stringify({bars, market: defaultMarket, cases}, null, 1) + '\n')
console.log(cases.length + ' 個案例')
