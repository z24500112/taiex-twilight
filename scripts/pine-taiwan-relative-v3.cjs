// node --experimental-strip-types scripts/pine-taiwan-relative-v3.cjs <preview> <report>
const assert = require('node:assert/strict')
const path = require('node:path')
const {readFile, writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart, compareChartSeries, parseChartExport, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const raw = await input('pine-tv-taiwan-relative-v3-20261127.json'), fixture = JSON.parse(raw)
  const siteBytes = await input('pine-tv-taiwan-true-range-20261126.json')
  const site = await siteFeed(JSON.parse(siteBytes))
  const calendars = Object.groupBy(JSON.parse(await input('pine-site-calendar-multiples-20261124.json')), row => row.date.slice(0, 4))
  const library = await readFile(path.join(__dirname, '../internal/httpapi/pine_libraries/RelativeValue-3-compat.pine'), 'utf8')
  const taBytes = await input(fixture.publicTa.file)
  assert.equal(sha(taBytes), fixture.publicTa.sha256)
  const taRefBytes = await input('pine-tv-taiwan-ta14-readout-20261127.json')
  const taRef = JSON.parse(taRefBytes)
  assert.deepEqual([taRef.symbol, taRef.session, taRef.timeframe], [fixture.symbol, fixture.session, '1D'])
  const libraries = [{author: 'TradingView', name: 'RelativeValue', version: 3, source: library},
    {author: 'TradingView', name: 'ta', version: 14, source: taBytes.toString('utf8')}]
  const settings = {libraries, calendars, fullDiagnostic: true, reads: true}
  const report = {capture_sha256: sha(raw), site_sha256: sha(siteBytes), library_sha256: sha(library),
    ta14_sha256: sha(taBytes), ta14_capture_sha256: sha(taRefBytes), cases: []}
  async function program(name) {
    const ref = fixture.programs[name], bytes = await input(ref.file)
    assert.equal(sha(bytes), ref.sha256)
    return bytes.toString('utf8')
  }
  async function replay(page, source, market, rows, bars, titles, nested) {
    const run = await executeChart(page, source, bars, market, false, titles, [], [], 'static', {}, [], settings)
    if (run.status !== 'model') return {status: run.status, message: run.message}
    assert.ok(run.reads.some(([kind, author, name, version]) => kind === 'library' && author === 'TradingView' && name === 'RelativeValue' && version === 3))
    if (nested) assert.ok(run.reads.some(([kind, author, name, version]) =>
      kind === 'library' && author === 'TradingView' && name === 'ta' && version === 14))
    const checks = Object.fromEntries(titles.map((title, i) => [
      title, compareChartSeries(run.plots[title], rows, i, sameNumericValue),
    ]))
    return {status: run.status, totals: totals(Object.values(checks)), checks, reads: run.reads}
  }
  try {
    const symbolInfo = await site.lookupSymbolInfo(fixture.symbol)
    await withPineBrowser(preview, async (page, runtime_sha256) => {
      report.runtime_sha256 = runtime_sha256
      for (const ref of [...fixture.captures, taRef]) {
        const nested = ref === taRef, titles = nested ? taRef.titles : fixture.titles
        const source = nested ? (await input(taRef.program)).toString('utf8') : await program(ref.program)
        if (nested) assert.equal(sha(source), taRef.source_sha256)
        const csv = gunzipSync(await input(ref.file))
        assert.equal(sha(csv), ref.csv_sha256)
        const rows = parseChartExport(csv, titles, {allowExtra: true, includeVolume: false}).filter(row => row.values[1] !== null)
        assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [ref.rows, ref.first, ref.last])
        const bars = rows.map(({bar, values}, i) => {
          assert.equal(values[1], i)
          assert.ok(values[0] > bar.time && Number.isFinite(values[2]))
          return {...bar, closeTime: values[0], volume: values[2]}
        })
        const market = {symbol: fixture.symbol, session: fixture.session, timeframe: ref.timeframe, symbolInfo}
        const local = (await site.loadRange(market, {})).filter(bar => bar.time >= ref.first && bar.time <= ref.last)
        const fields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
        let matching = 0
        while (matching < bars.length && local[matching] && fields.every(field => local[matching][field] === bars[matching][field])) matching++
        const native = await replay(page, source, market, rows, bars, titles, nested)
        const sameSite = matching ? await replay(page, source, market, rows.slice(0, matching), local.slice(0, matching), titles, nested) : {status: 'inputs'}
        const firstDifference = matching < bars.length && {native: bars[matching], site: local[matching] ?? null}
        const result = {program: ref.program, timeframe: ref.timeframe, rows: rows.length, matching, firstDifference, native, site: sameSite}
        if (nested) report.ta14Daily = result
        else report.cases.push(result)
        console.log(ref.program, ref.timeframe, JSON.stringify({native: native.totals ?? native, matching, site: sameSite.totals ?? sameSite}))
        if (ref.program === 'v6' && ref.timeframe === fixture.diagnostic.timeframe) {
          const invalid = await program(fixture.diagnostic.program)
          const err = await executeChart(page, invalid, bars, market, false, [], [], [], 'static', {}, [], settings)
          const first = await executeChart(page, invalid, bars.slice(0, 1), market, false, [], [], [], 'static', {}, [], settings)
          const expected = fixture.diagnostic.message.replace(/^Error on bar 0: /, '')
          const matches = run => run.status === 'diagnostic' && run.prepared === true &&
            (run.message === expected || run.message.includes(fixture.diagnostic.message))
          report.diagnostic = {status: err.status, prepared: err.prepared, message: err.message, native: fixture.diagnostic,
            matchedFirstBarAndMessage: matches(first) && matches(err), matchedNativeStackAndCode:
              [fixture.diagnostic.code, ...fixture.diagnostic.stack].every(part => err.message?.includes(part))}
          console.log('first reset', err.status, err.message)
        }
      }
    })
    await writeFile(output, JSON.stringify(report, null, 2) + '\n')
    assert.equal(report.cases.length, 4)
    assert.equal(report.diagnostic?.matchedFirstBarAndMessage, true)
    for (const c of [...report.cases, report.ta14Daily]) {
      const width = c === report.ta14Daily ? taRef.titles.length : fixture.titles.length
      assert.equal(c.native.status, 'model')
      assert.equal(c.native.totals.compared, c.rows * width)
      assert.equal(c.native.totals.differences, 0)
      if (c.matching) {
        assert.equal(c.site.status, 'model')
        assert.equal(c.site.totals.compared, c.matching * width)
        assert.equal(c.site.totals.differences, 0)
      }
    }
  } finally {
    site.destroy()
  }
}
main().catch(error => {console.error(error); process.exitCode = 1})
