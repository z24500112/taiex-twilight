// Compare both native exports without changing the site's captured candles.
// node --experimental-strip-types scripts/pine-taiwan-zigzag-inputs.cjs <preview> <report> <site API log>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {loadStrategyInputs}=require('./pine-taiwan-strategy-replay.cjs')
const {compareDrawings,compareInputs,recordedObjects,compareRecordedObjects}=require('./pine-taiwan-zigzag.cjs')
const {parsePeriod}=require('./pine-taiwan-zigzag-periods.cjs')

const manifest='pine-tv-taiwan-zigzag-inputs-20261126.json'
const quotes=['time','closeTime','open','high','low','close','volume']
const ohlcv=quotes.slice(2)
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))

function auditRows(messages, format = 'ZZ30') {
  const groups=new Map()
  let metadata
  const revised = format === 'ZZ3BAR'
  for(const message of messages){
    const [tag,...cells]=message.split(revised ? '|' : '~')
    if(tag==='ZZSRC'){
      assert.ok(!metadata&&cells.length===4,message)
      metadata=cells
      continue
    }
    assert.ok(cells.every(cell=>cell!==''&&Number.isFinite(Number(cell))),message)
    const numbers=cells.map(Number)
    const bar=Object.fromEntries(quotes.map((field,i)=>[field,numbers[i]]))
    assert.ok(bar.closeTime>bar.time,message)
    if(tag===format){
      assert.ok(!groups.has(bar.time)&&numbers.length===8,message)
      groups.set(bar.time,{bar,count:numbers[7],minutes:[]})
    }else{
      assert.equal(tag,revised ? 'ZZ3MIN' : 'ZZ01',message)
      const parent=groups.get(numbers[7])
      assert.ok(parent && (revised ? numbers.length===8 : numbers.length===9&&parent.minutes.length===numbers[8])&&
        bar.time>=parent.bar.time&&bar.closeTime<=parent.bar.closeTime&&
        (parent.minutes.length===0||bar.time>parent.minutes.at(-1).time),message)
      parent.minutes.push(bar)
    }
  }
  for(const group of groups.values())assert.equal(group.minutes.length,group.count)
  return {groups,metadata}
}

function aggregate(parent,minutes) {
  assert.ok(minutes.length,parent.time)
  return {time:parent.time,closeTime:parent.closeTime,open:minutes[0].open,high:Math.max(...minutes.map(bar=>bar.high)),
    low:Math.min(...minutes.map(bar=>bar.low)),close:minutes.at(-1).close,volume:minutes.reduce((total,bar)=>total+bar.volume,0)}
}

function aggregationDifferences(groups) {
  return [...groups.values()].flatMap(({bar,minutes})=>compareInputs([bar],[aggregate(bar,minutes)],quotes)
    .map(({time,field,tradingView,site})=>({time,field,parent:tradingView,fromMinutes:site})))
}

function differencesInMinutes(tradingView,site) {
  const results=[]
  for(const {bar,minutes} of tradingView.groups.values()){
    const actual=site.groups.get(bar.time).minutes
    const tv=new Map(minutes.map(row=>[row.time,row])), local=new Map(actual.map(row=>[row.time,row]))
    for(const time of [...new Set([...tv.keys(),...local.keys()])].sort((a,b)=>a-b)){
      const original=tv.get(time), observed=local.get(time)
      if(original&&observed)results.push(...compareInputs([original],[observed],quotes).map(row=>({...row,parent:bar.time})))
      else results.push({time,parent:bar.time,field:'presence',tradingView:original??null,site:observed?{
        ...Object.fromEntries(quotes.map(field=>[field,observed[field]])),missing:observed.missing??false}:null})
    }
  }
  return results
}

