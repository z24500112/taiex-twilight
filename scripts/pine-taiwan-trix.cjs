// Replay the same bounded source history in the stock page's engine, including its first valid EMA.
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {clockBars,verified} = require('./pine-taiwan-window-momentum.cjs')
const {input,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {exportRows} = require('./pine-taiwan-weekly-benchmark.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart,compareChartSeries,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function main(){
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview && output)
  const fixture='pine-tv-taiwan-trix-20261127.json', bytes=await input(fixture), spec=JSON.parse(bytes)
  const inputs=JSON.parse(await verified(spec.inputReference.file,spec.inputReference.sha256))
  for(const k of ['symbol','session','timezone','timeframe','cutoff','adjustForDividends'])assert.equal(spec[k],inputs[k])
  const feed=await siteFeed(JSON.parse(await verified(inputs.site.file,inputs.site.sha256)),inputs.instrumentReference)
  try{
    const market={symbol:spec.symbol,session:spec.session,timeframe:spec.timeframe,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const clock=await clockBars(inputs.clock), earlier=await clockBars(inputs.warmup)
    assert.equal(clock[0].time,spec.sourceStart)
    const prior=earlier.filter(b=>b.time<spec.sourceStart).slice(-inputs.warmup.count)
    assert.equal(prior.length,inputs.warmup.count)
    const native=[...prior,...clock]
    const site=(await feed.loadRange(market,{})).filter(b=>b.time>=native[0].time && b.time<=native.at(-1).time)
    assert.equal(site.length,native.length)
    assert.ok(site.every((bar,i)=>sameBar(bar,native[i])&&!bar.forming))
    const report={fixture,fixture_sha256:sha(bytes),inputReference:spec.inputReference,cutoff:spec.cutoff,firstInput:native[0].time,
      firstSource:spec.sourceStart,last:clock.at(-1).time,inputBars:site.length,cases:[],components:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of [...spec.captures,...spec.components]){
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const all=await exportRows(ref), rows=all.filter(r=>r.bar.time<=report.last)
        const days=clock.filter(b=>b.time>=ref.first)
        assert.equal(rows.length,days.length)
        assert.ok(rows.every(({bar,values},i)=>sameOHLC(bar,days[i])&&days[i].volume===values[0]))
        const sample={version:ref.version,program:ref.program,first:days[0].time,bars:days.length,afterCutoff:all.slice(rows.length)}
        for(const [lane,bars] of Object.entries({native,site})){
          const run=await executeChart(page,source,bars,market,false,ref.columns,[],[],'static',{},[],{fullDiagnostic:true})
          if(run.status!=='model'){sample[lane]={status:run.status,message:run.message};continue}
          const checks={}
          for(const [i,name] of ref.columns.entries()){
            const points=new Map(run.plots[name]?.map(p=>[p.time,p]))
            checks[name]=compareChartSeries(rows.map(r=>points.get(r.bar.time)),rows,i,(a,b)=>a===b)
          }
          sample[lane]={status:run.status,checks,totals:totals(Object.values(checks))}
        }
        if(spec.components.includes(ref)){
          report.components.push(sample)
          continue
        }
        report.cases.push(sample)
        const invalid=spec.diagnostics.find(d=>d.version===ref.version)
        const diagnosticSource=(await verified(invalid.program,invalid.source_sha256)).toString('utf8')
        const diag=await executeChart(page,diagnosticSource,site,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const expected='第 '+invalid.line+' 行，第 '+invalid.column+' 欄：'+invalid.message
        report.diagnostics.push({version:ref.version,program:invalid.program,status:diag.status,prepared:diag.prepared,message:diag.message,
          matched:diag.status==='diagnostic'&&diag.prepared===false&&diag.message===expected})
        console.log(JSON.stringify({version:ref.version,site:sample.site.totals??sample.site,diagnostic:report.diagnostics.at(-1)}))
      }
    })
    report.passed=report.cases.length===6 && report.components.length===3 && [...report.cases,...report.components].every(c=>{
      const ref=[...spec.captures,...spec.components].find(ref=>ref.program===c.program)
      return ['site','native'].every(k=>c[k].status==='model' && c[k].totals.compared===c.bars*ref.columns.length && c[k].totals.differences===0)
    }) && report.diagnostics.every(d=>d.matched)
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
