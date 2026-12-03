// Usage: node --experimental-strip-types scripts/pine-tsmc-fiscal-periods.cjs <preview> <Go test log> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,sameBar}=require('./pine-taiwan-earnings.cjs')
const {readCaptures,prepareSite}=require('./pine-taiwan-halts.cjs')

const manifest='pine-tv-tsmc-fiscal-periods-20261126.json'
const siteSnapshot='pine-site-tsmc-fiscal-periods-20261126.json'
const historyManifest='pine-tv-taiwan-halts-20261124.json'
const quarterManifest='pine-tv-tsmc-fiscal-statements-20261124.json'
const filings='internal/httpapi/pine_tsmc_filings.json'
const eps='internal/httpapi/pine_tsmc_financial_eps.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const input=file=>readFile(join(replayInputs,file))
const key=({field,period})=>field+'/'+period
const chartKeys=['time','closeTime','open','high','low','close','volume']
const matchedPeriods=new Set(['TOTAL_REVENUE','PRETAX_INCOME','NET_INCOME'].flatMap(field=>
  ['FY','TTM'].map(period=>key({field,period}))))

async function readCapture(fixture,spec,titles) {
  const program=fixture.programs[spec.program]
  const {source,raw}=await captureFiles({...spec,program})
  let fnv=2166136261
  for(let i=0;i<source.length;i++)fnv=Math.imul(fnv^source.charCodeAt(i),16777619)
  assert.equal((fnv>>>0).toString(16).padStart(8,'0'),program.editor_fnv32_lf,spec.id)
  const rows=parseChartExport(raw,titles)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return {spec,source,rows}
}

async function capture(fixture,spec,titles) {
  const result=await readCapture(fixture,spec,titles)
  result.rows=result.rows.map(({bar,values})=>{
    const closeTime=values.at(-2)
    assert.ok(closeTime>bar.time && values.at(-1)===bar.volume,spec.id)
    return {bar:{...bar,closeTime},values}
  })
  return result
}

