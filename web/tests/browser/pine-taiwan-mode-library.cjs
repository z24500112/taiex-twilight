// node --experimental-strip-types web/tests/browser/pine-taiwan-mode-library.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-calculation-modes-20261128-library.json'
const identity = {author:'fixture', name:'TW_Calculation_Mode_Probe', version:1}
// The native CSV comes from the library's own five plots. The local consumer
// exercises versioned lookup separately, using the same two exported functions.
const consumer = `//@version=6
import fixture/TW_Calculation_Mode_Probe/1 as M
indicator("Site mode library consumer")
plot(time_close, "bar_close_time")
plot(volume, "volume_shares")
plot(M.inChart() ? close : na, "Library chart close")
plot(M.matches(runtime.calculation.mode.alert) ? close : na, "Library alert close")
plot(M.matches(runtime.calculation.mode.chart) ? 1 : 0, "Library matches chart")
`

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const program = (await verified(spec.source)).toString('utf8')
  const calendar = JSON.parse(await verified(spec.calendar))
  const report = {fixture, fixture_sha256:sha(bytes), source_sha256:spec.source.sha256,
    localConsumer:{...identity, source:consumer}, cases:[]}
  let failed = false
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    for (const capture of spec.captures) {
      const raw = gunzipSync(await verified(capture))
      assert.equal(sha(raw), capture.csv_sha256)
      const rows = parseChartExport(raw, ['Plot', ...spec.columns], {includeVolume:false})
      assert.equal(rows.length, capture.rows)
      assert.deepEqual([rows[0].bar.time, rows.at(-1).bar.time], [capture.first, capture.last])
      for (const {bar, values} of rows) {
        assert.equal(values.shift(), null)
        bar.closeTime = values[0]
        bar.volume = values[1]
        assert.ok(Number.isSafeInteger(bar.closeTime) && bar.closeTime > bar.time && Number.isFinite(bar.volume))
      }
      const symbol = capture.chart, timeframe = capture.timeframe
      const [market] = await siteMarkets(spec, spec.sites[symbol.split(':')[1]], undefined, [{symbol,timeframe}], {calendar})
      const bars = market.bars.slice(-rows.length)
      const fields = ['time','closeTime','open','high','low','close','volume']
      const same = rows.filter(({bar}, i) => fields.every(field => bar[field] === bars[i]?.[field]))
      const result = {symbol, timeframe, csv_sha256:capture.csv_sha256, bars:rows.length, matchingInputs:same.length}
      if (same.length !== rows.length) failed = true
      for (const lane of ['native', 'site', 'siteImport']) {
        const imported = lane === 'siteImport'
        const run = await executeChart(page, imported ? consumer : program, lane === 'native' ? rows.map(r => r.bar) : bars,
          market, false, spec.columns, [], [], 'static', {}, [], {seriesTitles:true, reads:true, fullDiagnostic:true,
            libraries:imported ? [{...identity, source:program}] : []})
        const check = {status:run.status, reads:run.reads}
        result[lane] = check
        if (run.status !== 'model') {
          check.diagnostic = run.message
          failed = true
          continue
        }
        check.titles = run.seriesTitles
        check.outputs = {}
        const lookup = JSON.stringify(['library', identity.author, identity.name, identity.version])
        const readsExpectedSource = imported
          ? check.reads.length > 0 && check.reads.every(read => JSON.stringify(read) === lookup)
          : check.reads.length === 0
        if (JSON.stringify(check.titles) !== JSON.stringify(spec.columns) || !readsExpectedSource) failed = true
        for (const [i, title] of spec.columns.entries()) {
          const points = run.plots[title] ?? []
          const comparison = compareChartSeries(points, rows, i, (a,b) => a===b)
          check.outputs[title] = {...comparison, replay_sha256:sha(JSON.stringify(points.map(p=>[p.time,p.value])))}
          if (points.length !== rows.length || comparison.differences) failed = true
        }
      }
      report.cases.push(result)
    }
  })
  await writeFile(output, JSON.stringify(report, null, 2)+'\n')
  console.log(JSON.stringify(report.cases.map(r => ({symbol:r.symbol, matchingInputs:r.matchingInputs,
    results:[r.native,r.site,r.siteImport].map(c => c.diagnostic ?? Object.values(c.outputs).reduce((n,v)=>n+v.differences,0))}))))
  if (failed) process.exitCode = 1
}
main().catch(error => {console.error(error); process.exitCode = 1})
