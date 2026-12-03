const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {clockBars,verified} = require('./pine-taiwan-window-momentum.cjs')
const {input,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {exportRows,compare} = require('./pine-taiwan-weekly-benchmark.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar} = require('./pine-taiwan-earnings.cjs')
const {executeChart,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-twenty-week-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  assert.deepEqual(spec.captures.map(ref=>ref.version),[1,2,3,4,5,6])
  const inputs = JSON.parse(await verified(spec.inputReference.file,spec.inputReference.sha256))
  for (const key of ['symbol','session','timeframe','adjustForDividends','cutoff','timezone']) assert.equal(spec[key],inputs[key])
  const stock = JSON.parse(await verified(inputs.site.file,inputs.site.sha256))
  const feed = await siteFeed(stock,inputs.instrumentReference)
  try {
    const market = {symbol:spec.symbol,session:spec.session,timeframe:spec.timeframe,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const requested = {symbol:spec.requestedSymbol,session:spec.session,timeframe:spec.requestedTimeframe,symbolInfo:await feed.lookupSymbolInfo(spec.requestedSymbol)}
    const archived = stock.captures.find(c=>c.symbol===spec.symbol && c.timeframe===spec.requestedTimeframe)
    const [clock,oldWeeks,exportedWeeks,localDays,localWeeks] = await Promise.all([
      clockBars(inputs.clock),clockBars({capture:archived,end:'TR6_end',volume:'TR6_volume'}),exportRows(spec.weeklyInputs),
      feed.loadRange(market,{}),feed.loadRange(requested,{})])
    await verified(spec.weeklyInputs.program,spec.weeklyInputs.source_sha256)
    const first = Math.min(...spec.captures.flatMap(ref=>[ref.first,ref.replay.first]))
    const days = clock.filter(b=>b.time>=first), end = days.at(-1).time
    const site = localDays.filter(b=>b.time>=first && b.time<=end)
    assert.equal(days.length,site.length)
    assert.ok(days.every((b,i)=>sameBar(b,site[i]) && !site[i].forming))
    const cutoff = Date.parse(spec.cutoff+'T23:59:59.999+08:00')
    // Load twenty preceding weeks even for versions that merge the previous
    // completed week into the first day in the chart export.
    const startWeek = oldWeeks.filter(b=>b.time<days[0].time).at(-21).time
    const pinnedWeeks = oldWeeks.filter(b=>b.time>=startWeek && b.time<=end)
    const independent = localWeeks.filter(b=>b.time>=startWeek && b.time<=end)
    const fresh = exportedWeeks.filter(r=>r.bar.time>=startWeek && r.bar.time<=end).map(({bar,values})=>{
      const [time,closeTime,open,high,low,close,volume] = values
      const requestedBar = {time,closeTime,open,high,low,close,volume,forming:closeTime>cutoff}
      assert.ok(sameOHLC(requestedBar,bar))
      return requestedBar
    })
    assert.deepEqual(fresh.map(b=>b.time),pinnedWeeks.map(b=>b.time))
    assert.deepEqual(fresh.map(b=>b.time),independent.map(b=>b.time))
    const weeks = pinnedWeeks.map((b,i)=>{
      assert.ok(sameBar(b,independent[i]),'Site input at '+b.time)
      const forming = b.closeTime>cutoff
      assert.equal(independent[i].forming,forming)
      if (!forming) assert.ok(sameBar(b,fresh[i]),'Native weekly input at '+b.time)
      return {...b,forming}
    })
    const weekIndex = new Map(weeks.map((b,i)=>[b.time,i]))
    const report = {fixture,fixture_sha256:sha(bytes),site:inputs.site,cutoff:spec.cutoff,first,last:end,
      days:days.length,weeks:weeks.length,firstWeek:startWeek,
      forming:weeks.flatMap((bar,i)=>bar.forming?[{atCutoff:bar,atCapture:fresh[i]}]:[]),cases:[]}
    await verified(spec.replayInputs.program,spec.replayInputs.source_sha256)
    const replayInputs = await exportRows(spec.replayInputs)
    assert.equal(replayInputs.length,days.length)
    report.replayInputDifferences = replayInputs.flatMap(({bar,values},i)=>{
      const [shares,time,open,high,low,close,volume] = values
      assert.ok(sameOHLC(bar,days[i]) && shares===site[i].volume)
      const atCutoff = independent[weekIndex.get(time)]
      assert.ok(atCutoff)
      const replay = {time,open,high,low,close,volume}
      if (sameBar({...replay,closeTime:atCutoff.closeTime},atCutoff)) return []
      assert.ok(atCutoff.forming,'A closed weekly input changed in Bar Replay')
      return [{day:bar.time,replay,atCutoff}]
    })
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of spec.captures) {
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        for (const [mode,receipt] of [['chart',ref],['replay',ref.replay]]) {
          const exported=await exportRows(receipt),rows=exported.filter(r=>r.bar.time<=end)
          const chartStart=days.findIndex(b=>b.time===receipt.first)
          assert.ok(chartStart>=0 && rows.length===days.length-chartStart)
          const excluded=new Map()
          for (const [i,{bar,values}] of rows.entries()) {
            const day=days[chartStart+i]
            assert.ok(sameOHLC(bar,day) && values[0]===day.volume)
            const week=weekIndex.get(values[1])
            assert.ok(Number.isInteger(week) && week>=19)
            if (weeks[week].forming) excluded.set(bar.time,{week:values[1],nativeClose:values[2],atCutoff:weeks[week].close})
            else assert.equal(values[2],weeks[week].close)
          }
          const sample = {version:ref.version,program:ref.program,mode,first:receipt.first,last:end,bars:rows.length,
            excluded:[...excluded].map(([day,detail])=>({day,...detail})),afterCutoff:exported.filter(r=>r.bar.time>end)}
          for(const [lane,chart,history] of [['native',days,weeks],['site',site,independent]]) {
            const feeds=['1W','W'].map(timeframe=>({...requested,timeframe,bars:history}))
            const run=await executeChart(page,source,chart.slice(chartStart),market,false,ref.columns,feeds,[],'static',{},[],{reads:true,fullDiagnostic:true})
            sample[lane]=compare(run,rows,ref.columns,excluded)
          }
          report.cases.push(sample)
          console.log(ref.version,mode,sample.site.totals??sample.site)
        }
      }
    })
    report.passed=report.cases.length===12 && report.cases.every(c=>[c.native,c.site].every(r=>r.status==='model' &&
      r.totals.compared===(c.bars-c.excluded.length)*spec.captures.find(ref=>ref.version===c.version).columns.length &&
      r.totals.compared>0 && r.totals.differences===0))
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    if(!report.passed)process.exitCode=1
  } finally { feed.destroy() }
}
main().catch(error=>{console.error(error);process.exitCode=1})
