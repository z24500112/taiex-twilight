// Usage: node --experimental-strip-types scripts/pine-taiwan-ticker-inherit.cjs <preview> <report> [before-report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {record,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')

const fixtureName = 'pine-tv-taiwan-ticker-inherit-20261126.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const anchor = Date.parse('2026-11-24T09:00:00+08:00')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const splitID = '={"adjustment":"splits","symbol":"TWSE_DLY:00662"}'
const rawID = '={"adjustment":"none","symbol":"TWSE_DLY:00662"}'
const haID = '={"inputs":{},"symbol":{"adjustment":"none","symbol":"TWSE_DLY:00662"},"type":"BarSetHeikenAshi@tv-basicstudies-60!"}'
const equal = (left,right) => !!left&&!!right&&fields.every(field=>sameNumericValue(left[field],right[field]))

function parseCandle(text) {
  const values=text.split(',').map(cell=>/^NaN?$/i.test(cell)?null:Number(cell))
  assert.ok(values.length===fields.length&&values.every(value=>value===null||Number.isFinite(value)),text)
  return Object.fromEntries(fields.map((field,i)=>[field,values[i]]))
}

function records(messages) {
  const chart=new Map(), requests=new Map(), ids=new Map()
  for(const text of new Set(messages)) {
    const [tag,slot,key,quote,context]=text.split('~')
    if(tag==='TIQ') {
      const bar=parseCandle(slot)
      assert.ok(!chart.has(bar.time),text)
      chart.set(bar.time,bar)
    } else if(tag==='TIR') {
      if(!requests.has(key))requests.set(key,new Map())
      const series=requests.get(key)
      const time=Number(slot)
      assert.ok(!series.has(time),text)
      series.set(time,{bar:parseCandle(quote),context})
    } else if(tag==='TI') {
      assert.ok(!ids.has(slot),text)
      ids.set(slot,key)
    }
  }
  return {chart,requests,ids}
}

async function loadProgram({file,sha256,version,editor_fingerprint}) {
  const source=await readFile(path.join(replayInputs,file),'utf8')
  assert.equal(sha(source),sha256,file)
  assert.ok(source.startsWith(`//@version=${version}\n`),file)
  let hash=2166136261
  for(let i=0;i<source.length;i++)hash=Math.imul(hash^source.charCodeAt(i),16777619)
  assert.equal((hash>>>0).toString(16).padStart(8,'0'),editor_fingerprint,file)
  return source
}

async function loadCapture(spec) {
  const [file,source]=await Promise.all([readFile(path.join(replayInputs,spec.file)),loadProgram(spec.program)])
  assert.equal(sha(file),spec.packed_sha256,spec.id)
  const bytes=gunzipSync(file)
  assert.equal(sha(bytes),spec.csv_sha256,spec.id)
  const messages=messagesFromCSV(bytes.toString('utf8'))
  assert.equal(messages.length,spec.rows,spec.id)
  assert.equal(messages.length-new Set(messages).size,spec.identicalDuplicateRows,spec.id)
  const native=records(messages)
  assert.equal(native.chart.size,12,spec.id)
  assert.equal([...native.chart.keys()].at(-1),anchor,spec.id)
  assert.deepEqual([...native.ids.keys()],spec.program.ids,spec.id)
  assert.deepEqual([...native.requests.keys()],spec.program.probes.map(([name])=>name),spec.id)
  for(const values of native.requests.values())assert.deepEqual([...values.keys()],[...native.chart.keys()],spec.id)
  return {spec,source,native}
}

