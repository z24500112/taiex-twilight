// Usage: node --experimental-strip-types scripts/pine-taiwan-financial-eps.cjs <preview> <site-inputs> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {siteFeed}=require('./pine-taiwan-replay.cjs')
const {captureFiles,checkMetadata,logRows,marketOf,record,sameBar,totals}=require('./pine-taiwan-earnings.cjs')

const fixtureName='pine-tv-taiwan-financial-eps-20261124.json'
const siteSnapshot='pine-site-tsmc-financial-components-20261125.json'
const filingFile='internal/httpapi/pine_tsmc_financial_eps.json'
const sha=data=>createHash('sha256').update(data).digest('hex')
const dateString=time=>new Date(time+28_800_000).toISOString().slice(0,10)
const usClock=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',timeZoneName:'longOffset'})
const taiwanDay=time=>Date.parse(time+'T00:00:00+08:00')

async function readCapture(spec,columns) {
  const {source,raw}=await captureFiles(spec)
  const titles=spec.format==='chart-csv'?['FE_TIME_CLOSE',...columns.map(key=>'FE_'+key)]:[]
  let rows
  if(titles.length) {
    rows=new Map(parseChartExport(raw,titles,{allowExtra:true}).map(({bar,values:[closeTime,...values]})=>
      [bar.time,{candle:{...bar,closeTime},values:Object.fromEntries(columns.map((column,i)=>[column,values[i]]))}]))
  } else {
    const messages=messagesFromCSV(raw.toString('utf8'))
    checkMetadata(messages,spec)
    rows=logRows(messages,columns,spec.tag)
  }
  const candles=Array.from(rows.values(),row=>row.candle)
  assert.equal(candles.length,spec.rows,spec.id)
  assert.equal(candles[0].time,spec.first,spec.id)
  assert.equal(candles.at(-1).time,spec.last,spec.id)
  assert.ok(candles.every((bar,i)=>bar.closeTime>bar.time && (i===0 || bar.time>=candles[i-1].closeTime)),spec.id)
  return {spec,source,titles,rows,candles}
}

function capturedEvents(clock,series) {
  const source={}
  for(const {name} of series) {
    source[name]=Array.from(clock.rows.values()).filter(({values})=>values[name+'S']!==null)
      .map(({candle,values})=>({time:candle.time,value:values[name+'S']}))
  }
  return source
}

function fiscalClock(day) {
  const offset=usClock.formatToParts(new Date(day+'T12:00:00Z')).find(part=>part.type==='timeZoneName').value
  return Date.parse(day+'T00:00:00'+offset.slice(3))
}

async function readSiteEvents(dir, native, hashes) {
  const pricesFile='2330-days.csv'
  const [filingRaw,localRaw,pricesRaw]=await Promise.all([
    readFile(path.resolve(replayInputs,'..',filingFile)),
    readFile(path.join(replayInputs,siteSnapshot)),readFile(path.join(dir,pricesFile)),
  ])
  hashes[pricesFile]=sha(pricesRaw)
  const filings=JSON.parse(filingRaw), snapshot=JSON.parse(localRaw)
  assert.equal(snapshot.filings_sha256,sha(filingRaw))
  const marketDays=pricesRaw.toString('utf8').trim().split(/\r?\n/).slice(1).map(line=>line.split(',')[1])
  const events=Object.fromEntries(['tBFQ','tDFQ','tBFY','tDFY'].map(name=>[name,snapshot.points[name]]))
  const checks=[], uncaptured=[]
  const end=taiwanDay(snapshot.as_of)+86_400_000
  for(const f of filings) {
    const yearly=f.period==='FY'
    const records=snapshot.numerators.filter(row=>yearly?row.date.slice(0,4)===f.date.slice(0,4):row.date===f.date)
    assert.equal(records.length,yearly?4:1,f.date)
    const profit=records.reduce((sum,row)=>sum+row.profit_twd,0)
    assert.equal(profit,f.earnings_thousands_twd*1000,f.date)
    const tradingDay=marketDays.filter(date=>date<=f.date).sort().at(-1)
    assert.ok(tradingDay && tradingDay.slice(0,7)===f.date.slice(0,7))
    assert.ok(Date.parse(f.accepted_at)<end)
    const time=fiscalClock(tradingDay)
    assert.ok(Number.isSafeInteger(time))
    for(const basis of ['B','D']) {
      const name='t'+basis+f.period
      const value=events[name].find(point=>point.time===time)?.value
      assert.ok(Number.isFinite(value))
      const nativePoint=native[name].find(point=>dateString(point.time)===tradingDay)
      if(!nativePoint) {
        uncaptured.push({name,periodEnd:f.date,time,value,reason:'earlier than the original 60-minute reference'})
        continue
      }
      assert.equal(time,nativePoint.time,f.date+' '+name+' fiscal clock')
      checks.push({name,periodEnd:f.date,tradingDay,acceptedAt:f.accepted_at,time,profit,siteValue:value,
        nativeTime:nativePoint.time,nativeValue:nativePoint.value,sameSourceValue:sameNumericValue(value,nativePoint.value),
        statement:f.statement})
    }
  }
  return {events,checks,uncaptured,filingFile,filing_sha256:sha(filingRaw),siteSnapshot,site_sha256:sha(localRaw)}
}

