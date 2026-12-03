const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV}=require('../web/tests/browser/pine-logs.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {parseRows,replay}=require('./pine-taiwan-strategy-replay.cjs')
const {reportFeed}=require('./pine-taiwan-hour-data.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')
const {applyDailyRefresh,dailyRefreshFromAPI}=require('./pine-taiwan-lower-timeframes.cjs')

const manifest='pine-tv-taiwan-risk-20261125.json'
const tag='TWRK', sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))

async function checked(spec){
  const bytes=await read(spec.file)
  assert.equal(sha(bytes),spec.sha256,spec.file)
  return bytes
}

async function readSample(spec,program){
  const [code,blob]=await Promise.all([checked(program),checked(spec)])
  const source=code.toString(), raw=gunzipSync(blob)
  assert.equal(source.split('\n')[0],'//@version='+program.version,spec.id)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  if(spec.format==='chart-csv'){
    const chart=parseChartExport(raw,spec.columns)
    assert.equal(chart.length,spec.rows,spec.id)
    return {spec,source,chart:chart.filter(({bar})=>bar.time>=spec.first&&bar.time<=spec.last)}
  }
  const text=raw.toString(), messages=spec.format==='ax-logs'?text.trimEnd().split(/\r?\n/):messagesFromCSV(text)
  assert.equal(messages.length,spec.rows,spec.id)
  return {spec,source,sourceHash:program.sha256,rows:parseRows(messages,tag)}
}

async function replayLegacy(page,sample,bars,market){
  const {spec,source,chart}=sample
  assert.equal(chart.length,bars.length,spec.id)
  for(const [i,{bar}] of chart.entries()){
    for(const field of ['time','open','high','low','close','volume'])assert.equal(bar[field],bars[i][field],spec.id+' '+field)
  }
  const run=await executeChart(page,source,bars,market,false,spec.columns,[],[],'static',{},[],{replayStartAt:Date.parse(spec.captured)})
  if(run.status!=='model')return {id:spec.id,status:run.status,message:run.message}
  const checks={}
  for(const [i,title] of spec.columns.entries()){
    const values=new Map(run.plots[title]?.map(({time,value})=>[time,value]))
    for(const {bar,values:expected} of chart)record(checks,title,bar.time,expected[i],values.get(bar.time))
  }
  return {id:spec.id,version:spec.version,chartBars:chart.length,status:run.status,checks,totals:totals(Object.values(checks))}
}

async function checkDiagnostic(page,spec,program,bars,market){
  const source=(await checked(program)).toString()
  const run=await executeChart(page,source,bars,market,false,[],[],[],'static')
  const matched=run.status==='diagnostic'&&run.message?.includes(spec.message)
  return {id:spec.id,version:program.version,expected:spec.message,nativeLine:spec.line,nativeColumn:spec.column,status:run.status,message:run.message,matched}
}

async function main(){
  const [dist,output,receiptFile,dailyReceipt,previous]=process.argv.slice(2)
  assert.ok(dist&&output&&receiptFile&&dailyReceipt,'Pass a preview build, report path, and hourly and daily site API receipts')
  const manifestBytes=await read(manifest), fixture=JSON.parse(manifestBytes)
  const [dayBytes,hourBytes,calendarBytes,receipt,samples,{createPineFeed}]=await Promise.all([
    checked(fixture.daily),checked(fixture.hourly),checked(fixture.calendar),readFile(receiptFile,'utf8'),
    Promise.all(fixture.captures.map(spec=>readSample(spec,fixture.sources[spec.id]))),import('../web/src/pine-feed.ts'),
  ])
  const receiptDigest=sha(receipt.split(/\r?\n/).map(line=>line.match(/PINE_HOUR_(?:API|INPUT) .*$/)?.[0]).filter(Boolean).join('\n'))
  assert.equal(receiptDigest,fixture.receipt_sha256)
  const inputs={native:sha(manifestBytes),daily:fixture.daily.sha256,hourly:fixture.hourly.sha256,calendar:fixture.calendar.sha256,receipt:receiptDigest}
  const refresh=await dailyRefreshFromAPI(dailyReceipt,inputs)
  const before=previous&&previous!=='--baseline'?JSON.parse(await readFile(previous,'utf8')):undefined
  if(before)assert.deepEqual(before.inputs,inputs,'Baseline uses the same native and site data')
  const daily=JSON.parse(gunzipSync(dayBytes)), hourly=JSON.parse(gunzipSync(hourBytes)), calendar=JSON.parse(calendarBytes)
  applyDailyRefresh(daily.daily,refresh)
  const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
  const dailyFeed=siteFeed(daily,calendar,createPineFeed)
  const hourlyFeed=reportFeed(hourly,{cutoff:hourly.cutoff,site:fixture.hourly},receipt,createPineFeed)
  const lanes=new Map()
  try{
    const {symbol,session}=fixture
    // The intraday candle receipt has the instrument code. Use the pinned
    // site price-grid reference for this same instrument and tick tier.
    const symbolInfo=await dailyFeed.lookupSymbolInfo(symbol)
    assert.equal(symbolInfo.mintick,fixture.mintick)
    assert.equal(symbolInfo.timezone,fixture.timezone)
    await Promise.all([['1D',dailyFeed],['60',hourlyFeed]].map(async ([timeframe,feed])=>{
      const market={symbol,timeframe,session,symbolInfo}
      const bars=await feed.loadRange(market,{})
      assert.ok(bars.length&&bars.every(bar=>!bar.forming))
      lanes.set(timeframe,{market,bars})
    }))
    await withPineBrowser(dist,async (page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec}=sample, {market,bars}=lanes.get(spec.timeframe)
        const window=bars.filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
        assert.deepEqual([window[0]?.time,window.at(-1)?.time,window.length],[spec.first,spec.last,spec.bars],spec.id)
        const result=spec.format==='chart-csv'?await replayLegacy(page,sample,window,market):
          await replay(page,sample,window,market,calendars,tag,{replayStartAt:Date.parse(spec.captured),props:spec.properties?.values})
        const row={...result,kind:spec.kind,timeframe:spec.timeframe,properties:spec.properties?.values}
        cases.push(row)
        console.log(JSON.stringify({id:row.id,status:row.status,trades:[row.nativeTrades,row.siteTrades],totals:row.totals,
          first:Object.entries(row.checks??{}).filter(([,check])=>check.differences).map(([key,check])=>[key,check.differences,check.examples[0]]),message:row.message}))
      }
      const {market,bars}=lanes.get('1D')
      const diagnostics=[]
      for(const spec of fixture.diagnostics)diagnostics.push(await checkDiagnostic(page,spec,fixture.sources[spec.id],bars.slice(-16),market))
      const summary={...totals(cases.flatMap(row=>row.totals?[row.totals]:[])),
        nativeTrades:cases.reduce((n,row)=>n+(row.nativeTrades??0),0),
        passed:cases.filter(row=>row.status==='model'&&row.totals.differences===0).length,
        diagnosed:diagnostics.filter(row=>row.matched).length}
      const passed=summary.passed===samples.length&&summary.diagnosed===diagnostics.length
      const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary}
      await writeFile(output,JSON.stringify({runtime_sha256,fixture:manifest,inputs,cases,diagnostics,missing:fixture.pending,summary,baseline,passed},null,2)+'\n')
      console.log(JSON.stringify({summary,diagnostics,passed}))
      if(!passed&&previous!=='--baseline')process.exitCode=1
    })
  }finally{
    dailyFeed.destroy()
    hourlyFeed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
