// Usage: node --experimental-strip-types scripts/pine-taiwan-bar-states.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')
const {readCaptures,prepareSite}=require('./pine-taiwan-halts.cjs')
const {totals}=require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-bar-states-20261126.json'
const inputFields=['time','closeTime','open','high','low','close','volume','forming']
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const taipeiDate=stamp=>new Date(stamp+28800000).toISOString().slice(0,10)

async function checked({file,sha256}){
  const raw=await read(file)
  assert.equal(digest(raw),sha256,file)
  return raw
}

async function sourceFor(fixture,spec){
  const raw=await checked(fixture.programs[spec.program]), source=raw.toString('utf8'), clip=source.replaceAll('\n','\r\n')
  let hash=2166136261
  for(let i=0;i<clip.length;i++)hash=Math.imul(hash^clip.charCodeAt(i),16777619)
  assert.equal((hash>>>0).toString(16).padStart(8,'0'),spec.editorFNV,spec.id)
  return source
}

async function nativeCapture(fixture,spec){
  const program=fixture.programs[spec.program]
  const [source,archive]=await Promise.all([sourceFor(fixture,spec),checked(spec)])
  const bytes=gunzipSync(archive)
  assert.equal(digest(bytes),spec.csv_sha256,spec.id)
  const rows=parseChartExport(bytes,program.columns,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return {spec,program,source,rows}
}

function nativeHistory(fixture,samples,mode){
  const sample=samples.find(({spec})=>spec.id==='v6-'+mode), closeColumn=sample.program.columns.indexOf('SBEnd')
  const confirmed=sample.program.columns.indexOf('SBConfirmed')
  assert.ok(closeColumn>0&&confirmed>0,mode)
  const last=fixture[mode==='chart'?'normal':'replay'].formingOpenTime
  return sample.rows.map(({bar,values})=>{
    const closeTime=values[closeColumn], forming=bar.time===last
    assert.ok(closeTime>bar.time&&values[confirmed]===Number(!forming),mode+' '+bar.time)
    return {...bar,closeTime,forming}
  })
}

async function localHistory(fixture,snapshot,calendar){
  const [{createPineFeed},{aggregateDaily,periodEnd}]=await Promise.all([import('../web/src/pine-feed.ts'),import('../web/src/pine-periods.ts')])
  const {symbol,session,timeframe}=fixture, feed=siteFeed(snapshot,calendar,createPineFeed)
  try{
    const symbolInfo=await feed.lookupSymbolInfo(symbol)
    const market={symbol,session,timeframe,symbolInfo}
    const [weekly,daily]=await Promise.all([feed.loadRange(market,{}),feed.loadRange({...market,timeframe:'1D'},{})])
    assert.equal(snapshot.cutoff,fixture.normal.siteDailyCutoff)
    const {siteDailyCutoff,formingOpenTime}=fixture.replay
    const days=daily.filter(bar=>bar.time>=formingOpenTime&&taipeiDate(bar.time)<=siteDailyCutoff)
      .map(bar=>({...bar,date:taipeiDate(bar.time),openTime:bar.time,session}))
    assert.deepEqual(days.map(day=>day.date),['2026-11-16','2026-11-17','2026-11-18','2026-11-19'])
    const [tail]=aggregateDaily(days,day=>periodEnd(day,'W',1),siteDailyCutoff,calendar,'twse',session)
    assert.ok(tail.forming&&tail.time===formingOpenTime&&tail.closeTime>days.at(-1).closeTime)
    return {market,chart:weekly,replay:[...weekly.filter(bar=>bar.time<formingOpenTime),tail],
      sessions:Object.groupBy(calendar,day=>day.date.slice(0,4)),replayDays:days.map(({date,...day})=>[date,...inputFields.map(key=>day[key])])}
  }finally{feed.destroy()}
}

function auditInputs(reference,site){
  assert.deepEqual(site.map(bar=>bar.time),reference.map(bar=>bar.time),'Complete weekly sequence')
  const differences=[], equal=new Set()
  for(const [i,bar] of reference.entries()){
    const match=site[i]
    const fields=Object.fromEntries(inputFields.filter(key=>bar[key]!==match[key]).map(key=>[key,[bar[key],match[key]]]))
    if(Object.keys(fields).length)differences.push({time:bar.time,fields})
    else equal.add(bar.time)
  }
  return {equal,differences}
}

function compare(run,sample,rows){
  const {program}=sample, checks={}
  for(const [column,name] of program.columns.entries()){
    const points=new Map((run.plots?.[name]??[]).map(point=>[point.time,point]))
    checks[name]=compareChartSeries(rows.map(({bar})=>points.get(bar.time)),rows,column,(actual,expected)=>actual===expected)
  }
  return {status:run.status,...(run.message&&{message:run.message}),rows:rows.length,checks,totals:totals(Object.values(checks))}
}

async function compareDiagnostic(page,fixture,spec,site){
  const source=await sourceFor(fixture,spec)
  const result=await executeChart(page,source,site.chart.slice(0,4),site.market,false,[],[],[],'static',{},[],{calendars:site.sessions})
  const phase=result.prepared?'runtime':'compile', message=result.message??null
  const matched=result.status==='diagnostic'&&phase===spec.phase&&message?.includes(spec.name)&&
    /undeclared|not available|has no member|未宣告/i.test(message)
  return {id:spec.id,version:spec.version,source_sha256:fixture.programs[spec.program].sha256,
    native:{line:spec.line,column:spec.column,message:spec.message},status:result.status,phase,message,matched:!!matched}
}

async function parameterHistory(fixture){
  const {symbol,timeframe,inputRange,halts,stock}=fixture.parameterChart
  const haltFixture=JSON.parse(await checked(halts)), {native}=await readCaptures(haltFixture)
  const site=await prepareSite(haltFixture,native)
  assert.equal(site.hashes.stock,stock.sha256)
  assert.equal(site.hashes.calendar,fixture.calendar.sha256)
  const series=site.series.get(symbol+'/'+timeframe)
  const slice=bars=>bars.filter(bar=>!bar.forming&&taipeiDate(bar.time)>=inputRange[0]&&taipeiDate(bar.time)<=inputRange[1])
  const reference=slice(series.captured), bars=slice(series.bars), keys=inputFields.slice(0,-1)
  const values=bar=>keys.map(key=>bar[key])
  assert.equal(bars.length,454)
  assert.deepEqual(bars.map(values),reference.map(values),symbol)
  const chartValues=bar=>keys.filter(key=>key!=='closeTime').map(key=>bar[key])
  const byTime=new Map(bars.map(bar=>[bar.time,bar]))
  const captures=await Promise.all(fixture.parameterCaptures.map(async spec=>{
    const sample=await nativeCapture(fixture,spec), rows=sample.rows.filter(({bar})=>byTime.has(bar.time))
    assert.equal(rows.length,297,spec.id)
    for(const {bar} of rows)assert.deepEqual(chartValues(bar),chartValues(byTime.get(bar.time)),spec.id+' '+bar.time)
    return {...sample,rows,unpaired:sample.rows.filter(({bar})=>!byTime.has(bar.time)).map(({bar})=>bar.time)}
  }))
  return {bars,captures,market:{symbol,timeframe,session:fixture.session,symbolInfo:series.symbolInfo},calendars:site.calendars,
    inputs:{symbol,timeframe,range:inputRange,matched:bars.length,file:native.get(symbol+'/'+timeframe).spec.file}}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes)
  const [packed,calendarRaw,samples,parameters]=await Promise.all([checked(fixture.site),checked(fixture.calendar),
    Promise.all(fixture.captures.map(spec=>nativeCapture(fixture,spec))),parameterHistory(fixture)])
  const site=await localHistory(fixture,JSON.parse(gunzipSync(packed)),JSON.parse(calendarRaw))
  const native=Object.fromEntries(['chart','replay'].map(mode=>[mode,nativeHistory(fixture,samples,mode)]))
  const audits=Object.fromEntries(Object.entries(native).map(([mode,bars])=>[mode,auditInputs(bars,site[mode])]))
  for(const sample of samples){
    const bars=native[sample.spec.mode], endColumn=sample.program.columns.indexOf('SBEnd')
    assert.equal(sample.rows.length,bars.length,sample.spec.id)
    for(const [i,{bar,values}] of sample.rows.entries()){
      for(const key of ['time','open','high','low','close','volume'])assert.equal(bar[key],bars[i][key],sample.spec.id+' '+i+' '+key)
      assert.equal(values[0],bar.time,sample.spec.id+' '+i)
      if(endColumn>=0)assert.equal(values[endColumn],bars[i].closeTime,sample.spec.id+' '+i)
    }
  }
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[],parameterCases=[],diagnostics=[]
    for(const sample of samples){
      const {spec,source,program,rows}=sample, mode=spec.mode
      const run=bars=>executeChart(page,source,bars,site.market,false,program.columns,[],[],'live',{},[],{calendars:site.sessions})
      const nativeRun=compare(await run(native[mode]),sample,rows)
      const matched=rows.filter(({bar})=>audits[mode].equal.has(bar.time))
      const siteRun=compare(await run(site[mode]),sample,matched)
      cases.push({id:spec.id,version:spec.version,mode,source_sha256:program.sha256,native:nativeRun,site:siteRun})
      console.log(JSON.stringify({id:spec.id,native:nativeRun.totals,site:siteRun.totals,first:Object.entries(nativeRun.checks)
        .filter(([,check])=>check.differences).map(([field,check])=>[field,check.differences,check.first])}))
    }
    for(const sample of parameters.captures){
      const {spec,source,program,rows}=sample
      const run=await executeChart(page,source,parameters.bars,parameters.market,false,program.columns,[],[],'static',{},[],{calendars:parameters.calendars})
      const compared=compare(run,sample,rows)
      parameterCases.push({id:spec.id,version:spec.version,source_sha256:program.sha256,unpaired:sample.unpaired,...compared})
      console.log(JSON.stringify({id:spec.id,status:run.status,message:run.message,totals:compared.totals,
        first:Object.entries(compared.checks).filter(([,check])=>check.differences).map(([field,check])=>[field,check.differences,check.first])}))
    }
    for(const spec of fixture.diagnostics)diagnostics.push(await compareDiagnostic(page,fixture,spec,site))
    const summary={cases:cases.length,native:totals(cases.map(row=>row.native.totals)),site:totals(cases.map(row=>row.site.totals)),
      parameterCases:parameterCases.length,parameters:totals(parameterCases.map(row=>row.totals)),
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=cases.length===11&&cases.every(c=>c.native.status==='model'&&c.site.status==='model')&&
      parameterCases.length===2&&parameterCases.every(c=>c.status==='model')&&
      summary.native.compared===13308&&summary.site.compared===12212&&
      summary.parameters.compared===2970&&summary.parameters.differences===0&&
      summary.native.differences===0&&summary.site.differences===0&&summary.diagnostics===6
    const inputAudit=Object.fromEntries(Object.entries(audits).map(([mode,{equal,differences}])=>
      [mode,{rows:native[mode].length,matched:equal.size,differences}]))
    const report={fixture:manifest,method:'weekly-stock-bar-state-replay',runtime_sha256,
      inputs:{native:digest(bytes),site:fixture.site.sha256,calendar:fixture.calendar.sha256,
        parameterHalts:fixture.parameterChart.halts.sha256,parameterStock:fixture.parameterChart.stock.sha256},
      inputAudit,replayDays:site.replayDays,parameterInputs:parameters.inputs,
      summary,cases,parameterCases,diagnostics,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,diagnostics:diagnostics.map(({id,status,phase,message,matched})=>({id,status,phase,message,matched})),passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