async function inputChecks(feed,symbol,chart,control) {
  const selections={
    rawDay:[rawID,'1D','raw'], rawWeek:[rawID,'1W','bareRawWeek'],
    splitDay:[splitID,'1D','split'], splitWeek:['TWSE_DLY:00662','1W','standardized'],
    haDay:[haID,'1D','bareHaDay'],haWeek:[haID,'1W','bareHaWeek'],
  }
  const byTime=new Map(chart.map(bar=>[bar.time,bar]))
  const matchingChart=new Set(), differentChart=[]
  for(const [time,expected] of control.chart) {
    const actual=byTime.get(time)
    if(equal(expected,actual))matchingChart.add(time)
    else differentChart.push({time,expected,actual:actual??null})
  }
  const input={chart:matchingChart}
  const summary={chart:{matched:matchingChart.size,native:control.chart.size,symbol,frame:'1D',examples:differentChart}}
  await Promise.all(Object.entries(selections).map(async ([key,[ticker,frame,probe]])=>{
    const site=await feed.loadRange({symbol:ticker,timeframe:frame},{})
    const index=new Map(site.map((bar,i)=>[bar.time,i]))
    const expected=control.requests.get(probe)
    const examples=[]
    const matching=new Set()
    for(const [time,{bar}] of expected) {
      const local=site[index.get(bar.time)]
      if(equal(bar,local))matching.add(time)
      else if(examples.length<6)examples.push({time,expected:bar,actual:local??null})
    }
    input[key]=matching
    summary[key]={ticker,frame,matched:matching.size,native:expected.size,siteBars:site.length,examples}
    if(!key.startsWith('ha'))return
    const raw=control.requests.get(frame==='1D'?'raw':'bareRawWeek')
    const first=expected.values().next().value.bar
    // Require a matching observed Heikin-Ashi seed followed by common raw bars.
    // The earlier source history before this seed was not captured in this run.
    const seed=site[index.get(first.time)]
    const usable=new Set()
    let last=index.get(first.time), stateMatches=equal(first,seed)
    const seenRaw=new Set()
    for(const [time,{bar}] of expected) {
      const next=index.get(bar.time)
      const sameRaw=raw.get(time)?.bar.time===bar.time
      if(next>last) {
        stateMatches=stateMatches&&next===last+1&&!!sameRaw
        last=next
      }
      if(stateMatches&&next>index.get(first.time))usable.add(time)
      if(sameRaw)seenRaw.add(time)
    }
    input[key]=usable
    summary[key].seedTime=first.time
    summary[key].seedEqual=equal(first,seed)
    summary[key].rawClockRows=seenRaw.size
  }))
  for(const [haKey,rawKey] of [['haDay','rawDay'],['haWeek','rawWeek']]) {
    // A raw source difference invalidates the recursive state through the rest of the window.
    let invalid=false
    for(const time of control.chart.keys()) {
      invalid ||= !input[rawKey].has(time)
      if(invalid)input[haKey].delete(time)
    }
    summary[haKey].verifiedInputRows=input[haKey].size
  }
  return {input,summary}
}

const inputOf = {
  raw:'rawDay',split:'splitDay',bareToRaw:'rawDay',mixedDay:'rawDay',
  bareRawWeek:'rawWeek',namedWeek:'rawWeek',standardized:'splitWeek',standardNamedWeek:'splitWeek',
  bareHaDay:'haDay',haNamedDay:'haDay',bareHaWeek:'haWeek',standardDefaultDay:'chart',
}

async function replay(page,capture,chart,market,calendars,input,requestInputs) {
  const {spec,source,native}=capture
  const r=await executeChart(page,source,chart,market,false,[],[],[],'static',{},[],
    {logs:true,reads:true,calendars,hostData:true,fullDiagnostic:true})
  const checks={}, ids={}, excluded={chart:[],requests:{}}
  const result={id:spec.id,version:spec.program.version,status:r.status,message:r.message??null,reads:r.reads,checks,ids,excluded}
  if(!native) {
    const diagnostic=r.status==='diagnostic'&&r.prepared
    const matched=diagnostic&&r.message===spec.message&&!spec.repeatMessages?.some(message=>message!==spec.message)
    const observed=spec.repeatMessages&&[spec.message,...spec.repeatMessages]
    return {...result,expected:spec.message,phase:spec.phase,attempts:spec.attempts,matched,
      ...(observed?{observed,matchedObservations:diagnostic?observed.filter(message=>message===r.message).length:0}:{}),
      ...(!matched&&spec.pending?{pending:spec.pending}:{})}
  }
  if(r.status==='model') {
    const actual=records(pineMessages(r.logs,/^TI(?:Q|R)?~/))
    for(const [time,bar] of native.chart) {
      if(!input.chart.has(time)){excluded.chart.push(time);continue}
      for(const field of fields)record(checks,'chart.'+field,time,bar[field],actual.chart.get(time)?.[field])
    }
    for(const [key,values] of native.requests) {
      const available=input[requestInputs[key]]
      assert.ok(available,key)
      for(const [time,{bar,context}] of values) {
        if(!input.chart.has(time)||!available.has(time)) {
          (excluded.requests[key]??=[]).push(time)
          continue
        }
        const current=actual.requests.get(key)?.get(time)
        for(const field of fields)record(checks,key+'.'+field,time,bar[field],current?.bar[field])
        record(checks,key+'.tickerid',time,context,current?.context)
      }
    }
    assert.equal(actual.ids.size,native.ids.size,spec.id)
    for(const [key,value] of native.ids) {
      const current=actual.ids.get(key)
      ids[key]={expected:value,actual:current??null,matched:current===value}
    }
  }
  return {...result,totals:totals(Object.values(checks)),
    idsCompared:Object.keys(ids).length,idsEqual:Object.values(ids).filter(id=>id.matched).length}
}