function activeEvent(points,end) {
  return points?.findLast(point=>point.time<end)
}

function readResults(run,sample) {
  if(!sample.titles.length)return logRows(pineMessages(run.logs,/^TWFINEPS\|/),
    Object.keys(sample.rows.values().next().value.values),sample.spec.tag)
  const rows=new Map()
  for(const title of sample.titles)for(const point of run.plots?.[title]??[]){
    if(!rows.has(point.time))rows.set(point.time,{values:{}})
    rows.get(point.time).values[title.slice(3)]=point.value
  }
  return rows
}

async function replay(page,sample,chart,fixture,native,series,calendars,site=false) {
  const events=fixture.series.map(({name,ticker,field,period})=>({kind:'financial',ticker,field,period,
    dataset:{unit:'TWD/share',items:series[name]}}))
  const run=await executeChart(page,sample.source,chart,marketOf(sample.spec),false,sample.titles,[],events,'static',{},[],
    {logs:true,reads:true,calendars})
  const checks={}, sourceDifferences={}, excluded={inputs:0,earlier:0,initial:0}
  const result={status:run.status,message:run.message,checks,sourceDifferences,excluded}
  if(run.status!=='model')return result
  const outputs=readResults(run,sample), indices=new Map(chart.map((bar,i)=>[bar.time,i]))
  for(const [time,{candle,values}] of sample.rows) {
    const index=indices.get(time), output=outputs.get(time)
    if(index===undefined || !sameBar(candle,chart[index])){excluded.inputs++;continue}
    if(index===0){excluded.initial++;continue}
    if(sample.titles.length && output?.values.TIME_CLOSE!==candle.closeTime)
      throw Error('Executed v4 time_close differs at '+time)
    for(const [key,wanted] of Object.entries(values)){
      const name=key.slice(0,-1)
      if(site && !/^t[BD]F[QY]$/.test(name))continue
      const reference=activeEvent(native[name],candle.closeTime)
      if(!reference && (site || wanted!==null)){excluded.earlier++;continue}
      let checksForSource=checks
      if(site) {
        const available=activeEvent(series[name],candle.closeTime)
        if(!available){excluded.earlier++;continue}
        if(available.time!==reference.time){excluded.earlier++;continue}
        if(!sameNumericValue(available.value,reference.value))checksForSource=sourceDifferences
      }
      record(checksForSource,key,time,wanted,output?.values[key])
    }
  }
  return result
}

async function main() {
  const [dist,siteInputs,output]=process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const raw=await readFile(path.join(replayInputs,fixtureName)), fixture=JSON.parse(raw)
  const [samples,{createPineFeed}]=await Promise.all([
    Promise.all(fixture.captures.map(spec=>readCapture(spec,fixture.columns))),import('../web/src/pine-feed.ts'),
  ])
  const clock=samples.find(x=>x.spec.id==='60-v6')
  const native=capturedEvents(clock,fixture.series), hashes={}
  const {checks:sourceChecks,uncaptured,events,...siteEvidence}=await readSiteEvents(siteInputs,native,hashes)
  const site={...native,...events}
  const {feed,calendars}=await siteFeed(siteInputs,clock.spec,hashes,createPineFeed)
  const siteCharts=new Map()
  try {
    for(const {timeframe,symbol} of fixture.captures)if(!siteCharts.has(timeframe))
      siteCharts.set(timeframe,await feed.loadRange({symbol,timeframe},{}))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec,candles}=sample
        const archived=sample===clock?undefined:await replay(page,sample,candles,fixture,native,native,calendars)
        const filed=await replay(page,sample,candles,fixture,native,site,calendars,true)
        const measured=await replay(page,sample,siteCharts.get(spec.timeframe).filter(bar=>bar.time<=candles.at(-1).time),
          fixture,native,site,calendars,true)
        cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,archived,filed,site:measured})
        const slim=result=>result?{status:result.status,message:result.message,matched:totals(Object.values(result.checks)),
          differences:Object.fromEntries(Object.entries(result.checks).filter(([,c])=>c.differences)
            .map(([key,c])=>[key,c.examples[0]])),sourceDifferences:totals(Object.values(result.sourceDifferences))}:undefined
        console.log(JSON.stringify({id:spec.id,archived:slim(archived),filed:slim(filed),site:slim(measured)}))
      }
      const summary=Object.fromEntries(['archived','filed','site'].map(lane=>[lane,{
        ...totals(cases.flatMap(c=>Object.values(c[lane]?.checks??{}))),
        sourceDifferences:totals(cases.flatMap(c=>Object.values(c[lane]?.sourceDifferences??{}))),
      }]))
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256:sha(raw),clock:clock.spec.file,siteEvidence,sourceChecks,uncaptured,
        siteHashes:hashes,observedEvents:native,cases,summary}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(c=>[c.archived,c.filed,c.site].some(r=>r && r.status!=='model')) ||
        Object.values(summary).some(row=>!row.compared||row.differences))process.exitCode=1
    })
  } finally {
    feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
