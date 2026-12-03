// Usage: node --experimental-strip-types scripts/pine-taiwan-exits.cjs <preview> <report> <site API log> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { readFile, writeFile } = require('node:fs/promises')
const { withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { capture, replay } = require('./pine-taiwan-legacy-stop-limit.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixture = 'pine-tv-taiwan-exits-20261125.json'

async function main() {
  const [dist, out, receipt, prior] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass the preview, report location and site API log')
  const { native, inputs, bars, market, calendars } = await loadStrategyInputs(fixture, receipt)
  const samples = await Promise.all(native.captures.map(spec => capture(native, spec, bars)))
  const before = prior && prior !== '--baseline' ? JSON.parse(await readFile(prior, 'utf8')) : null
  if (before) assert.deepEqual(before.inputs, inputs)
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const sample of samples) {
      const result = await replay(page, sample, native, bars, market, calendars)
      cases.push(result)
      console.log(JSON.stringify({ id: result.id, status: result.status, differences: result.differences,
        trades: [result.expectedClosed, result.expectedOpen, result.observedTrades],
        checks: Object.fromEntries(Object.entries(result.checks ?? {}).filter(([, check]) => check.differences)
          .map(([name, check]) => [name, [check.differences, check.examples?.[0] ?? check.first ?? null]])), message: result.message }))
    }
    const summary = {
      compared: cases.reduce((sum, row) => sum + (row.compared ?? 0), 0),
      differences: cases.reduce((sum, row) => sum + (row.differences ?? 0), 0),
      chartBars: bars.length,
      executed: cases.filter(row => row.status === 'model').length,
      passed: cases.filter(row => row.status === 'model' && row.differences === 0).length,
      closed: samples.reduce((sum, sample) => sum + sample.spec.closed, 0),
      open: samples.reduce((sum, sample) => sum + sample.spec.open, 0),
    }
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary,
      cases: before.cases.map(({ id, status, compared, differences }) => ({ id, status, compared, differences })) }
    await writeFile(out, JSON.stringify({ runtime_sha256, fixture, inputs, symbol: native.symbol, timeframe: native.timeframe,
      first: bars[0].time, last: bars.at(-1).time, summary, cases, baseline }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
    if (prior !== '--baseline' && summary.passed !== cases.length) process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
