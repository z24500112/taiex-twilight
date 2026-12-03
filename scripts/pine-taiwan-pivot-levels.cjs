// node --experimental-strip-types scripts/pine-taiwan-pivot-levels.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {marketOf, record, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

function pairedDailyBars(rows, allBars, length) {
  const bars = allBars.filter(bar => bar.time >= rows[0].bar.time && bar.time <= rows.at(-1).bar.time)
  assert.deepEqual(rows.map(row => row.bar.time), bars.map(bar => bar.time))
  const active = rows.length - length
  assert.ok(active >= 0)
  for (const [i, {bar, values}] of rows.entries()) {
    if (i < active) assert.ok(values.every(value => value === null))
    else {
      assert.ok(sameOHLC(bar, bars[i]) && !bars[i].forming, 'Unpaired site OHLC at '+bar.time)
      assert.equal(bars[i].closeTime, values[0])
      assert.equal(bars[i].volume, values[1])
    }
  }
  return bars
}

function exactChecks(run, columns, rows) {
  const checks = {}
  if (run.status === 'model') {
    for (const [j, name] of columns.entries()) {
      const points = new Map(run.plots?.[name]?.map(point => [point.time, point.value]))
      for (const {bar, values} of rows) record(checks, name, bar.time, values[j], points.get(bar.time), (a,b) => a === b)
    }
  }
  return checks
}

function pairedPeerWeeks(active, sample, weeks) {
  const nativeWeeks = new Map()
  for (const {values} of active) {
    for (const mode of ['closed','gapped']) {
      const column = sample.columns.indexOf(mode+'_start')
      assert.ok(column >= 0)
      const [time,closeTime,open,high,low,close,volume,anchor] = values.slice(column,column+8)
      if (time === null) continue
      const quote = {time,closeTime,open,high,low,close,volume,anchor}
      if (nativeWeeks.has(time)) assert.deepEqual(nativeWeeks.get(time),quote)
      nativeWeeks.set(time,quote)
    }
  }
  const observed = [...nativeWeeks.values()].sort((a,b) => a.time-b.time)
  const local = weeks.filter(b => b.time >= observed[0].time && b.time <= observed.at(-1).time)
  assert.deepEqual(local.map(b=>b.time),observed.map(b=>b.time))
  const unpaired = observed.filter((bar,i)=>local[i].forming || !sameBar(bar,local[i]))
  // The snapshot ends in a forming week. Every preceding source week, including
  // the warmup for the first eligible month, must agree on all seven fields.
  assert.deepEqual(unpaired.map(b=>b.time),[local.at(-1).time])
  assert.ok(local.at(-1).forming)
  const complete = observed.slice(0,-1)
  return {complete,unpaired}
}