function eventSeries(receipt,fixture) {
  assert.match(receipt,/--- PASS: TestPineTSMCFiscalPeriods \(/)
  const fields=new Set([...fixture.series.map(key),'PRETAX_INCOME/FQ'])
  const events=new Map()
  for(const match of receipt.matchAll(/PINE_TSMC_PERIOD_API (\w+) (\w+) (\[[^\r\n]*\])/g)){
    const [,field,period,json]=match, id=key({field,period})
    assert.ok(fields.has(id) && !events.has(id),id)
    const items=JSON.parse(json)
    assert.ok(items.every(({time,value},i)=>Number.isSafeInteger(time)&&Number.isSafeInteger(value)&&
      time>(items[i-1]?.time??0)),id)
    events.set(id,{kind:'financial',ticker:fixture.symbol,field,period,dataset:{unit:'TWD',items}})
  }
  assert.equal(events.size,fields.size)
  return events
}

function currentEvent(event,bar,gaps) {
  const point=event.dataset.items.findLast(point=>point.time<bar.closeTime)
  return gaps==='off'||point?.time>=bar.time?point:undefined
}

async function historicalPretax(events) {
  const manifestBytes=await input(quarterManifest)
  const spec=JSON.parse(manifestBytes).captures.find(row=>row.id==='hour-v6')
  const bytes=await input(spec.file)
  assert.equal(sha(bytes),spec.sha256)
  assert.equal(sha(spec.sourceLines.join('\n')),spec.source_sha256)
  const index=spec.columns.findIndex(row=>row.field==='PRETAX_INCOME'&&row.period==='FQ'&&row.gap==='on')
  assert.ok(index>=0)
  const event=events.get('PRETAX_INCOME/FQ')
  const rows=messagesFromCSV(bytes.toString('utf8')).filter(message=>message.startsWith('FIN|')).flatMap(message=>{
    const cells=message.split('|'), time=Number(cells[1]), amount=Number(cells[1+chartKeys.length+index])
    if(!Number.isFinite(amount)||time<Date.parse('2024-01-01'))return []
    const site=event.dataset.items.find(point=>point.time===time)?.value??null
    return [{time,site,tradingView:amount,matched:sameNumericValue(site,amount)}]
  })
  return {manifest:quarterManifest,manifest_sha256:sha(manifestBytes),file:spec.file,sha256:spec.sha256,rows}
}

function joinBars(sample,site) {
  const paired=[], exclusions=[]
  const firstSiteBar=site.bars[0].time
  const priorNativeHistory=sample.rows[0].bar.time<firstSiteBar
  for(const row of sample.rows){
    const local=site.bars[site.siteIndex.get(row.bar.time)]
    if(priorNativeHistory&&row.bar.time===firstSiteBar)exclusions.push({time:row.bar.time,reason:'different-history-start'})
    else if(sameBar(row.bar,local))paired.push(row)
    else exclusions.push({time:row.bar.time,reason:local?'different-candle':'missing-site-candle',
      ...(local&&{fields:chartKeys.filter(field=>local[field]!==row.bar[field])})})
  }
  return {paired,exclusions}
}

async function replayFirstBar(page,fixture,sample,site,calendars,events) {
  const {spec,source}=sample, titles=spec.columns
  const closeColumn=titles.indexOf('FFB_close_time'), indexColumn=titles.indexOf('FFB_index')
  const rows=sample.rows.filter(({values})=>values[indexColumn]!==null)
    .map(({bar,values})=>({bar:{...bar,closeTime:values[closeColumn]},values}))
  assert.equal(rows.length,spec.calc_bars_count)
  assert.ok(rows.every(({values},i)=>values[indexColumn]===i))
  assert.equal(rows[0].bar.time,spec.firstCalculatedTime)
  assert.equal(site.bars[0].time,spec.firstCalculatedTime)
  const {paired,exclusions}=joinBars({rows},site)
  assert.equal(paired[0].bar.time,spec.firstCalculatedTime)
  const market={symbol:fixture.symbol,timeframe:spec.timeframe,symbolInfo:site.symbolInfo,session:fixture.session}
  const series=['TOTAL_REVENUE/TTM','PRETAX_INCOME/FY'].map(id=>events.get(id))
  const run=await executeChart(page,source,site.bars,market,false,titles,[],series,'static',{},[],{calendars,reads:true})
  const checks=titles.map((column,index)=>{
    const points=new Map((run.plots?.[column]??[]).map(point=>[point.time,point]))
    return {column,...compareChartSeries(paired.map(({bar})=>points.get(bar.time)),paired,index,(a,b)=>a===b)}
  })
  return {id:spec.id,version:spec.version,timeframe:spec.timeframe,source_sha256:fixture.programs[spec.program].sha256,
    bars:paired.length,inputBars:site.bars.length,exclusions,status:run.status,message:run.message??null,checks,
    time:spec.firstCalculatedTime,first:Object.fromEntries(titles.map((name,index)=>[name,rows[0].values[index]])),
    second:Object.fromEntries(titles.map((name,index)=>[name,rows[1].values[index]]))}
}

async function replay(page,fixture,sample,site,calendars,events,titles) {
  const {spec,source}=sample, {paired,exclusions}=joinBars(sample,site)
  const market={symbol:fixture.symbol,timeframe:spec.timeframe,symbolInfo:site.symbolInfo,session:fixture.session}
  const bars=site.bars.filter(bar=>bar.time<=spec.last)
  const series=[...events.values()].filter(event=>event.period!=='FQ')
  const run=await executeChart(page,source,bars,market,false,titles,[],series,'static',{},[],{calendars,reads:true})
  const checks=[]
  for(const [index,column] of titles.entries()){
    const definition=fixture.series[index], event=definition&&events.get(key(definition))
    const points=new Map((run.plots?.[column]??[]).map(point=>[point.time,point]))
    const stats={column,matched:0,differentAmount:0,unavailable:0,extraSiteValue:0,missing:0,replayDifferences:0}
    for(const {bar,values} of paired){
      const native=values[index]
      const expected=event?currentEvent(event,bar,definition.gaps)?.value??null:
        column==='FP_volume'?bar.volume:bar.closeTime
      const actual=points.get(bar.time)
      if(expected===native)stats.matched++
      else {
        const reason=expected===null?'unavailable':native===null?'extraSiteValue':'differentAmount'
        stats[reason]++
        stats.firstSourceDifference??={time:bar.time,site:expected,tradingView:native,reason}
      }
      if(native===null)stats.missing++
      else stats.firstValid??=bar.time
      if(actual?.value!==expected){
        stats.replayDifferences++
        stats.firstReplayDifference??={time:bar.time,expected,actual:actual?.value??null,present:Boolean(actual)}
      }
    }
    checks.push(stats)
  }
  return {id:spec.id,version:spec.version,timeframe:spec.timeframe,source_sha256:fixture.programs[spec.program].sha256,
    bars:paired.length,inputBars:bars.length,exclusions,status:run.status,message:run.message??null,
    reads:run.reads??[],checks}
}

function observedUpdates(fixture,sample,site,events) {
  return fixture.series.flatMap((series,index)=>series.gaps==='on'?sample.rows.flatMap(({bar,values})=>{
    const native=values[index]
    if(native===null)return []
    const point=currentEvent(events.get(key(series)),bar,series.gaps)
    return [{id:key(series),bar:bar.time,event:point?.time??null,site:point?.value??null,
      tradingView:native,sameAmount:point?.value===native,sameChart:sameBar(bar,site.bars[site.siteIndex.get(bar.time)])}]
  }):[])
}

async function main() {
  const [dist,receiptPath,output]=process.argv.slice(2)
  assert.ok(dist&&receiptPath&&output,'Pass the preview, Go test log, and report path')
  const [raw,siteBytes,filingBytes,epsBytes,history,receipt]=await Promise.all([
    ...[manifest,siteSnapshot].map(input),readFile(filings),readFile(eps),input(historyManifest),readFile(receiptPath,'utf8'),
  ])
  const fixture=JSON.parse(raw), localFixture=JSON.parse(siteBytes), historyFixture=JSON.parse(history)
  assert.deepEqual([localFixture.cutoff,localFixture.existing_publications,localFixture.registered_overrides],['2026-11-24',[],0])
  const inputs={native:sha(raw),site:sha(siteBytes),filings:sha(filingBytes),eps:sha(epsBytes),history:sha(history)}
  for(const [marker,value] of [['INPUT',inputs.site],['FILINGS',inputs.filings],['EPS',inputs.eps]]){
    assert.equal(receipt.match(new RegExp('PINE_TSMC_PERIOD_'+marker+' ([a-f0-9]{64})'))?.[1],value,marker)
  }
  const events=eventSeries(receipt,fixture)
  const titles=[...fixture.series.map(row=>row.column),'FP_close_time','FP_volume']
  const [samples,preliminary,{native},quarters,limited]=await Promise.all([
    Promise.all(fixture.captures.map(spec=>capture(fixture,spec,titles))),
    capture(fixture,fixture.preliminary_capture,titles),readCaptures(historyFixture),historicalPretax(events),
    readCapture(fixture,fixture.first_bar_capture,fixture.first_bar_capture.columns),
  ])
  const daily=samples.find(row=>row.spec.id==='1D-v6')
  for(const sample of [...samples,preliminary].filter(row=>row.spec.timeframe==='1D'))assert.deepEqual(sample.rows,daily.rows,sample.spec.id)
  const site=await prepareSite(historyFixture,native)
  inputs.stock=site.hashes.stock
  inputs.calendar=site.hashes.calendar

  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], updates={}
    for(const sample of samples){
      const market=site.series.get(fixture.symbol+'/'+sample.spec.timeframe)
      const result=await replay(page,fixture,sample,market,site.calendars,events,titles)
      cases.push(result)
      if(sample.spec.version===6)updates[sample.spec.timeframe]=observedUpdates(fixture,sample,market,events)
    }
    const firstBar=await replayFirstBar(page,fixture,limited,site.series.get(fixture.symbol+'/60'),site.calendars,events)
    const totals=Object.fromEntries(['matched','differentAmount','unavailable','extraSiteValue','missing','replayDifferences'].map(name=>
      [name,cases.reduce((sum,row)=>sum+row.checks.reduce((subtotal,check)=>subtotal+check[name],0),0)]))
    const verified=fixture.series.filter(series=>series.period==='FH'||matchedPeriods.has(key(series)))
    const gapsChecks=fixture.series.filter(series=>series.period==='FH').map(series=>series.column)
    const missingSource=updates['60'].filter(row=>!row.sameChart).map(row=>({id:row.id,bar:row.bar}))
    const verifiedSubset=cases.every(row=>row.status==='model'&&row.bars>0&&verified.every(({column})=>
      row.checks.find(check=>check.column===column)?.matched===row.bars))&&
      quarters.rows.length===11&&quarters.rows.every(row=>row.matched)&&totals.replayDifferences===0&&
      totals.unavailable===0&&totals.extraSiteValue===0&&totals.differentAmount>0&&
      firstBar.status==='model'&&firstBar.checks.every(check=>check.differences===0)&&
      cases.every(row=>gapsChecks.every(column=>row.checks.find(check=>check.column===column)?.missing===row.bars))
    const report={fixture:manifest,method:'stock-fiscal-period-api-and-chart-replay',runtime_sha256,inputs,cutoff:localFixture.cutoff,
      symbol:fixture.symbol,session:fixture.session,cases,quarters,updates,totals,verifiedSubset,firstBar,
      matchedPeriods:[...matchedPeriods],unresolvedAmounts:['GROSS_PROFIT/FY','GROSS_PROFIT/TTM','OPER_INCOME/FY','OPER_INCOME/TTM','RETAINED_EARNINGS/FY'],
      missingIntradayCandleAtUpdates:missingSource}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({verifiedSubset,totals,cases:cases.map(({id,status,bars,exclusions})=>({id,status,bars,excluded:exclusions.length})),
      quarters:quarters.rows.filter(row=>row.matched).length,unpairedIntradayUpdates:missingSource.length,
      firstBar:{bars:firstBar.bars,status:firstBar.status,differences:firstBar.checks.filter(check=>check.differences>0)}}))
    if(!verifiedSubset)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
