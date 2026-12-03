// Usage: node --experimental-strip-types scripts/pine-taiwan-plot-budget.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {readCaptures,prepareSite}=require('./pine-taiwan-halts.cjs')

const manifest='pine-tv-taiwan-plot-budget-20261126.json', historyManifest='pine-tv-taiwan-halts-20261124.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const candleFields=['time','open','high','low','close','volume']

async function program(spec) {
  const bytes=await read(spec.source), source=bytes.toString('ascii')
  assert.equal(sha(bytes),spec.source_sha256,spec.id)
  let fnv=2166136261
  for(let i=0;i<source.length;i++)fnv=Math.imul(fnv^source.charCodeAt(i),16777619)
  assert.equal((fnv>>>0).toString(16).padStart(8,'0'),spec.editor_fnv32_lf,spec.id)
  assert.equal(source.startsWith('//@version='+spec.version+'\n'),spec.declaredVersion,spec.id)
  assert.equal(source.split('\n')[Number(spec.declaredVersion)].split('(')[0],spec.declaration,spec.id)
  return source
}

async function pairedRows(spec,columns,history) {
  const raw=gunzipSync(await read(spec.capture.file))
  assert.equal(sha(raw),spec.capture.csv_sha256,spec.id)
  const rows=parseChartExport(raw,columns)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],
    [spec.capture.rows,spec.capture.first,spec.capture.last],spec.id)
  const paired=[],exclusions=[]
  for(const row of rows){
    const local=history.bars[history.siteIndex.get(row.bar.time)]
    const quote=history.captured[history.nativeIndex.get(row.bar.time)]
    if(!local||!quote){exclusions.push({time:row.bar.time,reason:'missing-candle'});continue}
    assert.ok(candleFields.every(field=>row.bar[field]===quote[field]),`${spec.id} native quote ${row.bar.time}`)
    const bar={...row.bar,closeTime:quote.closeTime}
    if(sameBar(bar,local))paired.push({...row,bar:local})
    else exclusions.push({time:row.bar.time,reason:'different-candle',fields:[...candleFields,'closeTime'].filter(field=>bar[field]!==local[field])})
  }
  return {paired,exclusions}
}

async function replay(page,fixture,spec,site,history,bars) {
  const source=await program(spec), columns=spec.capture?(spec.columns??fixture.columns):[]
  const {symbol,timeframe,session}=fixture
  const run=await executeChart(page,source,bars,{symbol,timeframe,session,symbolInfo:history.symbolInfo},
    false,columns,[],[],'static',{},[],{calendars:site.calendars,reads:true})
  const result={id:spec.id,version:spec.version,declaration:spec.declaration,source_sha256:spec.source_sha256,
    status:run.status,prepared:run.prepared,rendered:run.rendered,message:run.message??null,reads:run.reads??[]}
  const phase=run.status==='diagnostic'?(run.prepared?'runtime':'compile'):null
  if(spec.diagnostic){
    const {code,message}=spec.diagnostic
    const expected=`${code} · ${message}`
    return {...result,phase,native:{...spec.diagnostic,count:spec.plotCount},
      matched:phase==='runtime'&&!run.rendered&&run.message===expected&&result.reads.length===0}
  }
  if(spec.chart_diagnostic){
    const native=spec.chart_diagnostic
    return {...result,phase,native,matched:phase===native.phase&&!run.rendered&&
      Boolean(run.message?.endsWith(native.message))&&result.reads.length===0}
  }
  const {paired,exclusions}=await pairedRows(spec,columns,history)
  assert.deepEqual(paired.map(row=>row.bar),bars,`${spec.id} replay inputs`)
  const checks=columns.map((column,index)=>{
    const byTime=new Map((run.plots?.[column]??[]).map(point=>[point.time,point]))
    return {column,...compareChartSeries(paired.map(({bar})=>byTime.get(bar.time)),paired,index,(a,b)=>a===b)}
  })
  return {...result,bars:paired.length,exclusions,checks,totals:totals(checks)}
}

async function prepareReplay(fixtureName) {
  const [fixtureBytes,historyBytes]=await Promise.all([read(fixtureName),read(historyManifest)])
  const fixture=JSON.parse(fixtureBytes), historyFixture=JSON.parse(historyBytes), {native}=await readCaptures(historyFixture)
  const site=await prepareSite(historyFixture,native)
  const history=site.series.get(fixture.symbol+'/'+fixture.timeframe)
  const nativeHistory=native.get(fixture.symbol+'/'+fixture.timeframe).spec
  const first=fixture.cases.find(row=>row.capture)
  const {paired,exclusions}=await pairedRows(first,first.columns??fixture.columns,history)
  const bars=paired.map(row=>row.bar)
  assert.ok(exclusions.every(row=>row.time>bars.at(-1).time),'Excluded candles must follow the replay')
  const inputs={native:sha(fixtureBytes),halts:sha(historyBytes),stock:site.hashes.stock,calendar:site.hashes.calendar}
  const market={symbol:fixture.symbol,timeframe:fixture.timeframe,first:bars[0].time,last:bars.at(-1).time,
    history:{file:nativeHistory.file,csv_sha256:nativeHistory.csv_sha256}}
  return {fixture,site,history,bars,inputs,market}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and an output report path')
  const {fixture,site,history,bars,inputs,market}=await prepareReplay(manifest)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[],diagnostics=[],compilationObservations=[]
    for(const spec of fixture.cases){
      const result=await replay(page,fixture,spec,site,history,bars)
      if(spec.diagnostic)diagnostics.push(result)
      else cases.push(result)
    }
    for(const spec of fixture.editor_observations)
      compilationObservations.push(await replay(page,fixture,spec,site,history,bars))
    const summary={cases:cases.length,diagnostics:diagnostics.length,matchedDiagnostics:diagnostics.filter(row=>row.matched).length,
      values:totals(cases.map(row=>row.totals)),bars:bars.length,
      compilationObservations:compilationObservations.length,
      matchedCompilationObservations:compilationObservations.filter(row=>row.matched).length}
    const verifiedSubset=summary.bars===298&&summary.cases===16&&summary.diagnostics===27&&summary.matchedDiagnostics===summary.diagnostics&&
      summary.values.compared===305152&&summary.values.differences===0&&summary.values.missing===0&&
      cases.every(row=>row.status==='model'&&row.prepared&&row.rendered&&row.bars===298)
    const passed=verifiedSubset&&summary.compilationObservations===2&&summary.matchedCompilationObservations===2
    const report={fixture:manifest,method:'stock-plot-limit-and-chart-replay',runtime_sha256,inputs,market,cases,diagnostics,
      editorObservations:fixture.editor_observations,compilationObservations,summary,verifiedSubset,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({verifiedSubset,passed,summary,
      plotDifferences:cases.filter(row=>row.totals.differences!==0).map(row=>[row.id,row.status,row.message,row.totals.differences]),
      diagnosticDifferences:[...diagnostics,...compilationObservations].filter(row=>!row.matched).map(row=>[row.id,row.status,row.message])}))
    if(!verifiedSubset)process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={prepareReplay,replay}