async function runTickerReplay({dist,output,before,reference=fixtureName,requestInputs=inputOf,expected}) {
  assert.ok(dist&&output,'preview and output are required')
  const raw=await readFile(path.join(replayInputs,reference))
  const fixture=JSON.parse(raw)
  const {feed,calendar,hashes}=await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const captures=await Promise.all(fixture.captures.map(loadCapture))
    const diagnostics=await Promise.all(fixture.diagnostics.map(async spec=>({spec,source:await loadProgram(spec.program)})))
    const chart=await feed.loadRange({symbol:fixture.symbol,timeframe:fixture.timeframe,session:fixture.session},{})
    let control=captures.find(capture=>capture.spec.id==='pass-v6')
    if(fixture.control) {
      const bytes=await readFile(path.join(replayInputs,fixture.control.file))
      assert.equal(sha(bytes),fixture.control.sha256)
      control=await loadCapture(JSON.parse(bytes).captures.find(capture=>capture.id===fixture.control.id))
    }
    assert.ok(control,'expected an independent raw and adjusted control')
    const {native}=control
    for(const capture of captures)assert.deepEqual(capture.native.chart,native.chart,capture.spec.id)
    const {input,summary}=await inputChecks(feed,fixture.symbol,chart,native)
    const symbolInfo=await feed.lookupSymbolInfo(fixture.symbol)
    const market={symbol:fixture.symbol,timeframe:fixture.timeframe,session:fixture.session,symbolInfo}
    const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
    const report={fixture_sha256:sha(raw),site_sha256:hashes,cutoff:fixture.cutoff,input:summary,captures:[],diagnostics:[]}
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      await page.exposeFunction('readPineSiteData',async(resource,[symbol,timeframe,range])=>{
        try {
          const value=resource==='symbol'?await feed.lookupSymbolInfo(symbol):await feed.loadRange({symbol,timeframe},range??{})
          return {value}
        } catch(error) {
          if(error.status!==404)throw error
          return {error:error.message,status:error.status}
        }
      })
      for(const capture of captures)report.captures.push(await replay(page,capture,chart,market,calendars,input,requestInputs))
      for(const program of diagnostics)report.diagnostics.push(await replay(page,program,chart,market,calendars,input,requestInputs))
    })
    report.summary={models:report.captures.filter(c=>c.status==='model').length,
      quotesCompared:report.captures.reduce((sum,c)=>sum+c.totals.compared,0),
      quoteDifferences:report.captures.reduce((sum,c)=>sum+c.totals.differences,0),
      idsCompared:report.captures.reduce((sum,c)=>sum+c.idsCompared,0),
      idDifferences:report.captures.reduce((sum,c)=>sum+c.idsCompared-c.idsEqual,0),
      diagnosticsEqual:report.diagnostics.filter(d=>d.matched).length,
      diagnosticsPending:report.diagnostics.filter(d=>!d.matched).map(d=>d.id)}
    if(before) {
      const previous=await readFile(before)
      const old=JSON.parse(previous)
      assert.equal(old.fixture_sha256,report.fixture_sha256)
      assert.deepEqual(old.site_sha256,report.site_sha256)
      report.baseline={file:path.basename(before),sha256:sha(previous),runtime_sha256:old.runtime_sha256,summary:old.summary}
    }
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
    if(before&&expected)assert.deepEqual(report.summary,expected)
  } finally {feed.destroy()}
}

async function main() {
  const [dist,output,before]=process.argv.slice(2)
  await runTickerReplay({dist,output,before,expected:{models:8,quotesCompared:2632,quoteDifferences:0,
    idsCompared:96,idDifferences:0,diagnosticsEqual:2,diagnosticsPending:[]}})
}

module.exports={runTickerReplay}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