function compareAudit(expected,replayed,restrict) {
  const {groups,metadata}=replayed
  const wanted=restrict??[...expected.groups.keys()]
  assert.deepEqual([...groups.keys()].filter(time=>!restrict||restrict.includes(time)),wanted)
  let compared=0
  const differences=[]
  const field=(time,group,name,a,b)=>{
    compared++
    if(!Object.is(a,b))differences.push({time,group,field:name,expected:a??null,actual:b??null})
  }
  for(const [i,value] of expected.metadata.entries())field(null,'market',i,value,metadata?.[i])
  for(const time of wanted){
    const group=expected.groups.get(time), actual=groups.get(time)
    field(time,'chart','count',group.count,actual.count)
    for(const name of quotes)field(time,'chart',name,group.bar[name],actual.bar[name])
    const length=Math.max(group.minutes.length,actual.minutes.length)
    for(let i=0;i<length;i++)for(const name of quotes)
      field(time,i,name,group.minutes[i]?.[name],actual.minutes[i]?.[name])
  }
  return {parents:wanted.length,compared,differences}
}

async function replayAudit(page,source,input,market,calendars) {
  const bars=[...input.groups.values()].map(row=>row.bar)
  const minutes=[...input.groups.values()].flatMap(row=>row.minutes)
  const feeds=[market.symbol,'TWSE:2330'].map(symbol=>({symbol,timeframe:'1',bars:minutes,symbolInfo:market.symbolInfo}))
  const run=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{logs:true,reads:true,calendars})
  const record={status:run.status,prepared:run.prepared,rendered:run.rendered,reads:run.reads,message:run.message}
  if(run.status!=='model')return {record}
  const rows=auditRows(pineMessages(run.logs,/^ZZ(?:30|01|SRC)~/))
  return {record:{...record,logs:compareAudit(input,rows)},rows}
}

async function replayTrend(page,bars,rows,source,market,plots,calendars,libraries,objects) {
  const run=await executeChart(page,source,bars,market,false,plots,[],[],'static',{},[],{drawings:true,rendering:true,calendars,libraries})
  const result={status:run.status,prepared:run.prepared,rendered:run.rendered,message:run.message}
  if(run.status!=='model')return result
  const checks=Object.fromEntries(plots.map((name,i)=>{
    const points=new Map(run.plots[name].map(point=>[point.time,point]))
    return [name,compareChartSeries(rows.map(row=>points.get(row.bar.time)),rows,i,sameNumericValue)]
  }))
  return {...result,checks,compared:Object.values(checks).reduce((n,row)=>n+row.compared,0),
    differences:Object.values(checks).reduce((n,row)=>n+row.differences,0),drawings:compareDrawings(run,rows,plots),
    ...(objects&&{recordedDrawings:compareRecordedObjects(run,objects)})}
}

async function readObjectProbe(spec) {
  const [program,bytes]=await Promise.all([read(spec.program.file),read(spec.file).then(gunzipSync)])
  assert.equal(sha(program),spec.program.sha256)
  assert.equal(sha(bytes),spec.csv_sha256)
  const messages=messagesFromCSV(bytes.toString('utf8'))
  assert.equal(messages.length,spec.messages)
  return {source:program.toString('utf8'),messages}
}

