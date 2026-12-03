// node --experimental-strip-types scripts/pine-taiwan-weekly-benchmark.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {clockBars, verified} = require('./pine-taiwan-window-momentum.cjs')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {record, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function exportRows(ref) {
  const rows = await capture({...ref, columns:['Plot','Plot',...ref.columns]})
  return rows.map(({bar,values}) => {
    assert.deepEqual(values.slice(0,2), [null,null])
    return {bar,values:values.slice(2)}
  })
}

function compare(run, rows, columns, excluded) {
  if (run.status !== 'model') return {status:run.status,message:run.message}
  const checks = {}
  for (const [i,name] of columns.entries()) {
    const points = new Map(run.plots[name]?.map(p => [p.time,p.value]))
    for (const {bar,values} of rows) {
      if (excluded.has(bar.time)) continue
      record(checks,name,bar.time,values[i],points.get(bar.time),(a,b)=>a===b)
    }
  }
  return {status:run.status,reads:run.reads,checks,totals:totals(Object.values(checks))}
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-weekly-benchmark-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const clock = JSON.parse(await verified(spec.chartInputs.file,spec.chartInputs.sha256))
  const feed = await siteFeed(JSON.parse(await verified(clock.site.file,clock.site.sha256)))
  try {
    const market = {symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const peer = {symbol:spec.peer,timeframe:spec.peerTimeframe,session:spec.session}
    const [warmup,days,siteDays,siteWeeks,peerInfo,weekRows] = await Promise.all([
      clockBars(clock.warmup),clockBars(clock.clock),feed.loadRange(market,{}),feed.loadRange(peer,{}),
      feed.lookupSymbolInfo(peer.symbol),exportRows(spec.weeklyInputs)])
    await verified(spec.weeklyInputs.program,spec.weeklyInputs.source_sha256)
    const prior = warmup.filter(b => b.time < days[0].time).slice(-5)
    assert.equal(prior.length,5)
    const daily = [...prior,...days]
    const site = siteDays.filter(b => b.time>=prior[0].time && b.time<=days.at(-1).time)
    assert.equal(site.length,daily.length)
    assert.ok(daily.every((b,i) => sameBar(b,site[i]) && !site[i].forming))
    const cutoff = Date.parse(spec.cutoff+'T23:59:59.999+08:00')
    const weekly = weekRows.map(({bar,values:[closeTime,volume]}) => ({...bar,closeTime,volume,forming:closeTime>cutoff}))
    assert.deepEqual(weekly.map(b=>b.time),siteWeeks.map(b=>b.time))
    const differentWeeks = weekly.flatMap((bar,i) => {
      const differing = Object.keys(bar).filter(name=>bar[name]!==siteWeeks[i][name])
      return differing.length ? [{time:bar.time,fields:Object.fromEntries(differing.map(name=>
        [name,{native:bar[name],site:siteWeeks[i][name]}]))}] : []
    })
    const excluded = {native:new Map(),site:new Map()}
    const weekAt = time => weekly.findLastIndex(b=>b.time<=time)
    for (const [i,day] of days.entries()) {
      const current = weekAt(day.time), earlier = weekAt(daily[i].time)
      // The slowest default merge can use the last closed week. Its SMA of
      // close[1] needs four earlier weekly closes. The five-day return also
      // needs the merged previous close from five trading days ago.
      const start = Math.min(current-5,earlier-2)
      assert.ok(start>=0 && day.closeTime<=cutoff)
      const indices = weekly.slice(start,current+1)
      if (indices.some(b=>b.forming)) {
        for (const lane of Object.values(excluded)) lane.set(day.time,'forming ETF week')
      } else if (indices.some((b,j)=>!sameBar(b,siteWeeks[start+j]) || siteWeeks[start+j].forming)) {
        excluded.site.set(day.time,'different ETF weekly input within lookback')
      }
    }
    const report = {fixture,fixture_sha256:sha(bytes),cutoff:spec.cutoff,chartBars:days.length,warmup:prior.length,
      peerWeeks:weekly.length,formingWeeks:weekly.filter(b=>b.forming).map(b=>b.time),differentWeeks,
      exclusions:Object.fromEntries(Object.entries(excluded).map(([lane,byTime])=>[lane,[...byTime]])),cases:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for (const ref of spec.captures) {
        const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
        const rows = await exportRows(ref)
        assert.equal(rows.length,days.length)
        assert.ok(rows.every(({bar,values},i)=>sameOHLC(bar,days[i]) && values[0]===days[i].volume))
        const sample = {version:ref.version,program:ref.program}
        for (const [lane,inputs] of Object.entries({native:weekly,site:siteWeeks})) {
          const feeds = ['W','1W'].map(timeframe=>({...peer,timeframe,bars:inputs,symbolInfo:peerInfo}))
          const run = await executeChart(page,source,lane==='site'?site:daily,market,false,ref.columns,feeds,[],'static',{},[],
            {fullDiagnostic:true,reads:true})
          sample[lane] = compare(run,rows,ref.columns,excluded[lane])
        }
        report.cases.push(sample)
      }
    })
    report.passed = report.cases.length===6 && report.cases.every((row,i)=>['native','site'].every(lane=>
      row[lane].status==='model' && row[lane].totals.compared===(days.length-excluded[lane].size)*spec.captures[i].columns.length &&
      row[lane].totals.compared>0 && row[lane].totals.differences===0))
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,cases:report.cases.map(c=>[c.version,c.native.totals??c.native,c.site.totals??c.site])}))
    if (!report.passed) process.exitCode=1
  } finally { feed.destroy() }
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={exportRows,compare}
