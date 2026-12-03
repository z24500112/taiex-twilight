// node --experimental-strip-types scripts/pine-taiwan-timeframe-seconds.cjs <preview> <report> [calendar-transitions]
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {clockBars, verified} = require('./pine-taiwan-window-momentum.cjs')
const {capture, input, sha, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {exportRows} = require('./pine-taiwan-weekly-benchmark.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {compareChartSeries, executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function weeklyReplayInputs(daily,weekly,stock,feed,market,requested) {
  const weekCapture=stock.captures.find(c=>c.symbol===market.symbol&&c.timeframe==='1W')
  await verified(weekly.weeklyInputs.program,weekly.weeklyInputs.source_sha256)
  const [nativeDays,nativeWeeks,siteDays,siteWeeks,exported]=await Promise.all([
    clockBars(daily.clock),clockBars({capture:weekCapture,end:'TR6_end',volume:'TR6_volume'}),
    feed.loadRange(market,{}),feed.loadRange(requested,{}),exportRows(weekly.weeklyInputs),
  ])
  const exportedWeeks=new Map(exported.map(({bar,values})=>{
    const [time,closeTime,open,high,low,close,volume]=values
    const week={time,closeTime,open,high,low,close,volume}
    assert.ok(sameOHLC(week,bar))
    return [time,week]
  }))
  return {nativeDays,nativeWeeks,siteDays,siteWeeks,exportedWeeks}
}

async function main() {
  const [preview, output, suite='timeframe-seconds'] = process.argv.slice(2)
  assert.ok(preview && output && ['timeframe-seconds','calendar-transitions'].includes(suite))
  const fixture = 'pine-tv-taiwan-'+suite+'-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const daily = JSON.parse(await verified(spec.dailyReference.file, spec.dailyReference.sha256))
  const weekly = JSON.parse(await verified(spec.weeklyReference.file, spec.weeklyReference.sha256))
  for (const key of ['symbol','timeframe','session','cutoff','timezone','adjustForDividends'])
    assert.ok(spec[key] === daily[key] && spec[key] === weekly[key], key)
  const stock = JSON.parse(await verified(daily.site.file, daily.site.sha256))
  const feed = await siteFeed(stock, daily.instrumentReference)
  try {
    const market = {symbol:spec.symbol, timeframe:spec.timeframe, session:spec.session, symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const {nativeDays,nativeWeeks,siteDays,siteWeeks,exportedWeeks}=await weeklyReplayInputs(
      daily,weekly,stock,feed,market,{...market,timeframe:'1W'})
    const cutoff = Date.parse(spec.cutoff+'T23:59:59.999+08:00')
    const end = nativeDays.at(-1).time
    const report = {fixture, fixture_sha256:sha(bytes), site:daily.site, cutoff:spec.cutoff, cases:[]}
    await withPineBrowser(preview, async (page, runtime) => {
      report.runtime_sha256 = runtime
      for (const ref of spec.captures) {
        const source = (await verified(ref.program, ref.source_sha256)).toString('utf8')
        const raw = await capture({...ref,columns:['Plot',...ref.columns]})
        const rows = raw.filter(r => r.values[1] !== null).map(({bar,values}) => ({bar,values:values.slice(1)}))
        assert.equal(rows.length, ref.chartBars??88)
        const expected = rows.filter(r => r.bar.time <= end)
        const first = expected[0].bar.time
        const days = nativeDays.filter(b => b.time >= first && b.time <= end)
        const site = siteDays.filter(b => b.time >= first && b.time <= end)
        assert.ok(days.length === expected.length && days.length === site.length && days.length > 0)
        days.forEach((b,i) => {
          assert.ok(sameOHLC(b,expected[i].bar) && b.volume === expected[i].values.at(-1))
          assert.ok(sameBar(b,site[i]) && !site[i].forming && b.closeTime <= cutoff)
        })
        // The transition scripts request weekly history before the chart begins.
        // Their first daily value uses a completed preceding week.
        const startWeek = ref.requestedWeeks
          ? nativeWeeks.filter(b=>b.time<=end).at(-ref.requestedWeeks).time
          : nativeWeeks.findLast(b=>b.time<first).time
        const weeks = nativeWeeks.filter(b => b.time >= startWeek && b.time <= end).map(b => ({...b,forming:b.closeTime>cutoff}))
        const localWeeks = siteWeeks.filter(b => b.time >= startWeek && b.time <= end)
        assert.equal(weeks.length,localWeeks.length)
        assert.ok(weeks.every((b,i) => sameBar(b,localWeeks[i]) && b.forming === localWeeks[i].forming))
        const closedWeeks = weeks.filter(b=>!b.forming)
        assert.ok(closedWeeks.every(b=>sameBar(b,exportedWeeks.get(b.time))))
        const result = {version:ref.version, source_sha256:ref.source_sha256, csv_sha256:ref.csv_sha256, first, last:end,
          bars:days.length, weeklyBars:weeks.length, independentlyExportedClosedWeeks:closedWeeks.length}
        if(suite==='timeframe-seconds') result.distinctSeconds=new Set(expected.map(r=>r.values[0])).size
        else {
          assert.equal(weeks.length,ref.requestedWeeks)
          result.positiveBars=Object.fromEntries(ref.columns.filter(name=>name.endsWith('start')).map(name=>
            [name,expected.filter(r=>r.values[ref.columns.indexOf(name)]===1).map(r=>r.bar.time)]))
        }
        result.afterCutoff=rows.filter(r=>r.bar.time>end)
        for (const [lane, chart, history] of [['native',days,weeks],['site',site,localWeeks]]) {
          const feeds = ['W','1W'].map(timeframe=>({...market,timeframe,bars:history}))
          const run = await executeChart(page,source,chart,market,false,ref.columns,feeds,[],'static',{},[],{reads:true,fullDiagnostic:true})
          result[lane] = {status:run.status, reads:run.reads}
          if (run.status !== 'model') result[lane].message = run.message
          else {
            assert.ok(run.reads.some(([kind,symbol,frame])=>kind==='bars' && symbol===market.symbol && ['W','1W'].includes(frame)))
            const checks = Object.fromEntries(ref.columns.map((name,i)=>[name,compareChartSeries(run.plots[name],expected,i,(a,b)=>a===b)]))
            result[lane] = {...result[lane],checks,totals:totals(Object.values(checks))}
          }
        }
        report.cases.push(result)
        console.log(ref.version,result.site.totals??result.site)
      }
    })
    report.passed = report.cases.length === (suite==='timeframe-seconds'?2:4) && report.cases.every((c,i)=>[c.site,c.native].every(lane=>
      lane.status==='model' && lane.totals.compared===c.bars*spec.captures[i].columns.length && lane.totals.differences===0))
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    if(!report.passed) process.exitCode=1
  } finally { feed.destroy() }
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={weeklyReplayInputs}
