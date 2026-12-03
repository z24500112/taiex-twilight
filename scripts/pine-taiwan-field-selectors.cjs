const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {verified, clockBars} = require('./pine-taiwan-window-momentum.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart, compareChartSeries, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {parseTrades,compareTradeLedger} = require('./pine-taiwan-legacy-stop-limit.cjs')
const {compare} = require('./pine-taiwan-weekly-benchmark.cjs')

function readQuoteStrings(plots, rows) {
  // The original scripts export four base-128 character codes per numeric plot.
  // The length column distinguishes padding from an unrepresentable character.
  const alphabet = '0123456789.,+- %ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz− '
  const formats = ['inherit', 'price', 'percent', 'volume', 'mintick']
  return rows.flatMap(({bar}, i) => {
    if (plots['inherit length'][i].value === null) return []
    const fields = {}
    for (const name of formats) {
      const length = plots[name+' length'][i].value
      assert.ok(Number.isInteger(length) && length >= 0 && length <= 16)
      const codes = [0,4,8,12].flatMap(offset => {
        const value = plots[name+' '+offset][i].value
        assert.ok(Number.isSafeInteger(value) && value >= 0 && value < 128**4)
        return [3,2,1,0].map(position => Math.floor(value / 128**position) % 128)
      })
      assert.ok(codes.slice(0,length).every(code => code >= 1 && code <= alphabet.length))
      assert.ok(codes.slice(length).every(code => code === 0))
      fields[name] = codes.slice(0,length).map(code => alphabet[code-1]).join('')
    }
    return [{time:bar.time, fields}]
  })
}

async function comparePeerVolume(page, ref, siteInputs, feed, market, end) {
  const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
  const sessionRef = siteInputs.captures.find(c => c.symbol === ref.symbol && c.timeframe === market.timeframe)
  const clock = new Map((await capture(sessionRef)).map(r => [r.bar.time, r]))
  const closeIndex = sessionRef.columns.indexOf('TR6_end')
  assert.ok(closeIndex >= 0)
  const exported = await capture(ref)
  const titles = ref.columns.slice(2)
  assert.deepEqual(ref.columns.slice(0,3), ['Plot','Plot','Shares'])
  const rows = exported.filter(r => r.bar.time <= end).map(({bar,values}) => {
    assert.deepEqual(values.slice(0,2),[null,null])
    const session = clock.get(bar.time)
    assert.ok(sameOHLC(bar,session?.bar) && session.values[closeIndex] > bar.time)
    return {bar:{...bar,closeTime:session.values[closeIndex],volume:values[2]},values:values.slice(2)}
  })
  const peerMarket = {...market,symbol:ref.symbol,symbolInfo:await feed.lookupSymbolInfo(ref.symbol)}
  const site = (await feed.loadRange(peerMarket,{})).filter(b => b.time >= rows[0].bar.time && b.time <= end)
  assert.deepEqual(site.map(b => b.time),rows.map(r => r.bar.time))
  assert.ok(site.every(b => !b.forming))
  const excluded = rows.flatMap(({bar},i) => sameBar(bar,site[i]) ? [] : [{time:bar.time,native:bar,site:site[i]}])
  const omit = new Map(excluded.map(row => [row.time,true]))
  const result = {program:ref.program,symbol:ref.symbol,first:rows[0].bar.time,last:end,bars:rows.length,
    siteAPI:ref.siteAPI,afterCutoff:exported.filter(r => r.bar.time > end),excluded}
  for (const [lane,bars] of Object.entries({native:rows.map(r => r.bar),site})) {
    const run = await executeChart(page,source,bars,peerMarket,false,titles)
    result[lane] = compare(run,rows,titles,lane==='site' ? omit : new Map())
    const expected = titles.length*(rows.length-(lane==='site' ? omit.size : 0))
    assert.ok(expected > 0 && result[lane].totals?.compared === expected && result[lane].totals.differences === 0,lane)
  }
  return result
}

async function main() {
  const [preview, destination, family='field-selectors', versionOption] = process.argv.slice(2)
  assert.ok(preview && destination, 'Pass the preview directory and report path')
  assert.ok(['field-selectors','strategy-constants','mixed-oca','volume-format','format-constants','quote-strings'].includes(family))
  assert.ok(!versionOption || versionOption === '--v6')
  const fixture = 'pine-tv-taiwan-'+family+'-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const reference = JSON.parse(await verified(spec.inputReference.file, spec.inputReference.sha256))
  for (const key of ['symbol', 'session', 'timeframe', 'adjustForDividends', 'cutoff', 'timezone']) {
    assert.equal(spec[key], reference[key], key)
  }
  const native = await clockBars(reference.clock)
  const siteInputs = JSON.parse(await verified(reference.site.file,reference.site.sha256))
  const peerReceipt = spec.peer ? JSON.parse(await verified(spec.peer.siteAPI.file,spec.peer.siteAPI.sha256)) : []
  const feed = await siteFeed(siteInputs, reference.instrumentReference, peerReceipt)
  try {
    const market = {symbol: spec.symbol, timeframe: spec.timeframe, session: spec.session, symbolInfo: await feed.lookupSymbolInfo(spec.symbol)}
    const site = (await feed.loadRange(market, {})).filter(b => b.time >= native[0].time && b.time <= native.at(-1).time)
    assert.equal(site.length, native.length)
    native.forEach((bar, i) => assert.ok(sameBar(bar, site[i]) && !site[i].forming))
    const report = {fixture, fixture_sha256: sha(bytes), site: reference.site, cases: []}
    const captures = versionOption ? spec.captures.filter(c=>c.version===6) : spec.captures
    assert.ok(captures.length>0)
    if (versionOption) {
      report.version=6
      report.verificationStart='2021-01-01'
      assert.ok(native[0].time>=Date.parse('2021-01-01T00:00:00+08:00'))
    }
    await withPineBrowser(preview, async (page, hash) => {
      report.runtime_sha256 = hash
      for (const ref of captures) {
        const source = (await verified(ref.program, ref.source_sha256)).toString('utf8')
        const exported = await capture(ref)
        const end = native.at(-1).time
        const rows = exported.filter(r => r.bar.time <= end)
        const first = ['format-constants','quote-strings'].includes(family) ? ref.first : native[0].time
        const offset = native.findIndex(bar => bar.time === first)
        assert.ok(offset >= 0, 'Export must start on an independently verified trading day')
        const nativeWindow = native.slice(offset)
        assert.equal(rows.length, nativeWindow.length)
        // The two pre-existing studies move before or after the active script in different exports.
        const outputColumns = ref.columns.map((title,index) => ({title,index})).filter(c => c.title !== 'Plot')
        const titles = outputColumns.map(c => c.title)
        const empty = ref.columns.flatMap((title,i) => title === 'Plot' ? [i] : [])
        assert.equal(empty.length,2)
        assert.equal(titles[0],'Shares')
        rows.forEach(({bar, values}, i) => {
          assert.ok(sameBar({...bar, volume: values[outputColumns[0].index], closeTime: nativeWindow[i].closeTime}, nativeWindow[i]))
          assert.ok(empty.every(index => values[index] === null))
        })
        let trades
        if (ref.trades) {
          const raw = gunzipSync(await verified(ref.trades.file,ref.trades.packed_sha256))
          assert.equal(sha(raw),ref.trades.csv_sha256)
          trades = parseTrades(raw,'day')
        }
        const result = {version: ref.version, program: ref.program, first: rows[0].bar.time, last: end, bars: rows.length}
        if (ref.mode) {
          result.mode = ref.mode
          result.afterCutoff = exported.filter(r => r.bar.time > end)
          if (ref.earlier) {
            const prior = await capture(ref.earlier)
            assert.deepEqual(prior.filter(r => r.bar.time <= end), rows)
            result.earlierAfterCutoff = prior.filter(r => r.bar.time > end)
          }
        }
        for (const [lane, bars] of Object.entries({native:nativeWindow, site:site.slice(offset)})) {
          const run = await executeChart(page, source, bars, market, !!trades, titles, [], [], 'static', {}, [], {seriesTitles:true, fullDiagnostic:true})
          if (run.status !== 'model') {
            result[lane] = {status: run.status, message: run.message}
            continue
          }
          const checks = Object.fromEntries(outputColumns.map(({title,index}) =>
            [title, compareChartSeries(run.plots[title], rows, index, (a, b) => a === b)]))
          result[lane] = {status: run.status, actualTitles: run.seriesTitles, checks, totals: totals(Object.values(checks)),
            titlesMatch: run.seriesTitles.length === titles.length && titles.every((title, i) => run.seriesTitles[i] === title)}
          if (ref.strings && result[lane].totals.differences === 0) {
            result[lane].strings = readQuoteStrings(run.plots, rows)
            assert.deepEqual(result[lane].strings, ref.strings)
          }
          if (trades) {
            const ledger = compareTradeLedger(run.fills,trades,bars,'day',end)
            result[lane].trades = {count:run.fills.length,checks:ledger,totals:totals(Object.values(ledger))}
          }
        }
        report.cases.push(result)
        console.log(ref.version, result.site.totals ?? result.site)
      }
      if(spec.peer)report.peer = await comparePeerVolume(page,spec.peer,siteInputs,feed,market,native.at(-1).time)
    })
    report.passed = report.cases.every(c => [c.site, c.native].every(lane => lane.titlesMatch && lane.totals.differences === 0 &&
      (!lane.trades || lane.trades.totals.differences === 0)))
    await writeFile(destination, JSON.stringify(report, null, 2) + '\n')
    if (!report.passed) process.exitCode = 1
  } finally { feed.destroy() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
