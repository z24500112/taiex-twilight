// Usage: node --experimental-strip-types scripts/pine-taiwan-eps-fields.cjs <preview> <site-inputs> <report> [before-report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {readNativeTiming,readSiteEarnings}=require('../web/tests/browser/pine-native-earnings.cjs')
const {siteFeed}=require('./pine-taiwan-replay.cjs')
const {captureFiles,checkMetadata,logRows,marketOf,readClocks,record,sameBar,totals}=require('./pine-taiwan-earnings.cjs')

const fixtureName='pine-tv-taiwan-eps-fields-20261124.json'
const issuerFile='internal/httpapi/pine_tsmc_diluted_eps.json'
const auditFile='pine-taiwan-eps-statement-audit-20261124.json'
const sha=data=>createHash('sha256').update(data).digest('hex')
const dayString=time=>new Date(time+28800000).toISOString().slice(0,10)
const open=date=>Date.parse(date+'T09:00:00+08:00')
const nativeFrom={g:open('2024-05-10'),h:open('2024-05-16'),t:open('2024-05-01')}
const siteFrom={tactual:nativeFrom.t,tstandardized:open('2026-04-17')}

async function readChart(spec) {
  const {source,raw}=await captureFiles(spec)
  const messages=messagesFromCSV(raw.toString('utf8'))
  checkMetadata(messages,spec)
  const rows=logRows(messages,spec.columns,spec.tag)
  assert.equal(rows.size,spec.rows,spec.id)
  const candles=Array.from(rows.values(),row=>row.candle)
  assert.equal(candles[0].time,spec.first)
  assert.equal(candles.at(-1).time,spec.last)
  assert.ok(candles.every((bar,i)=>i===0 || bar.time>=candles[i-1].closeTime),spec.id)
  return {spec,source,rows,candles}
}

async function readFieldClocks(spec) {
  const {raw}=await captureFiles(spec)
  const messages=messagesFromCSV(raw.toString('utf8'))
  checkMetadata(messages,spec)
  const bounds=new Map(messages.filter(s=>s.startsWith('TWEFIELDBOUND|')).map(s=>s.split('|').slice(1).map(Number)))
  assert.deepEqual(Array.from(bounds.keys()).sort((a,b)=>a-b),[1,5,15])
  const series=new Map(spec.columns.map(key=>[key,new Map()]))
  const pulses=messages.filter(s=>s.startsWith(spec.tag+'|'))
  assert.equal(pulses.length,spec.rows)
  for(const line of pulses) {
    const [,times,values,span]=line.split('|')
    const [time,end]=times.split(',').map(Number), width=Number(span)
    if(time===bounds.get(width))continue
    assert.equal(end-time,width*60000,line)
    const date=dayString(time)
    for(const [i,cell] of values.split(',').entries()) {
      if(cell==='NaN')continue
      const value=Number(cell), column=spec.columns[i], days=series.get(column)
      assert.ok(Number.isFinite(value))
      const previous=days.get(date)
      if(previous)assert.equal(previous.value,value,line)
      if(!previous || width<previous.width)days.set(date,{date,time,value,width})
    }
  }
  return Object.fromEntries(Array.from(series,([column,days])=>[column,
    Array.from(days.values()).sort((a,b)=>a.time-b.time)]))
}

function observedPoint({date,time,value}) {
  return {time,value,historicalOpenTime:open(date),historicalIntradayTime:time}
}

async function standardizedSite(clock) {
  const raw=await readFile(path.resolve(replayInputs,'..',issuerFile))
  const filings=JSON.parse(raw)
  const inputs=filings.map(f=>{
    const value=Math.round(1e4*f.earnings_thousands_twd/f.diluted_weighted_shares_thousands)/1e4
    const time=Date.parse(f.accepted_at), historicalIntradayTime=Date.parse(f.historical_intraday)
    const reference=clock.find(c=>c.date===f.announcement_date)
    assert.ok(time>historicalIntradayTime && reference?.time===historicalIntradayTime,f.period)
    assert.ok(sameNumericValue(value,reference.value),f.period)
    return {time,value,availableAt:time,historicalOpenTime:open(f.announcement_date),historicalIntradayTime}
  })
  return {inputs,source:issuerFile,source_sha256:sha(raw),filings}
}

