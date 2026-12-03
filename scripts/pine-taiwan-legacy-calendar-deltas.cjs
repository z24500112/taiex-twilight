// node --experimental-strip-types scripts/pine-taiwan-legacy-calendar-deltas.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {input,sha,capture,sameOHLC}=require('./pine-taiwan-price-sources.cjs')
const {verified}=require('./pine-taiwan-window-momentum.cjs')
const {weeklyReplayInputs}=require('./pine-taiwan-timeframe-seconds.cjs')
const {siteFeed}=require('./pine-taiwan-true-range.cjs')
const {sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {executeChart,withPineBrowser,compareChartSeries}=require('../web/tests/browser/pine-test-browser.cjs')

async function main(){
  const [preview,destination]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const fixture='pine-tv-taiwan-legacy-calendar-deltas-20261127.json'
  const raw=await input(fixture),spec=JSON.parse(raw)
  const read=async ref=>JSON.parse(await verified(ref.file,ref.sha256))
  const [daily,weekly,calendar]=await Promise.all([spec.dailyReference,spec.weeklyReference,spec.calendar].map(read))
  for(const key of ['symbol','session','timeframe','adjustForDividends','timezone','cutoff']){
    assert.equal(spec[key],daily[key])
    assert.equal(spec[key],weekly[key])
  }
  const stock=await read(daily.site),feed=await siteFeed(stock,daily.instrumentReference)
  try{
    const market={symbol:spec.symbol,timeframe:'1D',session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const requested={symbol:spec.requestedSymbol,timeframe:'1W',session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.requestedSymbol)}
    const {nativeDays,siteDays,nativeWeeks,siteWeeks,exportedWeeks}=await weeklyReplayInputs(daily,weekly,stock,feed,market,requested)
    const cutoff=Date.parse(spec.compareThrough+'T23:59:59.999+08:00')
    const first=spec.captures[0].first
    const days=nativeDays.filter(b=>b.time>=first&&b.closeTime<=cutoff)
    const localDays=siteDays.filter(b=>b.time>=first&&b.closeTime<=cutoff)
    // v3/v4 carry the previous completed week on the first chart bar.
    const warmup=nativeWeeks.filter(b=>b.closeTime<first).at(-1).time
    const inWeeks=b=>b.time>=warmup&&b.closeTime<=cutoff
    const weeks=nativeWeeks.filter(inWeeks),localWeeks=siteWeeks.filter(inWeeks)
    assert.ok(days.length&&weeks.length&&days.length===localDays.length&&weeks.length===localWeeks.length)
    assert.ok(days.every((b,i)=>sameBar(b,localDays[i])&&!localDays[i].forming))
    assert.ok(weeks.every((b,i)=>sameBar(b,localWeeks[i])&&!localWeeks[i].forming&&sameBar(b,exportedWeeks.get(b.time))))
    const calendarYears=Object.groupBy(calendar,c=>c.date.slice(0,4))
    const report={fixture,fixture_sha256:sha(raw),site:daily.site,calendar:spec.calendar,compareThrough:spec.compareThrough,
      first,last:days.at(-1).time,days:days.length,weeks:weeks.length,firstWeek:warmup,lastWeek:weeks.at(-1).time,cases:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const ref of spec.captures){
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const all=await capture(ref),expected=all.filter(r=>r.bar.time<=report.last)
        assert.equal(expected.length,days.length)
        assert.ok(days.every((b,i)=>sameOHLC(b,expected[i].bar)&&b.volume===expected[i].values.at(-1)))
        const columns=ref.columns.slice(1),sample={id:ref.id,version:ref.version,source_sha256:ref.source_sha256,
          csv_sha256:ref.csv_sha256,excluded:all.filter(r=>r.bar.time>report.last).map(r=>({time:r.bar.time,
            reason:r.bar.time>Date.parse(spec.cutoff+'T23:59:59.999+08:00')?'afterSiteCutoff':'weekNotClosedAtSiteCutoff'}))}
        for(const [lane,chart,history] of [['native',days,weeks],['site',localDays,localWeeks]]){
          const feeds=['W','1W'].map(timeframe=>({...requested,timeframe,bars:history}))
          const run=await executeChart(page,source,chart,market,false,columns,feeds,[],'static',{},[],{
            calendars:calendarYears,reads:true,fullDiagnostic:true})
          const result=sample[lane]={status:run.status,reads:run.reads}
          if(run.status==='model'){
            assert.ok(run.reads.some(([kind,symbol,frame])=>kind==='bars'&&symbol===requested.symbol&&['W','1W'].includes(frame)))
            result.checks=Object.fromEntries(columns.map((name,i)=>[name,compareChartSeries(run.plots[name],expected,i+1,(a,b)=>a===b)]))
            result.totals=totals(Object.values(result.checks))
          }else result.message=run.message
        }
        console.log(ref.id,sample.site.totals??sample.site.message)
        report.cases.push(sample)
      }
    })
    report.passed=report.cases.length===5&&report.cases.every(c=>[c.site,c.native].every(r=>
      r.status==='model'&&r.totals.compared===8*days.length&&r.totals.differences===0))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
