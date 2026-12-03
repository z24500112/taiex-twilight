// Usage: node --experimental-strip-types scripts/pine-taiwan-earnings.cjs <preview> <site-inputs> <report> [before-report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {parseChartExport,executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {readNativeTiming,readSiteEarnings} = require('../web/tests/browser/pine-native-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-earnings-20261124.json'
const siteEpsName = 'pine-site-taiwan-earnings-20261124.json'
const chartFields = ['time','closeTime','open','high','low','close','volume']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const localDay = time => new Date(time+8*3_600_000).toISOString().slice(0,10)
const sessionOpen = date => Date.parse(date+'T09:00:00+08:00')
const completeFrom = {g:0,h:sessionOpen('2024-04-01'),t:sessionOpen('2024-05-01')}

function cells(text,names) {
  const list=text.split(',')
  assert.equal(list.length,names.length,text)
  return Object.fromEntries(names.map((name,i)=>{
    const value=/^NaN?$/i.test(list[i]) ? null : Number(list[i])
    assert.ok(list[i] && (value===null || Number.isFinite(value)),list[i])
    return [name,value]
  }))
}

function logRows(messages,columns,tag='TWEPS') {
  const rows=new Map()
  for(const message of messages) {
    if(!message.startsWith(tag+'|'))continue
    const [,prices,values]=message.split('|')
    const candle=cells(prices,chartFields)
    assert.ok(chartFields.slice(0,-1).every(key=>Number.isFinite(candle[key])) && candle.closeTime>candle.time &&
      !rows.has(candle.time),message)
    rows.set(candle.time,{candle,values:cells(values,columns)})
  }
  return rows
}

async function captureFiles({file,csv_sha256,program}) {
  const [raw,text]=await Promise.all([readFile(path.join(replayInputs,file)),
    readFile(path.join(replayInputs,program.file),'utf8')])
  const bytes=gunzipSync(raw)
  const source=text.replaceAll('\r\n','\n').trimEnd()
  assert.equal(sha(bytes),csv_sha256,file)
  assert.equal(sha(source),program.sha256,program.file)
  return {raw:bytes,source}
}

function checkMetadata(messages,capture) {
  const meta=messages.filter(s=>s.startsWith((capture.meta??'TWEMETA')+'|'))
  assert.equal(meta.length,1,capture.id)
  const [,symbol,frame,timezone,session,currency,tick]=meta[0].split('|')
  assert.deepEqual([symbol,/^[DWM]$/.test(frame)?'1'+frame:frame,timezone,session,currency,Number(tick)],
    [capture.symbol,capture.timeframe,capture.timezone,capture.session,capture.currency,capture.mintick],capture.id)
}

function sameBar(native,site) {
  return !!site && chartFields.every(field=>native[field]===site[field])
}

function checkBounds(bars,capture) {
  assert.equal(bars.length,capture.bars,capture.id)
  assert.equal(bars[0].time,capture.first,capture.id)
  assert.equal(bars.at(-1).time,capture.last,capture.id)
  assert.ok(bars.every((bar,i)=>i===0 || (bar.time>bars[i-1].time &&
    (bars[i-1].closeTime===undefined || bar.time>=bars[i-1].closeTime))),capture.id)
}

async function readCaptures(fixture) {
  const files=await Promise.all(fixture.captures.map(async spec=>({spec,...await captureFiles(spec)})))
  const results=new Map()
  for(const {spec,raw,source} of files.filter(f=>f.spec.format==='pine-logs')) {
    const messages=messagesFromCSV(raw.toString('utf8'))
    checkMetadata(messages,spec)
    const rows=logRows(messages,fixture.columns)
    checkBounds(Array.from(rows.values(),row=>row.candle),spec)
    results.set(spec.id,{spec,source,rows,excludedInputs:[]})
  }
  for(const {spec,raw,source} of files.filter(f=>f.spec.format==='chart-csv')) {
    const titles=fixture.columns.map(name=>'TWE_'+name)
    const parsed=parseChartExport(raw,titles,{allowExtra:true})
    checkBounds(parsed.map(row=>row.bar),spec)
    const clock=Array.from(results.values()).find(row=>row.spec.version===6 &&
      row.spec.symbol===spec.symbol && row.spec.timeframe===spec.timeframe).rows
    const rows=new Map(), excludedInputs=[]
    for(const {bar,values} of parsed) {
      const known=clock.get(bar.time)?.candle
      const candle={...bar,closeTime:known?.closeTime}
      if(!sameBar(candle,known)){
        excludedInputs.push({time:bar.time,reason:known?'different OHLCV':'missing closeTime'})
        continue
      }
      rows.set(bar.time,{candle,values:Object.fromEntries(fixture.columns.map((name,i)=>[name,values[i]]))})
    }
    results.set(spec.id,{spec,source,rows,excludedInputs})
  }
  return fixture.captures.map(spec=>results.get(spec.id))
}