function datasets(fixture,series) {
  return fixture.issuers.flatMap(([prefix,ticker])=>['actual','estimate','standardized'].map(field=>
    ({kind:'earnings',ticker,field,dataset:{unit:'TWD/share',items:series[prefix+field]??[]}})))
}

async function compareChart(page,sample,chart,events,from,calendars,site=false) {
  const {spec,source,rows}=sample
  const run=await executeChart(page,source,chart,marketOf(spec),false,[],[],events,'static',{},[],{logs:true,reads:true,calendars})
  const checks={}, exclusions={inputs:0,context:0,earlier:0}
  const result={status:run.status,message:run.message,checks,exclusions,reads:run.reads}
  if(run.status!=='model')return result
  const outputs=logRows(pineMessages(run.logs,/^TWEFIELD\|/),spec.columns,spec.tag)
  const indices=new Map(chart.map((bar,i)=>[bar.time,i]))
  const expected=Array.from(rows.values())
  for(const [j,{candle,values}] of expected.entries()) {
    const i=indices.get(candle.time)
    if(i===undefined || !sameBar(candle,chart[i])){exclusions.inputs++;continue}
    if(!i || !j || !sameBar(expected[j-1].candle,chart[i-1]) ||
      (site && /^\d+$/.test(spec.timeframe) && expected[j+1]?.candle.time!==chart[i+1]?.time)){
      exclusions.context++
      continue
    }
    for(const [key,value] of Object.entries(values)) {
      const start=from[key.slice(0,-2)]
      if(start===undefined)continue
      if(candle.time<start){exclusions.earlier++;continue}
      record(checks,key,candle.time,value,outputs.get(candle.time)?.values[key])
    }
  }
  return result
}

function annualAndQuarterlyValues(statement) {
  return statement.candles.flatMap(({time})=>{
    const rows=Object.entries(statement.rows.get(time).values).filter(([column,value])=>column.endsWith('S') && value!==null)
    return rows.length?[{time,values:Object.fromEntries(rows)}]:[]
  })
}

async function auditOtherIssuers(fixture,previous,series,statements) {
  const [raw,siteRaw]=await Promise.all([readFile(path.join(replayInputs,auditFile)),
    readFile(path.join(replayInputs,'pine-site-taiwan-earnings-20261124.json'),'utf8')])
  const {reports}=JSON.parse(raw), local=JSON.parse(siteRaw.replace(/^\uFEFF/,'')).rows
  const checks=reports.map(f=>{
    const [prefix]=fixture.issuers.find(([,ticker])=>ticker===f.ticker)
    const symbol=f.ticker.split(':')[1]
    const periods=previous.disclosures.announcements.filter(r=>r.symbol===symbol)
    const idx=periods.findIndex(r=>r.period===f.period)
    assert.ok(idx>=0,f.period)
    const nextPeriod=periods[idx+1]?.period??'2026-12-31'
    const points=series[prefix+'actual'].filter(row=>{
      const date=dayString(row.historicalOpenTime)
      return date>f.period && date<nextPeriod
    })
    assert.equal(points.length,1,f.period)
    const [actual]=points
    const standardized=series[prefix+'standardized'].find(row=>row.historicalOpenTime===actual.historicalOpenTime)
    const quarter=statements.find(row=>dayString(row.time).slice(0,7)===f.period.slice(0,7))
    const basic=Math.round(1e4*f.earnings_thousands_twd/f.basic_weighted_shares_thousands)/1e4
    const diluted=Math.round(1e4*f.earnings_thousands_twd/f.diluted_weighted_shares_thousands)/1e4
    const site=local.find(r=>r.period===f.period && r.symbol===symbol)
    assert.ok(standardized && quarter && site,f.period)
    assert.equal(site.amount,f.basic_reported)
    return {...f,siteBasic:site.amount,filingBasicAtFourPlaces:basic,filingDilutedAtFourPlaces:diluted,
      nativeActual:actual.value,nativeStandardized:standardized.value,nativeFinancialBasic:quarter.values[prefix+'BASICFQS'],
      nativeFinancialDiluted:quarter.values[prefix+'DILUTEDFQS'],nativeReportDate:dayString(actual.historicalOpenTime),
      mopsPublishedAt:periods[idx].publishedAt}
  })
  return {fixture:auditFile,fixture_sha256:sha(raw),checks}
}