async function main() {
  const [dist,out,receipt]=process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report path and site API receipt')
  const bytes=await read(manifest), fixture=JSON.parse(bytes)
  const priorBytes=await read(fixture.prior.file)
  assert.equal(sha(priorBytes),fixture.prior.sha256)
  const {native,inputs,site,market,calendars}=await loadStrategyInputs(fixture.prior.file,receipt)
  const spec=native.captures.find(row=>row.id===fixture.prior.id)
  const [oldRaw,newRaw,logs,trendSource,auditSource,library,observedObjects,pairedObjects]=await Promise.all([
    read(spec.file).then(gunzipSync),read(fixture.rerun.file).then(gunzipSync),read(fixture.minuteAudit.file).then(gunzipSync),
    read(fixture.program.file),read(fixture.minuteAudit.program.file),read(native.library.file),
    readObjectProbe(fixture.objectLogs.observed),readObjectProbe(fixture.objectLogs.paired),
  ])
  assert.equal(sha(oldRaw),spec.csv_sha256)
  assert.equal(sha(newRaw),fixture.rerun.csv_sha256)
  assert.equal(sha(logs),fixture.minuteAudit.csv_sha256)
  assert.equal(sha(trendSource),fixture.program.sha256)
  const {editor_fnv32_lf,...earlierProgram}=fixture.program
  assert.deepEqual(earlierProgram,native.sources[spec.id])
  assert.equal(editor_fnv32_lf,earlierProgram.editor_fingerprint)
  assert.equal(sha(auditSource),fixture.minuteAudit.program.sha256)
  assert.equal(sha(library),native.library.sha256)
  const messages=messagesFromCSV(logs.toString('utf8'))
  assert.equal(messages.length,fixture.minuteAudit.messages)
  const nativeAudit=auditRows(messages)
  assert.deepEqual(nativeAudit.metadata,[fixture.symbol,fixture.timeframe,fixture.session,fixture.timezone])
  const filter=bar=>bar.time>=fixture.first&&bar.time<=fixture.last
  const old=parseChartExport(oldRaw,spec.plots,{allowExtra:true}).filter(row=>filter(row.bar))
  const fresh=parseChartExport(newRaw,spec.plots).filter(row=>filter(row.bar))
  const siteBars=site.lookup.get('2330-30').filter(filter)
  const times=old.map(row=>row.bar.time)
  assert.equal(times.length,fixture.warmup+fixture.compared)
  assert.deepEqual(times,fresh.map(row=>row.bar.time))
  assert.deepEqual(times,siteBars.map(bar=>bar.time))
  assert.deepEqual(times,[...nativeAudit.groups.keys()])
  assert.equal(times[fixture.warmup],fixture.activeFirst)
  const active=rows=>rows.slice(fixture.warmup)
  const oldRows=active(old), newRows=active(fresh)
  const earlier=fresh.map(({bar},i)=>({...old[i].bar,closeTime:nativeAudit.groups.get(bar.time).bar.closeTime}))
  const latest=[...nativeAudit.groups.values()].map(row=>row.bar)
  assert.deepEqual(compareInputs(latest,fresh.map(row=>row.bar),['time',...ohlcv]),[])
  for(const [i,row] of oldRows.entries())assert.equal(row.values[0],earlier[i+fixture.warmup].closeTime)
  for(const [i,row] of newRows.entries())assert.equal(row.values[0],latest[i+fixture.warmup].closeTime)
  const paired=parsePeriod(pairedObjects.messages,fixture.objectLogs.paired,spec.plots)
  assert.deepEqual(paired.bars,latest)
  for(const [i,row] of paired.rows.entries()){
    assert.equal(row.bar.time,newRows[i].bar.time)
    assert.deepEqual(row.values,newRows[i].values)
  }
  assert.deepEqual(recordedObjects(observedObjects.messages,fixture.timeframe,fixture.last),paired.objects)
  const changedNativeInputs=compareInputs(earlier,latest,quotes)
    .map(({time,field,tradingView,site})=>({time,field,before:tradingView,after:site}))
  const changedNativePlots=[]
  for(const [i,{bar,values}] of newRows.entries())for(const [j,value] of values.entries()){
    if(!sameNumericValue(value,oldRows[i].values[j]))changedNativePlots.push({time:bar.time,plot:spec.plots[j],before:oldRows[i].values[j],after:value})
  }
  const siteMinutes=site.lookup.get('2330-1').filter(bar=>bar.time>=fixture.first&&bar.time<siteBars.at(-1).closeTime)
  const siteAudit={metadata:nativeAudit.metadata,groups:new Map(siteBars.map(bar=>{
    const minutes=siteMinutes.filter(child=>child.time>=bar.time&&child.time<bar.closeTime)
    return [bar.time,{bar,minutes,count:minutes.length}]
  }))}
  const priorSiteInputs=compareInputs(earlier,siteBars,quotes)
  const latestSiteInputs=compareInputs(latest,siteBars,quotes)
  const minuteInputs=differencesInMinutes(nativeAudit,siteAudit)
  const nativeAggregation=aggregationDifferences(nativeAudit.groups),siteAggregation=aggregationDifferences(siteAudit.groups)
  const excluded=new Set([...latestSiteInputs.map(row=>row.time),...minuteInputs.map(row=>row.parent)])
  const sameSiteAudit=times.filter(time=>!excluded.has(time))
  const market30={...market,timeframe:fixture.timeframe}
  const libraries=[{...native.library,source:library.toString('utf8')}]
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const run=(bars,rows,objects)=>replayTrend(page,bars,rows,trendSource.toString('utf8'),market30,spec.plots,calendars,libraries,objects)
    const earlierReplay=await run(earlier,oldRows), latestReplay=await run(latest,newRows,paired.objects), siteReplay=await run(siteBars,newRows)
    const objectReplay=await replayTrend(page,paired.bars,paired.rows,pairedObjects.source,market30,spec.plots,calendars,libraries,paired.objects)
    const audit=(input)=>replayAudit(page,auditSource.toString('utf8'),input,market30,calendars)
    const nativeRequest=await audit(nativeAudit), siteRequest=await audit(siteAudit)
    const matchedSiteRequest=siteRequest.rows&&compareAudit(nativeAudit,siteRequest.rows,sameSiteAudit)
    const diagnostic={earlierReplay,latestReplay,siteReplay,objectReplay,nativeRequest:nativeRequest.record,siteRequest:siteRequest.record,matchedSiteRequest}
    const trendPassed=row=>row.status==='model'&&row.prepared&&row.rendered&&row.compared===360&&row.differences===0&&row.drawings.differences===0
    const objectsPassed=row=>trendPassed(row)&&row.recordedDrawings?.geometry.compared===50&&
      row.recordedDrawings.geometry.differences.length===0&&row.recordedDrawings.text.compared===6&&row.recordedDrawings.text.differences.length===0
    const verifiedSubset=trendPassed(earlierReplay)&&objectsPassed(latestReplay)&&objectsPassed(objectReplay)&&
      siteReplay.status==='model'&&siteAggregation.length===0&&nativeRequest.record.logs?.differences.length===0&&
      siteRequest.record.logs?.differences.length===0&&matchedSiteRequest?.differences.length===0&&sameSiteAudit.length>0
    const siteTrendComparedOnIdenticalInputs=latestSiteInputs.length===0
    const passed=verifiedSubset&&siteTrendComparedOnIdenticalInputs&&trendPassed(siteReplay)
    const summary={parents:times.length,minutes:{native:[...nativeAudit.groups.values()].reduce((n,row)=>n+row.count,0),site:siteMinutes.length},
      nativeRevisions:changedNativeInputs.length,nativePlotChanges:changedNativePlots.length,earlierSiteInputDifferences:priorSiteInputs.length,
      latestSiteInputDifferences:latestSiteInputs.length,minuteInputDifferences:minuteInputs.length,siteAggregationDifferences:siteAggregation.length,
      nativeAggregationDifferences:nativeAggregation.length,matchedSiteRequestParents:sameSiteAudit.length,
      siteTrendValueDifferences:siteReplay.differences??null}
    const report={runtime_sha256,fixture:manifest,method:'stock-intraday-zigzag-native-recaptures',inputs:{...inputs,recapture:sha(bytes),library:sha(library)},
      summary,changedNativeInputs,changedNativePlots,priorSiteInputs,latestSiteInputs,minuteInputs,nativeAggregation,siteAggregation,
      diagnostic,siteTrendComparedOnIdenticalInputs,verifiedSubset,passed}
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({verifiedSubset,passed,summary,runs:Object.fromEntries(Object.entries(diagnostic).map(([key,value])=>[key,value&&{
      status:value.status,message:value.message,differences:value.logs?.differences.length??value.differences?.length??value.differences,
      compared:value.logs?.compared??value.compared,drawings:value.drawings?.differences,
      text:value.recordedDrawings?.text.differences.length}]))}))
    if(!verifiedSubset)process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={auditRows}
