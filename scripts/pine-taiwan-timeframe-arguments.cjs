// node --experimental-strip-types scripts/pine-taiwan-timeframe-arguments.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {clockBars, verified} = require('./pine-taiwan-window-momentum.cjs')
const {capture, input, sha, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {compareChartSeries, executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const fixture = 'pine-tv-taiwan-timeframe-arguments-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const daily = JSON.parse(await verified(spec.dailyReference.file,spec.dailyReference.sha256))
  for (const key of ['symbol','timeframe','session','timezone','cutoff','adjustForDividends']) assert.equal(spec[key],daily[key])
  const stock = JSON.parse(await verified(daily.site.file,daily.site.sha256))
  const feed = await siteFeed(stock,daily.instrumentReference)
  try {
    const market = {symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const [native,local] = await Promise.all([clockBars(daily.clock),feed.loadRange(market,{})])
    const report = {fixture,fixture_sha256:sha(bytes),site:daily.site,cutoff:spec.cutoff,cases:[],diagnostics:[],compileDiagnostics:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256 = hash
      for (const ref of spec.captures) {
        const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
        const full = await capture({...ref,columns:['Plot',...ref.columns]})
        const active = full.filter(r=>r.values.at(-1)!==null).map(({bar,values})=>({bar,values:values.slice(1)}))
        const rows = active.filter(r=>r.bar.time<=native.at(-1).time)
        assert.equal(active.length,12)
        assert.equal(rows.length,11)
        const first = rows[0].bar.time, last = rows.at(-1).bar.time
        const days = native.filter(b=>b.time>=first && b.time<=last)
        const site = local.filter(b=>b.time>=first && b.time<=last)
        assert.equal(days.length,rows.length)
        assert.equal(site.length,rows.length)
        assert.ok(rows.every(({bar,values},i)=>sameOHLC(bar,days[i]) && values.at(-1)===days[i].volume &&
          !site[i].forming && sameBar(days[i],site[i])))
        const result = {kind:ref.kind,version:ref.version,source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,
          first,last,bars:rows.length,afterCutoff:active.slice(rows.length)}
        for (const [lane,chart] of [['native',days],['site',site]]) {
          const run = await executeChart(page,source,chart,market,false,ref.columns,[],[],'static',{},[],{fullDiagnostic:true})
          result[lane] = {status:run.status}
          if (run.status!=='model') result[lane].message=run.message
          else {
            const checks=Object.fromEntries(ref.columns.map((name,i)=>[name,compareChartSeries(run.plots[name],rows,i,(a,b)=>a===b)]))
            result[lane]={status:run.status,checks,totals:totals(Object.values(checks))}
          }
        }
        report.cases.push(result)
        if (ref.kind!=='mixed') continue
        for (const diag of spec.diagnostics.filter(d=>d.version===ref.version)) {
          const original=(await verified(diag.program,diag.source_sha256)).toString('utf8')
          const nativeText=diag.body.match(/^(Error on bar (\d+): .+) at #main\(\):(\d+)$/)
          assert.ok(nativeText)
          const [,message,bar,line]=nativeText, code=diag.title.split(': ')[1]
          const execute=chart=>executeChart(page,original,chart,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
          const before=Number(bar)>0?await execute(site.slice(0,Number(bar))):null
          const at=await execute(site.slice(0,Number(bar)+1))
          const entire=await execute(site)
          const matches=r=>r.prepared && r.status==='diagnostic' && r.message===code+' · '+message+'（第 '+line+' 行）'
          report.diagnostics.push({version:diag.version,kind:diag.kind,source_sha256:diag.source_sha256,
            title:diag.title,body:diag.body,time:site[Number(bar)].time,precedingStatus:before?.status??null,
            actual:entire.message??entire.status,matched:(!before||before.status==='model') && matches(at) && matches(entire)})
        }
        for(const diag of spec.compileDiagnostics.filter(d=>d.version===ref.version)){
          const original=(await verified(diag.program,diag.source_sha256)).toString('utf8')
          const run=await executeChart(page,original,site,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
          const text='第 '+diag.line+' 行，第 '+diag.column+' 欄：'+diag.message
          report.compileDiagnostics.push({version:diag.version,source_sha256:diag.source_sha256,actual:run.message??run.status,
            prepared:run.prepared,matched:run.status==='diagnostic' && !run.prepared && run.message===text})
        }
      }
    })
    report.passed=report.cases.length===6 && report.cases.every((r,i)=>[r.native,r.site].every(l=>
      l.status==='model' && l.totals.compared===r.bars*spec.captures[i].columns.length && l.totals.differences===0)) &&
      report.diagnostics.length===6 && report.diagnostics.every(d=>d.matched) &&
      report.compileDiagnostics.length===2 && report.compileDiagnostics.every(d=>d.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(report.cases.map(r=>[r.version,r.kind,r.site.totals??r.site]),report.diagnostics.map(d=>[d.kind,d.actual,d.matched]),report.compileDiagnostics)
    if (!report.passed) process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