async function main() {
  const [dist,siteInputs,output,beforeReport]=process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const raw=await readFile(path.join(replayInputs,fixtureName)), fixture=JSON.parse(raw)
  const previous=JSON.parse(await readFile(path.join(replayInputs,'pine-tv-taiwan-earnings-20261124.json'),'utf8'))
  const [samples,clocks,timing,actual,{createPineFeed}]=await Promise.all([
    Promise.all(fixture.captures.map(readChart)),readFieldClocks(fixture.clocks),readNativeTiming(),readClocks(previous),
    import('../web/src/pine-feed.ts'),
  ])
  const tactual=await readSiteEarnings(timing)
  const standardized=await standardizedSite(clocks.tstandardized)
  const nativeSeries={gactual:actual.items.g,hactual:actual.items.h,tactual,
    ...Object.fromEntries(Object.entries(clocks).map(([key,events])=>[key,events.map(observedPoint)]))}
  const siteSeries={tactual,tstandardized:standardized.inputs}
  const from=Object.fromEntries(Object.keys(nativeSeries).map(key=>[key,nativeFrom[key[0]]]))
  const chartSamples=samples.filter(row=>row.spec.tag==='TWEFIELD'), statements=samples.find(row=>row.spec.tag==='TWESTATEMENT')
  const statementObservations=annualAndQuarterlyValues(statements)
  const otherIssuers=await auditOtherIssuers(fixture,previous,nativeSeries,statementObservations)
  const siteHashes={}
  const {feed,calendars}=await siteFeed(siteInputs,chartSamples[0].spec,siteHashes,createPineFeed)
  try {
    const siteCharts=new Map()
    for(const {spec:{symbol,timeframe}} of chartSamples) {
      if(!siteCharts.has(timeframe))siteCharts.set(timeframe,await feed.loadRange({symbol,timeframe},{}))
    }
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of chartSamples) {
        const {spec,candles}=sample
        const native=await compareChart(page,sample,candles,datasets(fixture,nativeSeries),from,calendars)
        const site=await compareChart(page,sample,siteCharts.get(spec.timeframe).filter(bar=>bar.time<=candles.at(-1).time),
          datasets(fixture,{...nativeSeries,...siteSeries}),siteFrom,calendars,true)
        const summarize=({status,message,checks})=>({status,message,...totals(Object.values(checks)),
          differencesBySeries:Object.fromEntries(Object.entries(checks).filter(([,c])=>c.differences)
            .map(([key,c])=>[key,c.examples[0]]))})
        console.log(JSON.stringify({id:spec.id,native:summarize(native),site:summarize(site)}))
        cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,native,site})
      }
      const summary=Object.fromEntries(['native','site'].map(lane=>[lane,
        totals(cases.flatMap(c=>Object.values(c[lane].checks)))]))
      const fixture_sha256=sha(raw)
      let regression
      if(beforeReport) {
        const before=JSON.parse(await readFile(beforeReport,'utf8'))
        assert.equal(before.fixture_sha256,fixture_sha256)
        assert.notEqual(before.runtime_sha256,runtime_sha256)
        for(const lane of ['native','site']) {
          assert.equal(before.summary[lane].compared,summary[lane].compared)
          assert.equal(before.summary[lane].missing,summary[lane].missing)
        }
        regression={runtime_sha256:before.runtime_sha256,summary:before.summary}
      }
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256,clocks,from,siteFrom,siteHashes,
        standardizedSource:standardized,statementObservations,otherIssuers,cases,summary,regression}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(c=>c.native.status!=='model'||c.site.status!=='model'||Object.keys(c.native.checks).length!==36) ||
        Object.values(summary).some(row=>!row.compared || row.differences))process.exitCode=1
    })
  } finally {
    feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