async function readClocks(fixture) {
  const {raw}=await captureFiles(fixture.clocks)
  const messages=messagesFromCSV(raw.toString('utf8'))
  checkMetadata(messages,fixture.clocks)
  const bounds=new Map(messages.filter(m=>m.startsWith('TWEBOUND|'))
    .map(m=>m.split('|').slice(1).map(Number)))
  assert.deepEqual(Array.from(bounds.keys()).sort((a,b)=>a-b),[5,15])
  const pulses=messages.filter(m=>m.startsWith('TWEPS|'))
  assert.equal(pulses.length,fixture.clocks.bars)
  const observed={g:new Map(),h:new Map()}
  for(const message of pulses) {
    const [,stamp,series,span]=message.split('|')
    const {time,closeTime}=cells(stamp,['time','closeTime']), width=Number(span)
    if(time===bounds.get(width))continue
    assert.equal(closeTime-time,width*60_000,message)
    const values=cells(series,['gOn','gOff','hOn','hOff'])
    for(const [prefix,days] of Object.entries(observed)) {
      const value=values[prefix+'On']
      assert.equal(value,values[prefix+'Off'],message)
      if(value===null)continue
      const date=localDay(time), old=days.get(date)
      if(old)assert.equal(old.value,value,message)
      if(!old || width<old.width)days.set(date,{date,width,time,closeTime,value})
    }
  }
  const items={}, clocks={}
  for(const [prefix,days] of Object.entries(observed)) {
    assert.equal(days.size,12,prefix)
    clocks[prefix]=Array.from(days.values()).sort((a,b)=>a.time-b.time)
    items[prefix]=clocks[prefix].map(({date,time,value})=>({time,value,historicalOpenTime:sessionOpen(date),
      historicalIntradayTime:time}))
  }
  return {items,clocks}
}

async function auditSiteEPS(fixture,clocks) {
  const bytes=await readFile(path.join(replayInputs,siteEpsName))
  const snapshot=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''))
  const byPeriod=new Map(snapshot.rows.map(row=>[[row.symbol,row.period].join('/'),row]))
  const checks=[]
  for(const [prefix,ticker] of fixture.issuers.filter(([prefix])=>prefix!=='t')) {
    const symbol=ticker.split(':')[1]
    const announcements=fixture.disclosures.announcements.filter(row=>row.symbol===symbol)
    assert.equal(clocks[prefix].length,announcements.length,symbol)
    for(const [i,{period,publishedAt}] of announcements.entries()) {
      const native=clocks[prefix][i]
      const local=byPeriod.get(symbol+'/'+period)
      assert.ok(local && Number.isFinite(local.amount) && native.date>period &&
        native.date<(announcements[i+1]?.period??'2026-12-31'),symbol+'/'+period)
      checks.push({ticker,period,siteBasic:local.amount,sitePublication:local.publishedAt,
        mopsPublishedAt:publishedAt,nativeActual:native.value,nativeReportDate:native.date,
        sameAmount:sameNumericValue(local.amount,native.value),sameDate:publishedAt.startsWith(native.date)})
    }
  }
  assert.equal(byPeriod.size,checks.length)
  return {snapshot:siteEpsName,snapshot_sha256:sha(bytes),publicationSource:fixture.disclosures.source,
    amountDifferences:checks.filter(row=>!row.sameAmount).length,dateDifferences:checks.filter(row=>!row.sameDate).length,
    matchingAmountAndDate:checks.filter(row=>row.sameAmount&&row.sameDate).length,
    siteRecordsWithPublication:checks.filter(row=>row.sitePublication).length,checks}
}

function marketOf(spec) {
  const {symbol,timeframe,session,timezone,currency,mintick}=spec
  const [prefix,ticker]=symbol.split(':')
  return {symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker,prefix,session:'0900-1325:23456',
    timezone,currency,mintick,type:'stock',pointvalue:1}}
}

function record(checks,name,time,expected,actual,equal=sameNumericValue) {
  const check=checks[name]??={compared:0,missing:0,differences:0,firstValid:null}
  check.compared++
  if(expected===null)check.missing++
  else check.firstValid??=time
  if(equal(actual,expected))return
  check.differences++
  check.examples??=[]
  if(check.examples.length<6)check.examples.push({time,expected,actual:actual??null,present:actual!==undefined})
}

function resultRows(run,columns,titles) {
  if(!titles.length)return logRows(pineMessages(run.logs,/^TWEPS\|/),columns)
  const rows=new Map()
  for(const [i,key] of columns.entries()) {
    for(const point of run.plots?.[titles[i]]??[]) {
      if(!rows.has(point.time))rows.set(point.time,{values:{}})
      rows.get(point.time).values[key]=point.value
    }
  }
  return rows
}

