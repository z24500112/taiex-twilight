// node --experimental-strip-types scripts/pine-taiwan-price-arrows.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')

async function checked(ref) {
  const bytes = await input(ref.file)
  assert.equal(sha(bytes), ref.sha256, ref.file)
  return bytes
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  const manifest = 'pine-tv-taiwan-price-arrows-20261127.json'
  const bytes = await input(manifest)
  const spec = JSON.parse(bytes)
  assert.deepEqual(spec.captures.map(ref => ref.version), [1,2,3,4,5,6])
  const [market] = await siteMarkets(spec, spec.site)
  const calendars = Object.groupBy(JSON.parse(await checked(spec.calendar)), row => row.date.slice(0,4))
  const report = {manifest, manifest_sha256:sha(bytes), cases:[]}
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    for (const ref of spec.captures) {
      const source = (await checked(ref.source)).toString('utf8')
      const csv = gunzipSync(await checked(ref))
      assert.equal(sha(csv), ref.csv_sha256)
      const rows = parseChartExport(csv, spec.columns, {includeVolume:false, allowExtra:true})
      assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [ref.rows, ref.first, ref.last])
      assert.equal(market.bars.length, rows.length)
      for (const [i, {bar}] of rows.entries()) {
        for (const [field, value] of Object.entries(bar)) assert.equal(market.bars[i][field], value, field+' at '+bar.time)
      }
      const run = await executeChart(page, source, market.bars, market, false, spec.columns, [market], [], 'static', {}, [], {calendars, reads:true})
      if (run.status !== 'model') {
        report.cases.push({version:ref.version, status:run.status, message:run.message, reads:run.reads})
        continue
      }
      const checks = Object.fromEntries(spec.columns.map((title, i) => [title,
        compareChartSeries(run.plots[title], rows, i, (actual, native) => actual === native)]))
      report.cases.push({version:ref.version, csv_sha256:ref.csv_sha256, matchedInputBars:rows.length,
        checks, totals:totals(Object.values(checks))})
    }
  })
  report.passed = report.cases.every(c => c.matchedInputBars === 300 && c.totals.compared === 900 && c.totals.differences === 0)
  await writeFile(output, JSON.stringify(report, null, 2)+'\n')
  console.table(report.cases.map(c => ({version:c.version, ...c.totals, diagnostic:c.message})))
  if (!report.passed) process.exitCode = 1
}

main().catch(err => { console.error(err); process.exitCode = 1 })
