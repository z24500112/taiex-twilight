const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart,compareChartSeries,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function verified(file,hash) {
  const bytes=await input(file)
  assert.equal(sha(bytes),hash,file)
  return bytes
}

async function clockBars(spec) {
  const columns=[...(spec.columns??[]),...spec.capture.columns]
  const end=columns.indexOf(spec.end),volume=columns.indexOf(spec.volume)
  assert.ok(end>=0&&volume>=0)
  return (await capture({...spec.capture,columns})).map(({bar,values})=>({...bar,closeTime:values[end],volume:values[volume]}))
}

function comparePlots(plots,rows,columns) {
  const checks={}
  for(const [i,name] of columns.entries()){
    const points=new Map(plots[name]?.map(p=>[p.time,p]))
    checks[name]=compareChartSeries(rows.map(({bar})=>points.get(bar.time)),rows,i+2,(a,b)=>a===b)
  }
  return {status:'model',checks,totals:totals(Object.values(checks))}
}

async function main() {
  const [preview,out,suite='window-momentum']=process.argv.slice(2)
  assert.ok(preview&&out)
  assert.ok(['window-momentum','stochastic'].includes(suite))
  const fixture='pine-tv-taiwan-'+suite+'-20261127.json'
  const bytes=await input(fixture),f=JSON.parse(bytes)
  const inputFile='pine-tv-taiwan-stochastic-20261127-inputs.json'
  const inputBytes=suite==='stochastic'?await input(inputFile):undefined
  const parameterTest=inputBytes&&JSON.parse(inputBytes)
  if(parameterTest)assert.equal(parameterTest.fixture_sha256,sha(bytes))
  const feed=await siteFeed(JSON.parse(await verified(f.site.file,f.site.sha256)),f.instrumentReference)
  try{
    const market={symbol:f.symbol,session:f.session,timeframe:f.timeframe,symbolInfo:await feed.lookupSymbolInfo(f.symbol)}
    const clock=f.clock.capture,bars=await clockBars(f.clock)
    const warmup=f.warmup?(await clockBars(f.warmup)).filter(b=>b.time<clock.first).slice(-f.warmup.count):[]
    assert.equal(warmup.length,f.warmup?.count??0)
    const native=[...warmup,...bars]
    const site=(await feed.loadRange(market,{})).filter(b=>b.time>=native[0].time&&b.time<=clock.last)
    assert.equal(native.length,site.length)
    assert.ok(native.every((b,i)=>sameBar(b,site[i])&&!site[i].forming))
    const report={fixture,fixture_sha256:sha(bytes),site:f.site,first:clock.first,last:clock.last,bars:bars.length,cases:[],diagnostics:[]}
    if(warmup.length)report.warmup={count:warmup.length,first:warmup[0].time,last:warmup.at(-1).time}
    if(parameterTest)report.parameters={file:inputFile,sha256:sha(inputBytes),cases:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of f.captures){
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const columns=['Plot','Plot',...ref.columns]
        const rows=await capture({...ref,columns})
        if(ref.repeat)assert.deepEqual(await capture({...ref,...ref.repeat,columns}),rows)
        assert.equal(rows.length,bars.length)
        rows.forEach(({bar,values},i)=>{
          assert.ok(Object.entries(bar).every(([key,value])=>bars[i][key]===value))
          assert.deepEqual(values.slice(0,3),[null,null,bars[i].volume])
        })
        const result={version:ref.version,program:ref.program}
        const changed=parameterTest?.captures.find(c=>c.version===ref.version)
        const updatedRows=changed&&await capture({...changed,columns})
        const parameterResult=changed&&{version:ref.version,program:ref.program,inputs:parameterTest.inputs}
        if(changed){
          assert.equal(changed.source_sha256,ref.source_sha256)
          assert.equal(updatedRows.length,rows.length)
          updatedRows.forEach((row,i)=>{
            assert.deepEqual(row.bar,rows[i].bar)
            assert.deepEqual(row.values.slice(0,3),rows[i].values.slice(0,3))
          })
        }
        for(const [lane,data] of Object.entries({native,site})){
          const run=await executeChart(page,source,data,market,false,ref.columns,[],[],'static',{},[],{fullDiagnostic:true,inputs:!!changed})
          if(run.status!=='model'){result[lane]={status:run.status,message:run.message};continue}
          result[lane]=comparePlots(run.plots,rows,ref.columns)
          if(changed){
            const [period]=run.inputs
            assert.equal(period.title,'Period')
            assert.equal(period.defval,parameterTest.previousInputs.Period)
            const update={[period.key]:parameterTest.inputs.Period}
            const rerun=await executeChart(page,source,data,market,false,ref.columns,[],[],'static',{},[],
              {fullDiagnostic:true,inputUpdates:[update]})
            assert.equal(rerun.status,'model',rerun.message)
            assert.equal(rerun.inputFrames.length,2)
            assert.deepEqual(rerun.inputFrames[1].values,update)
            assert.deepEqual(comparePlots(rerun.inputFrames[0].plots,rows,ref.columns),result[lane])
            parameterResult[lane]=comparePlots(rerun.inputFrames[1].plots,updatedRows,ref.columns)
          }
        }
        report.cases.push(result)
        if(changed)report.parameters.cases.push(parameterResult)
      }
      for(const ref of f.diagnostics){
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const run=await executeChart(page,source,site,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        let actual=ref.firstOnly?run.message?.split('\n')[0]:run.message
        const expected=ref.line?'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message:ref.message
        if(!ref.line)actual=actual?.replace(/^第 \d+ 行，第 \d+ 欄：/,'')
        report.diagnostics.push({program:ref.program,status:run.status,prepared:run.prepared,message:run.message,
          matched:run.status==='diagnostic'&&run.prepared===false&&actual===expected})
      }
      if(parameterTest){
        const ref=parameterTest.readout
        const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const rows=await capture({...ref,columns:['Plot','Plot',...ref.columns]})
        assert.equal(rows.length,bars.length)
        rows.forEach(({bar},i)=>assert.ok(Object.entries(bar).every(([k,v])=>bars[i][k]===v)))
        const readout={version:ref.version,program:ref.program}
        for(const [lane,data] of Object.entries({native,site})){
          const run=await executeChart(page,source,data,market,false,ref.columns)
          readout[lane]=run.status==='model'?comparePlots(run.plots,rows,ref.columns):{status:run.status,message:run.message}
        }
        report.parameters.readout=readout
      }
    })
    report.passed=report.cases.every((r,i)=>['native','site'].every(lane=>r[lane].status==='model'&&
      r[lane].totals.compared===report.bars*f.captures[i].columns.length&&r[lane].totals.differences===0))&&report.diagnostics.every(d=>d.matched)
    if(parameterTest){
      const results=[...report.parameters.cases,report.parameters.readout],specs=[...parameterTest.captures,parameterTest.readout]
      report.passed=report.passed&&results.length===specs.length&&results.every((result,i)=>['native','site'].every(lane=>
        result[lane]?.totals?.compared===report.bars*specs[i].columns.length&&result[lane].totals.differences===0))
    }
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,cases:report.cases.map(r=>[r.version,r.site.totals??r.site]),diagnostics:report.diagnostics.map(d=>d.matched)}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={clockBars,verified}
