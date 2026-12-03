// node --experimental-strip-types scripts/pine-taiwan-legacy-merge-options.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {marketOf, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {exactChecks, pairedDailyBars, pairedPeerWeeks} = require('./pine-taiwan-pivot-levels.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function pinned(ref) {
  const bytes = await input(ref.file)
  assert.equal(sha(bytes), ref.sha256, ref.file)
  return JSON.parse(bytes)
}

function original(sample) {
  const source = sample.sourceLines.join('\n')
  assert.equal(sha(source), sample.source_sha256)
  return source
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-legacy-merge-options-20261126.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const [refs,site,native] = await Promise.all([pinned(spec.clock_fixture),pinned(spec.site_fixture),capture(spec.capture)])
  const feed = await siteFeed(site)
  const report = {fixture,fixture_sha256:sha(bytes),diagnostics:[]}
  try {
    const market = {...marketOf(refs),symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const clockRef = refs.peerCaptures[0]
    const [bars,weeks,info,clock] = await Promise.all([feed.loadRange(market,{}),
      feed.loadRange({symbol:spec.peer,timeframe:'1W',session:market.session},{}), feed.lookupSymbolInfo(spec.peer), capture(clockRef)])
    const days = pairedDailyBars(clock,bars,refs.peer.chartBars)
    const {complete,unpaired} = pairedPeerWeeks(clock.slice(-refs.peer.chartBars),clockRef,weeks)
    // The previous and current weeks must both match. gaps_off can carry a
    // previous value until the current week's last trading day.
    const period = days.filter(b=>b.time>=complete[1].time && b.closeTime<=complete.at(-1).closeTime)
    const eligible = native.filter(row=>row.bar.time>=period[0].time && row.bar.time<=period.at(-1).time)
    assert.deepEqual(eligible.map(row=>row.bar.time),period.map(bar=>bar.time))
    for (const [i,{bar,values}] of eligible.entries()) {
      assert.ok(sameOHLC(bar,period[i]) && !period[i].forming)
      assert.equal(values[0],period[i].volume)
    }
    const feeds = ['W','1W'].map(timeframe=>({symbol:spec.peer,timeframe,bars:weeks,symbolInfo:info}))
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      const run = await executeChart(page,original(spec.capture),days,market,false,spec.capture.columns,feeds,[],'static',{},[],{reads:true})
      const checks = exactChecks(run,spec.capture.columns,eligible)
      report.v3 = {status:run.status,message:run.message,reads:run.reads,closedWeeks:complete.length,unpairedWeeks:unpaired.map(b=>b.time),
        firstDay:period[0].time,lastDay:period.at(-1).time,eligibleDays:period.length,checks,totals:totals(Object.values(checks))}
      for (const sample of spec.diagnostics) {
        const result = await executeChart(page,original(sample),period.slice(-1),market,false,[],[],[],'static',{},[],
          {reads:true,fullDiagnostic:true})
        const expected = '第 '+sample.line+' 行，第 '+sample.column+' 欄：Pine Script v'+sample.version+
          ' Error at @L'+sample.line+':C'+(sample.column-1)+': '+sample.message
        const matched = result.status==='diagnostic' && !result.prepared && result.reads?.length===0 &&
          result.message===expected
        report.diagnostics.push({source_sha256:sample.source_sha256,status:result.status,prepared:result.prepared,reads:result.reads,
          message:result.message,matched})
      }
    })
    report.passed = report.diagnostics.every(row=>row.matched) && report.v3.status==='model' && report.v3.totals.differences===0 &&
      report.v3.totals.compared===period.length*spec.capture.columns.length
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,values:report.v3.totals,days:period.length,
      diagnosticMatches:report.diagnostics.filter(row=>row.matched).length}))
    if(!report.passed)process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
