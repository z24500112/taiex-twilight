const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const path=require('node:path')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {sameNumericValue}=require('./pine-logs.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')
const {readNativeCalendarInputs,marketFor}=require('./pine-native-calendar-merge.cjs')

const file='pine-tv-legacy-calendar-20261124.json'
const fixtureHash='96079a9c98d3bc22a9bf1e39499eb679e33eca483c6328eb146d43dee1ab9543'
const inputsHash='28b13f4d386bc0d92ef5ca509a7b165384d733afdb80c3004e6fed054f607274'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

async function readLegacyCalendar(){
  const bytes=(await readFile(path.join(replayInputs,file),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(bytes),fixtureHash)
  const fixture=JSON.parse(bytes)
  const captures=await Promise.all(fixture.captures.map(async capture=>{
    const program=fixture.programs[capture.explicitVersion?capture.version:'implicit']
    assert.equal(program.source_sha256,capture.source_sha256)
    const raw=await readFile(path.join(replayInputs,capture.file))
    assert.equal(sha(raw),capture.sha256,capture.file)
    const rows=parseChartExport(raw,program.plots)
    assert.equal(rows.length,capture.rows,capture.file)
    return {capture,source:sourceOf(program),titles:program.plots,rows}
  }))
  return {fixture,captures}
}

function windowBars({rows,capture},window,clock){
  const [warmup,start,end]=['warmup','start','end'].map(field=>Date.parse(window[field]))
  const step=capture.timeframe==='1D'?86400000:3600000
  const selected=rows.filter(row=>row.bar.time>=warmup && row.bar.time<end)
  assert.equal(selected.length,(end-warmup)/step)
  const bars=selected.map(({bar},i)=>{
    assert.equal(bar.time,warmup+i*step)
    const timing=clock.get(bar.time)
    if(timing){
      for(const [field,value] of Object.entries(bar))assert.ok(sameNumericValue(timing[field],value),field+' at '+bar.time)
      assert.equal(timing.closeTime,bar.time+step)
    }else{
      // The hour exports begin eight bars earlier than the clock logs. The
      // native chart has the actual next open on each of those 24x7 candles.
      assert.equal(rows.find(row=>row.bar.time===bar.time+step)?.bar.time,bar.time+step)
      assert.ok(bar.time<start)
    }
    return {...bar,closeTime:timing?.closeTime??selected[i+1].bar.time}
  })
  return {bars,expected:selected.filter(row=>row.bar.time>=start),start,end,warmup:(start-warmup)/step}
}

function diagnosticMatched(profile,run){
  if(run.status!=='diagnostic'||run.prepared||run.reads?.length)return false
  return run.message==='第 '+profile.line+' 行，第 '+profile.column+' 欄：Pine Script v'+
    profile.version+' Error at @L'+profile.line+':C'+(profile.column-1)+': '+profile.compilerMessage
}

async function replayNativeLegacyCalendar(page){
  const [{fixture,captures},modern]=await Promise.all([readLegacyCalendar(),readNativeCalendarInputs()])
  assert.equal(sha(JSON.stringify(modern.feeds)),inputsHash)
  const clocks=Object.fromEntries(['1D','60'].map(timeframe=>[timeframe,new Map(modern.records.filter(r=>r.capture.timeframe===timeframe)
    .flatMap(r=>r.rows.map(({chart})=>[chart.time,chart]))) ]))
  const results=[]
  for(const ref of captures){
    const {capture,source,titles}=ref
    const {bars,expected,start,end,warmup}=windowBars(ref,fixture.windows[capture.timeframe],clocks[capture.timeframe])
    const market=marketFor(modern.fixture,capture.symbol,capture.timeframe)
    const run=await executeChart(page,source,bars,market,false,titles,modern.feeds,[],'static',{},[],{reads:true})
    const checks=Object.fromEntries(titles.map((title,i)=>[title,
      compareChartSeries(run.plots?.[title]?.filter(point=>point.time>=start && point.time<end),expected,i,sameNumericValue)]))
    results.push({id:capture.id,version:capture.version,explicitVersion:capture.explicitVersion,timeframe:capture.timeframe,
      file:capture.file,sha256:capture.sha256,export_sha256:capture.export_sha256,source_sha256:capture.source_sha256,rows:capture.rows,
      status:run.status,...(run.message&&{message:run.message}),reads:run.reads,
      chartBars:bars.length,warmup,checkedBars:expected.length,chart_sha256:sha(JSON.stringify(bars)),checks})
  }
  const diagnostics=[]
  const {symbol}=fixture.chart
  const bar=clocks['1D'].get(Date.parse(fixture.windows['1D'].start))
  for(const profile of fixture.diagnostics){
    const run=await executeChart(page,sourceOf(profile),[bar],marketFor(modern.fixture,symbol,'1D'),false,[],modern.feeds,[],
      'static',{},[],{reads:true})
    const {sourceLines,...reference}=profile
    diagnostics.push({...reference,status:run.status,prepared:run.prepared,message:run.message,reads:run.reads,
      matched:diagnosticMatched(profile,run)})
  }
  const checks=results.flatMap(c=>Object.values(c.checks))
  const sum=key=>checks.reduce((count,check)=>count+check[key],0)
  return {source:fixture.source,fixture:'testdata/'+file,fixture_sha256:fixtureHash,sourceInputs_sha256:inputsHash,
    captures:results,diagnostics,comparisons:sum('compared'),differences:sum('differences'),missing:sum('missing')}
}

function legacyCalendarSucceeded(report){
  return report.differences===0 && report.captures.every(c=>c.status==='model') && report.diagnostics.every(d=>d.matched)
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeLegacyCalendar(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,differences:report.differences,missing:report.missing,
      captures:report.captures.map(c=>({id:c.id,status:c.status,message:c.message,
        differences:Object.values(c.checks).reduce((n,check)=>n+check.differences,0)})),
      diagnostics:report.diagnostics.map(d=>({id:d.id,status:d.status,message:d.message,matched:d.matched}))},null,2))
    if(!legacyCalendarSucceeded(report))process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={replayNativeLegacyCalendar,legacyCalendarSucceeded}