async function replay(page,sample,chart,fixture,items,calendars,validateSite=false) {
  const {spec,source,rows}=sample
  const market=marketOf(spec)
  const titles=spec.format==='chart-csv'?fixture.columns.map(key=>'TWE_'+key):[]
  const datasets=fixture.issuers.map(([prefix,ticker])=>({kind:'earnings',ticker,field:'actual',
    dataset:{unit:'TWD/share',items:items[prefix]??[]}}))
  const run=await executeChart(page,source,chart,market,false,titles,[],datasets,'static',{},[],{logs:true,reads:true,calendars})
  const checks={}, excluded={window:0,inputs:0,context:0}
  const result={status:run.status,message:run.message,checks,excluded,reads:run.reads,chartBars:chart.length}
  if(run.status!=='model')return result
  const outputs=resultRows(run,fixture.columns,titles)
  const indexed=new Map(chart.map((bar,i)=>[bar.time,i]))
  const expected=Array.from(rows.values())
  for(const [j,{candle,values}] of expected.entries()) {
    const i=indexed.get(candle.time)
    if(i===undefined || !sameBar(candle,chart[i])){excluded.inputs++;continue}
    const previous=expected[j-1]?.candle
    if(!i || !previous || !sameBar(previous,chart[i-1])){
      excluded.context++
      continue
    }
    const next=expected[j+1]?.candle
    if(validateSite && !/^[1-9]\d*[DWM]$/.test(spec.timeframe) && next?.time!==chart[i+1]?.time){
      excluded.context++
      continue
    }
    for(const [name,value] of Object.entries(values)) {
      const prefix=name[0]
      if(!items[prefix])continue
      if(candle.time<completeFrom[prefix]){excluded.window++;continue}
      record(checks,name,candle.time,value,outputs.get(candle.time)?.values[name])
    }
  }
  return result
}

function totals(checks) {
  return Object.fromEntries(['compared','missing','differences'].map(key=>[key,
    checks.reduce((sum,item)=>sum+item[key],0)]))
}

async function main() {
  const [dist,siteInputs,output,beforeReport]=process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const bytes=await readFile(path.join(replayInputs,fixtureName)), fixture=JSON.parse(bytes)
  const [captures,clock,timing,{createPineFeed}]=await Promise.all([readCaptures(fixture),readClocks(fixture),
    readNativeTiming(),import('../web/src/pine-feed.ts')])
  const tsm=await readSiteEarnings(timing)
  const sourceAudit=await auditSiteEPS(fixture,clock.clocks)
  const items={...clock.items,t:tsm}, siteHashes={}, sites=new Map()
  try {
    for(const [,symbol] of fixture.issuers.filter(([prefix])=>prefix!=='h')) {
      sites.set(symbol,await siteFeed(siteInputs,{symbol},siteHashes,createPineFeed))
    }
    const calendars=sites.values().next().value.calendars
    const recorded=new Map()
    for(const {spec:{symbol,timeframe}} of captures) {
      const key=symbol+'/'+timeframe
      if(sites.has(symbol) && !recorded.has(key))
        recorded.set(key,await sites.get(symbol).feed.loadRange({symbol,timeframe},{}))
    }
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of captures) {
        const {spec,rows,excludedInputs}=sample
        const chart=Array.from(rows.values(),r=>r.candle)
        const native=await replay(page,sample,chart,fixture,items,calendars)
        const siteChart=recorded.get(spec.symbol+'/'+spec.timeframe)
        const site=siteChart?.length ? await replay(page,sample,siteChart.filter(bar=>bar.time<=chart.at(-1).time),
          fixture,{t:tsm},calendars,true) : undefined
        cases.push({id:spec.id,reference:spec.file,source:spec.program,version:spec.version,timeframe:spec.timeframe,
          symbol:spec.symbol,excludedInputs,native,site})
        const describe=({status,message,checks})=>({status,message,...totals(Object.values(checks)),
          changed:Object.fromEntries(Object.entries(checks).filter(([,c])=>c.differences)
            .map(([name,c])=>[name,c.examples[0]]))})
        console.log(JSON.stringify({id:spec.id,native:describe(native),site:site && describe(site)}))
      }
      const summary=Object.fromEntries(['native','site'].map(lane=>[lane,
        totals(cases.flatMap(entry=>Object.values(entry[lane]?.checks??{})))]))
      const fixture_sha256=sha(bytes)
      let regression
      if(beforeReport) {
        const raw=await readFile(beforeReport), before=JSON.parse(raw)
        assert.equal(before.fixture_sha256,fixture_sha256)
        assert.notEqual(before.runtime_sha256,runtime_sha256)
        for(const lane of ['native','site']) {
          assert.equal(before.summary[lane].compared,summary[lane].compared)
          assert.equal(before.summary[lane].missing,summary[lane].missing)
        }
        regression={runtime_sha256:before.runtime_sha256,summary:before.summary}
      }
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256,siteHashes,completeFrom,
        clocks:clock.clocks,tsmc:timing.evidence,siteValidatedSeries:['TWSE_DLY:2330'],sourceAudit,cases,summary,regression}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(row=>row.native.status!=='model' || Object.keys(row.native.checks).length!==fixture.columns.length ||
        (row.site && row.site.status!=='model')) || Object.values(summary).some(row=>!row.compared || row.differences))
        process.exitCode=1
    })
  } finally {
    for(const {feed} of sites.values())feed.destroy()
  }
}

module.exports={captureFiles,checkMetadata,logRows,marketOf,readClocks,record,sameBar,totals}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
