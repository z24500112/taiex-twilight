// node --experimental-strip-types scripts/pine-taiwan-declared-main-period.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture,input,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {verified,clockBars} = require('./pine-taiwan-window-momentum.cjs')
const {weeklyReplayInputs} = require('./pine-taiwan-timeframe-seconds.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser,executeChart,compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-declared-main-period-20261127.json'
  const raw = await input(fixture), spec = JSON.parse(raw)
  const read = async ref=>JSON.parse(await verified(ref.file,ref.sha256))
  const [daily,weekly,calendar] = await Promise.all([spec.dailyReference,spec.weeklyReference,spec.calendar].map(read))
  for(const field of ['symbol','session','timezone','timeframe','adjustForDividends','cutoff']) {
    assert.equal(spec[field],daily[field])
    assert.equal(spec[field],weekly[field])
  }
  const stock=await read(daily.site), feed=await siteFeed(stock,daily.instrumentReference)
  try {
    const market={symbol:spec.symbol,timeframe:'1D',session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const requested={...market,symbol:spec.requestedSymbol,symbolInfo:await feed.lookupSymbolInfo(spec.requestedSymbol)}
    const inputs=await weeklyReplayInputs(daily,weekly,stock,feed,market,{...market,timeframe:'1W'})
    const end=Date.parse(spec.cutoff+'T23:59:59+08:00')
    const first=spec.captures[0].first
    const warmup=inputs.nativeWeeks.findLast(b=>b.closeTime<first).time
    const inRange=b=>b.time>=warmup && b.closeTime<=end
    const earlier=(await clockBars(daily.warmup)).filter(b=>b.time<inputs.nativeDays[0].time)
    const days=[...earlier,...inputs.nativeDays].filter(inRange)
    // The prior weekly export and the site snapshot were both taken on Thursday.
    // Keep that week's as-of OHLCV and its actual scheduled close on Friday.
    const weekInRange=b=>b.time>=warmup && b.time<=days.at(-1).time
    const weeks=inputs.nativeWeeks.filter(weekInRange).map(b=>({...b,forming:b.closeTime>end}))
    const localDays=inputs.siteDays.filter(inRange), localWeeks=inputs.siteWeeks.filter(weekInRange)
    const localRequested=(await feed.loadRange(requested,{})).filter(inRange)
    for(const [a,b] of [[days,localDays],[days,localRequested]]) {
      assert.ok(a.length && a.length===b.length)
      assert.ok(a.every((bar,i)=>sameBar(bar,b[i]) && !b[i].forming))
    }
    assert.equal(weeks.length,localWeeks.length)
    assert.ok(weeks.every((b,i)=>sameBar(b,localWeeks[i])&&b.forming===localWeeks[i].forming))
    assert.ok(weeks.filter(b=>!b.forming).every(b=>sameBar(b,inputs.exportedWeeks.get(b.time))))
    const formingWeeks=weeks.filter(b=>b.forming)
    assert.equal(formingWeeks.length,1)
    const calendars=Object.groupBy(calendar,b=>b.date.slice(0,4))
    const report={fixture,fixture_sha256:sha(raw),site:daily.site,calendar:spec.calendar,first,last:days.at(-1).time,
      days:days.length,weeks:weeks.length,warmup,formingWeeks,cutoff:spec.cutoff,cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const ref of spec.captures) {
        const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const exported=await capture(ref),rows=exported.filter(r=>r.bar.time<=report.last)
        const chartRows=days.filter(b=>b.time>=first)
        assert.equal(rows.length,chartRows.length)
        assert.ok(chartRows.every((b,i)=>sameOHLC(b,rows[i].bar)))
        const columns=ref.columns.slice(1)
        const sample={gaps:ref.gaps,source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,
          rows:rows.length,excluded:exported.slice(rows.length).map(r=>r.bar.time)}
        for(const [lane,chart,weeklyBars,requestedBars] of [
          ['site',localDays,localWeeks,localRequested],['native',days,weeks,days],
        ]) {
          const feeds=[{...market,timeframe:'1W',bars:weeklyBars},{...requested,bars:requestedBars}]
          const result=await executeChart(page,code,chart,market,false,columns,feeds,[],'static',{},[],{reads:true,fullDiagnostic:true,calendars})
          const outcome=sample[lane]={status:result.status,reads:result.reads}
          if(result.status==='model') {
            outcome.checks={}
            for(const [i,name] of columns.entries()) {
              const points=new Map(result.plots[name]?.map(p=>[p.time,p]))
              outcome.checks[name]=compareChartSeries(rows.map(r=>points.get(r.bar.time)),rows,i+1,(a,b)=>a===b)
            }
            outcome.totals=totals(Object.values(outcome.checks))
          } else outcome.message=result.message
        }
        report.cases.push(sample)
      }
      for(const ref of spec.diagnostics) {
        const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const r=await executeChart(page,code,localDays.slice(-2),market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
        report.diagnostics.push({version:ref.version,source_sha256:ref.source_sha256,expected,status:r.status,
          prepared:r.prepared,message:r.message??null,matched:r.status==='diagnostic'&&!r.prepared&&r.message===expected})
      }
    })
    report.passed=report.cases.length===2&&report.cases.every(c=>[c.native,c.site].every(lane=>
      lane.status==='model'&&lane.totals.compared===c.rows*8&&lane.totals.differences===0))&&
      report.diagnostics.length===5&&report.diagnostics.every(d=>d.matched)
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(c=>c.site.totals??c.site),diagnostics:report.diagnostics,passed:report.passed}))
    if(!report.passed)process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
