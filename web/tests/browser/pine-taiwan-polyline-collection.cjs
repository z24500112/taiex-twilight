// node --experimental-strip-types web/tests/browser/pine-taiwan-polyline-collection.cjs <preview> <report> [--allocation]
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {input,verified,sha,siteMarkets} = require('./pine-taiwan-market.cjs')
const {sameBar,compare} = require('./pine-taiwan-financial-precision.cjs')
const {withPineBrowser,executeChart} = require('./pine-test-browser.cjs')
const {readCapture} = require('./pine-taiwan-polylines.cjs')

// Local rollback regression. These four deliveries reuse closed historical
// candles. They are separate from native realtime evidence and release totals.
async function checkBarRollback(page,spec,chart,programs) {
  for(const [key,ordinal] of [['r8',8],['r5',14],['drop-both',23],['double-r5',9]]){
    const titles=spec.columns[key],capture=spec.captures.find(c=>c.id===key)
    const rows=await readCapture(capture,titles),history=rows.slice(0,ordinal+1).map(row=>row.bar)
    const site=chart.bars.slice(-capture.calculatedBars)
    assert.ok(history.every((bar,i)=>sameBar(bar,site[i])&&!site[i].forming))
    const last=history.at(-1),pending=[...history.slice(0,-1),{...last,forming:true}]
    const updates=[pending,pending,history].map((bars,i)=>({bars,replayAt:i===2?last.closeTime:last.time+i+2}))
    const run=await executeChart(page,programs[key],pending,chart,false,titles,[{...chart,bars:history}],[],
      'live',{},updates,{frames:true,seriesTitles:true,fullDiagnostic:true,replayStartAt:last.time+1})
    assert.equal(run.status,'model',run.message)
    assert.deepEqual(run.seriesTitles,titles)
    assert.equal(run.frames.length,4)
    for(const frame of run.frames){
      assert.deepEqual(frame.map(series=>[series.at(-1)?.time,series.at(-1)?.value]),
        rows[ordinal].values.map(value=>[last.time,value]),key+' at bar '+ordinal)
    }
  }
}

async function main() {
  const [preview,out,set]=process.argv.slice(2)
  assert.ok(preview&&out&&(!set||set==='--allocation'&&out!=='--check-rollback'))
  const fixture=set==='--allocation'?'pine-tv-taiwan-polyline-allocation-20261128.json':'pine-tv-taiwan-polyline-collection-20261128.json'
  const raw=await input(fixture),spec=JSON.parse(raw)
  const [chart]=await siteMarkets(spec,spec.sites['2330'],null,[{symbol:spec.chart,timeframe:'1D'}],
    {calendar:JSON.parse(await verified(spec.calendar))})
  const programs={}
  for(const [key,ref] of Object.entries(spec.sources))programs[key]=(await verified(ref)).toString('utf8')
  if(out==='--check-rollback'){
    await withPineBrowser(preview,page=>checkBarRollback(page,spec,chart,programs))
    console.log('Four allocation and deletion scripts matched over sixteen local pending-bar and close executions.')
    return
  }
  const report={fixture,fixture_sha256:sha(raw),cases:[]}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    const captures=new Map()
    for(const c of spec.captures){
      const titles=spec.columns[c.source],rows=await readCapture(c,titles)
      const history=rows.map(r=>r.bar),site=chart.bars.slice(-c.calculatedBars)
      const mismatch=history.findIndex((bar,i)=>!sameBar(bar,site[i])||bar.forming!==!!site[i]?.forming)
      const eligible=mismatch<0?rows:rows.slice(0,mismatch)
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        inputs:{eligible:eligible.map(r=>r.bar.time),firstDifference:mismatch<0?null:{
          ordinal:mismatch,native:history[mismatch],site:site[mismatch]??null}}}
      if(c.repeatOf){
        const prior=captures.get(c.repeatOf)
        assert.ok(prior)
        assert.equal(c.csv_sha256===prior.csv_sha256,c.byteIdentical)
        entry.nativeBarsAndPlotsIdentical=JSON.stringify(rows)===prior.serialized
      }
      captures.set(c.id,{csv_sha256:c.csv_sha256,serialized:JSON.stringify(rows)})
      for(const lane of ['native','site']){
        const bars=lane==='native'?history:chart.bars
        const run=await executeChart(page,programs[c.source],bars,chart,false,titles,
          [{...chart,bars}],[],'static',{},[],{seriesTitles:true,fullDiagnostic:true})
        entry[lane]=compare(run,titles,rows,true)
        if(lane==='site')entry.sameInputs=compare(run,titles,eligible,true)
      }
      report.cases.push(entry)
    }
  })
  report.totals={}
  for(const lane of ['native','site','sameInputs']){
    const runs=report.cases.map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,
      compared:runs.reduce((n,r)=>n+(r.compared??0),0),differences:runs.reduce((n,r)=>n+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>c.native.status!=='model'||c.native.differences||c.sameInputs.status!=='model'||c.sameInputs.differences))process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