async function comparePeer(page, feed, market, allBars, peer, sample) {
  const [source, rows] = await Promise.all([input(sample.program), capture(sample)])
  assert.equal(sha(source), sample.source_sha256)
  const days = pairedDailyBars(rows, allBars, peer.chartBars)
  const active = rows.slice(-peer.chartBars)
  const weeks = await feed.loadRange({symbol:peer.symbol,timeframe:peer.timeframe,session:market.session},{})
  const info = await feed.lookupSymbolInfo(peer.symbol)
  const {complete,unpaired} = pairedPeerWeeks(active,sample,weeks)
  const anchors = complete.filter(b=>b.anchor===1)
  assert.ok(anchors.length >= 2)
  // After the second reset has closed, both merged tuples can only depend on
  // complete, paired data. Compare every plot, including missing gaps_on bars.
  const eligible = active.filter(row=>row.bar.time >= anchors[1].closeTime && row.values[0] <= complete.at(-1).closeTime)
  assert.ok(eligible.length)
  const feeds = ['W','1W'].map(timeframe=>({symbol:peer.symbol,timeframe,bars:weeks,symbolInfo:info}))
  const run = await executeChart(page,source.toString('utf8'),days,market,false,sample.columns,feeds,[],'static',{},[],{reads:true})
  const checks = exactChecks(run,sample.columns,eligible)
  return {program:sample.program,status:run.status,message:run.message,reads:run.reads,closedWeeks:complete.length,
    firstWeek:complete[0].time,lastWeek:complete.at(-1).time,unpairedWeeks:unpaired.map(b=>b.time),
    eligibleDays:eligible.length,firstDay:eligible[0].bar.time,lastDay:eligible.at(-1).bar.time,
    beforeWarmup:active.filter(row=>row.bar.time<anchors[1].closeTime).length,
    afterPairedWeeks:active.filter(row=>row.values[0]>complete.at(-1).closeTime).length,
    checks,totals:totals(Object.values(checks))}
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output, 'Pass the preview directory and report path')
  const fixture = 'pine-tv-taiwan-pivot-levels-20261126.json'
  const manifest = await input(fixture)
  const spec = JSON.parse(manifest)
  const siteManifest = await input(spec.site_fixture.file)
  assert.equal(sha(siteManifest), spec.site_fixture.sha256)
  const feed = await siteFeed(JSON.parse(siteManifest))
  const report = {fixture, fixture_sha256: sha(manifest), site_fixture: spec.site_fixture, cases: [], peerCases: [], diagnostics: []}
  try {
    const market = {...marketOf(spec), symbolInfo: await feed.lookupSymbolInfo(spec.symbol)}
    const allBars = await feed.loadRange(market, {})
    await withPineBrowser(preview, async (page, runtime) => {
      report.runtime_sha256 = runtime
      for (const sample of spec.captures) {
        const [source, rows] = await Promise.all([input(sample.program), capture(sample)])
        assert.equal(sha(source), sample.source_sha256)
        const bars = pairedDailyBars(rows,allBars,spec.calc_bars_count)
        const active = rows.slice(-spec.calc_bars_count)
        const run = await executeChart(page, source.toString('utf8'), bars, market, false, sample.columns)
        const checks = exactChecks(run,sample.columns,active)
        const anchors = sample.columns.includes('Anchor') ?
          active.filter(row => row.values[2] === 1).map(row => row.bar.time) : undefined
        report.cases.push({program: sample.program, status: run.status, message: run.message, pairedBars: spec.calc_bars_count,
          anchors, checks, totals: totals(Object.values(checks))})
      }
      for (const sample of spec.peerCaptures) {
        report.peerCases.push(await comparePeer(page,feed,market,allBars,spec.peer,sample))
      }
      for (const sample of spec.diagnostics) {
        const source = await input(sample.program)
        assert.equal(sha(source), sample.source_sha256)
        const run = await executeChart(page, source.toString('utf8'), allBars.slice(-32), market, false, [], [], [], 'static', {}, [],
          {fullDiagnostic: true})
        const phase = run.prepared ? 'runtime' : 'compile'
        const expected = sample.phase === 'compile' ? sample.message :
          sample.code+' · Error on bar '+sample.bar+': '+sample.message+'（第 '+sample.line+' 行）'
        const matched = run.status === 'diagnostic' && phase === sample.phase &&
          (sample.phase === 'runtime' ? run.message === expected :
            run.message?.startsWith('第 '+sample.line+' 行，第 '+sample.column+' 欄：') && run.message.endsWith(expected))
        report.diagnostics.push({program: sample.program, status: run.status, phase, message: run.message, matched})
      }
    })
  } finally { feed.destroy() }
  report.passed = report.cases.length === spec.captures.length && report.cases.every((row,i) =>
    row.status === 'model' && row.totals.compared === spec.calc_bars_count * spec.captures[i].columns.length &&
    row.totals.differences === 0) && report.peerCases.length === spec.peerCaptures.length &&
    report.peerCases.every((row,i)=>row.status==='model' && row.totals.compared===row.eligibleDays*spec.peerCaptures[i].columns.length &&
      row.totals.differences===0) && report.diagnostics.length === spec.diagnostics.length && report.diagnostics.every(row => row.matched)
  await writeFile(output, JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({passed:report.passed,cases:report.cases.map(row=>row.totals),peerCases:report.peerCases.map(row=>row.totals),
    diagnostics:report.diagnostics.map(row=>({matched:row.matched,message:row.message}))}))
  if (!report.passed) process.exitCode = 1
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
module.exports = {exactChecks, pairedDailyBars, pairedPeerWeeks}
