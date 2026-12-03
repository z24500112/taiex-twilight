const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')

const monthlyFixture=['pine-tv-tsmc-numeric-20261124.json','9373054170a1c4c9caf3cdb8f42c22ddb94c9ff486d64b1c5ada8ec6a1e93b91']
const limitFixture=['pine-tv-binance-numeric-limits-20261124.json','2147d1ef5191ff83829a39451f731cc0141a9a0771952806d90a625f064cec68']
const relativeTolerance=64*Number.EPSILON
const sha=data=>createHash('sha256').update(data).digest('hex')
const equal=(got,want)=>got===want||Number.isFinite(got)&&Number.isFinite(want)&&
  !(Number.isSafeInteger(got)&&Number.isSafeInteger(want))&&Math.abs(got-want)<=relativeTolerance*Math.abs(want)

function sourceOf(ref) {
  const source=ref.sourceLines.join('\n')
  assert.equal(sha(source),ref.source_sha256)
  return source
}

async function checkFixture(page,[fixtureName,fixtureHash]) {
  const input=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(input),fixtureHash)
  const fixture=JSON.parse(input)
  const {symbol,timeframe,timezone,session,exchangeHours,currency,mintick}=fixture.chart
  const [prefix,ticker]=symbol.split(':')
  const market={symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker,prefix,
    type:prefix==='BINANCE'?'crypto':'stock',timezone,currency,session:exchangeHours,mintick,pointvalue:1}}
  const captures=[]
  let bars
  for(const ref of fixture.captures) {
    const {version,category,file,csv_sha256,original_export_sha256,source_sha256,columns}=ref
    const raw=await readFile(path.join(replayInputs,file))
    assert.equal(sha(raw.toString('utf8').replaceAll('\r\n','\n')),csv_sha256)
    const rows=parseChartExport(raw,columns)
    assert.equal(rows.length,fixture.bars)
    const inputs=raw.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(line=>line.split(',').slice(0,6))
    assert.equal(sha(JSON.stringify(inputs)),fixture.inputs_sha256)
    assert.equal(rows[0].bar.time,fixture.firstBar)
    assert.equal(rows.at(-1).bar.time,fixture.lastBar)
    assert.ok(rows.every(({values},i)=>values[0]===i%(category==='random'?8:36)))
    bars??=rows.map(row=>row.bar)
    const run=await executeChart(page,sourceOf(ref),bars,market,false,columns)
    const plotsExact=Object.keys(run.plots??{}).length===columns.length&&columns.every(name=>run.plots[name]?.length===rows.length)
    const checks=Object.fromEntries(columns.map((name,i)=>[name,compareChartSeries(run.plots?.[name],rows,i,equal)]))
    captures.push({version,category,file,csv_sha256,original_export_sha256,source_sha256,bars:rows.length,
      status:run.status,plotsExact,checks,...(run.message&&{message:run.message})})
  }
  const diagnostics=[]
  for(const ref of fixture.diagnostics) {
    const {version,kind,stage,problems,source_sha256}=ref
    const source=sourceOf(ref)
    const variants=kind==='extrema-arity'?
      [[source,problems[0]],[source.split('\n').filter(line=>!line.endsWith('_max4")')).join('\n'),problems[1]]]:
      [[source,kind==='round-precision'?/precision.*between 0 and 100/i:/Division by zero/i]]
    const executions=[]
    for(const [script,expected] of variants) {
      const {status,prepared,rendered,message}=await executeChart(page,script,bars,market,false,[],[],[],'static',{},[],
        {fullDiagnostic:kind==='extrema-arity'})
      const compilationError=!prepared||String(message).startsWith('Failed to transpile Pine Script version '+version+':')
      const sameReason=typeof expected==='string'?message?.endsWith(expected.replace(/^Error: /,'')):expected.test(message??'')
      const matched=status==='diagnostic'&&!rendered&&compilationError&&sameReason
      executions.push({status,prepared,rendered,message,matched})
    }
    diagnostics.push({version,kind,stage,problems,source_sha256,executions,matched:executions.every(run=>run.matched)})
  }
  const checks=captures.flatMap(c=>Object.values(c.checks))
  const total=key=>checks.reduce((count,r)=>count+r[key],0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,inputs_sha256:fixture.inputs_sha256,
    chart:fixture.chart,bars:fixture.bars,firstBar:fixture.firstBar,lastBar:fixture.lastBar,relativeTolerance,
    captures,diagnostics,comparisons:total('compared'),missing:total('missing'),differences:total('differences')}
}

async function replayNativeNumeric(page) {
  const monthly=await checkFixture(page,monthlyFixture)
  const limits=await checkFixture(page,limitFixture)
  return {monthly,limits,comparisons:monthly.comparisons+limits.comparisons,missing:monthly.missing+limits.missing,
    differences:monthly.differences+limits.differences}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeNumeric(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    const captures=[...result.monthly.captures,...result.limits.captures]
    const diagnostics=[...result.monthly.diagnostics,...result.limits.diagnostics]
    for(const c of captures)console.log(JSON.stringify({version:c.version,category:c.category,status:c.status,message:c.message,
      differences:Object.entries(c.checks).filter(([,m])=>m.differences).map(([name,m])=>[name,m.differences,m.first])}))
    console.log(JSON.stringify({comparisons:result.comparisons,differences:result.differences,missing:result.missing,
      diagnostics:diagnostics.map(d=>[d.version,d.kind,d.matched,d.executions.map(r=>r.message)])}))
    if(result.differences||captures.some(c=>c.status!=='model'||!c.plotsExact)||diagnostics.some(d=>!d.matched))process.exitCode=1
  })
}

module.exports={replayNativeNumeric}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
