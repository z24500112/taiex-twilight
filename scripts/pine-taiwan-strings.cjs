// node --experimental-strip-types scripts/pine-taiwan-strings.cjs <preview> <report> <site API log>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {loadStrategyInputs} = require('./pine-taiwan-strategy-replay.cjs')
const {compareInputs} = require('./pine-taiwan-zigzag.cjs')

const manifest = 'pine-tv-taiwan-strings-20261126.json'
const quoteFields = ['time','closeTime','open','high','low','close','volume']
const tags = /^PST[QR]~/
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
const read = name=>readFile(join(replayInputs,name))

function logRows(messages, spec) {
  const quotes = [], rows = new Map()
  for(const line of messages) {
    if(line.startsWith('PSTQ~')) {
      const cells = line.slice(5).split('~')
      assert.ok(cells.length===quoteFields.length&&cells.every(cell=>cell&&Number.isFinite(Number(cell))),line)
      quotes.push(Object.fromEntries(quoteFields.map((field,i)=>[field,Number(cells[i])])))
      continue
    }
    const parsed = /^PSTR~(\d+)~([\w-]+)~\|([\s\S]*)\|$/.exec(line)
    assert.ok(parsed,line)
    const [,stamp,key,value] = parsed
    assert.ok(spec.fields.includes(key),line)
    const time = Number(stamp), values = rows.get(time)??new Map()
    assert.ok(!values.has(key),line)
    values.set(key,value)
    rows.set(time,values)
  }
  return {quotes,rows}
}

// The native CSV encoder emits '?' when a substring splits a UTF-16
// surrogate pair. Retain the original export and compare its text encoding.
function csvText(value) {
  return String(value).replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,'?')
}

function compareLogs(expected, actual, spec) {
  const checks = Object.fromEntries(spec.fields.map(key=>[key,{compared:0,differences:0}]))
  for(const [time,values] of expected.rows) {
    for(const [key,value] of values) {
      const actualValue = actual.rows.get(time)?.get(key)
      const check = checks[key]
      check.compared++
      if(actualValue!==undefined&&value===csvText(actualValue))continue
      check.differences++
      check.first??={time,expected:value,actual:actualValue??null}
    }
  }
  const quotes = compareInputs(expected.quotes,actual.quotes,quoteFields)
  if(expected.quotes.length!==actual.quotes.length)quotes.push({field:'count',expected:expected.quotes.length,actual:actual.quotes.length})
  return {checks,quotes,extraRows:[...actual.rows.keys()].filter(time=>!expected.rows.has(time))}
}

async function replay(page, spec, program, site, market, calendars) {
  const [source,raw] = await Promise.all([read(program.file),read(spec.file).then(gunzipSync)])
  assert.equal(sha(source),program.sha256)
  assert.equal(sha(raw),spec.csv_sha256)
  const isLog = spec.mode==='logs'
  const plots = isLog?['PSTR Close']:spec.plots
  let native, chartRows, quotes
  if(isLog){
    const messages=messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length,spec.logs)
    native=logRows(messages,spec)
    quotes=native.quotes
    assert.equal(native.rows.size,spec.bars)
    assert.ok(quotes.every(({time})=>native.rows.get(time)?.size===spec.fields.length))
  }else{
    const parsed=parseChartExport(raw,plots)
    assert.equal(parsed.length,spec.exported)
    chartRows=parsed.filter(row=>row.values[0]!==null)
    quotes=chartRows.map(({bar,values})=>spec.version===4?{...bar,closeTime:values[plots.indexOf('PSTR Clock')]}:bar)
  }
  assert.deepEqual([quotes.length,quotes[0]?.time,quotes.at(-1)?.time],[spec.bars,spec.first,spec.last])
  assert.ok(quotes.every((bar,i)=>i===0||bar.time>quotes[i-1].time))
  const bars=site.lookup.get(market.symbol.split(':').at(-1)+'-'+spec.timeframe).filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
  const inputs=compareInputs(quotes,bars,isLog||spec.version===4?quoteFields:quoteFields.filter(field=>field!=='closeTime'))
  if(quotes.length!==bars.length)inputs.push({field:'count',tradingView:quotes.length,site:bars.length})
  const evidence={id:spec.id,version:spec.version,timeframe:spec.timeframe,source_sha256:program.sha256,csv_sha256:spec.csv_sha256,
    first:spec.first,last:spec.last,bars:bars.length,mode:spec.mode,inputs}
  if(inputs.length)return {...evidence,status:'inputs'}
  const run=await executeChart(page,source.toString('utf8'),bars,{...market,timeframe:spec.timeframe},false,plots,[],[],'static',{},[],
    {calendars,logs:isLog})
  const result={...evidence,status:run.status,prepared:run.prepared,rendered:run.rendered,message:run.message}
  if(run.status!=='model')return result
  let checks, logInputDifferences, extraLogTimes
  if(isLog){
    const comparison=compareLogs(native,logRows(pineMessages(run.logs,tags),spec),spec)
    checks=comparison.checks
    logInputDifferences=comparison.quotes
    extraLogTimes=comparison.extraRows
  }else{
    checks=Object.fromEntries(plots.map((name,i)=>[name,compareChartSeries(run.plots[name],chartRows,i,sameNumericValue)]))
  }
  return {...result,checks,compared:Object.values(checks).reduce((n,item)=>n+item.compared,0),
    differences:Object.values(checks).reduce((n,item)=>n+item.differences,0),logInputDifferences,extraLogTimes}
}

async function replayDiagnostic(page, spec, program, bars, market, calendars) {
  const source=await read(program.file)
  assert.equal(sha(source),program.sha256)
  const run=await executeChart(page,source.toString('utf8'),bars,market,false,[],[],[],'static',{},[],{calendars})
  const message=run.message??'', phase=run.prepared?'runtime':'compile'
  const runtime=/^(RE\d+) · Error on bar (\d+): (.*?)(?:（第 (\d+) 行）)?$/.exec(message)
  const legacy=/^第 (\d+) 行，第 (\d+) 欄：Pine Script v4 Error at @L\d+:C\d+: (.*)$/.exec(message)
  const compiler=/^(.*?) \((CE\d+)\)$/.exec(message)
  const actual={phase,code:runtime?.[1]??compiler?.[2]??null,
    line:runtime?.[4]?Number(runtime[4]):legacy?Number(legacy[1]):null,column:legacy?Number(legacy[2]):null,
    time:runtime?bars[Number(runtime[2])]?.time??null:null,bar:runtime?Number(runtime[2]):null,
    message:runtime?.[3]??legacy?.[3]??compiler?.[1]??message}
  const matched=run.status==='diagnostic'&&['phase','code','line','column','message'].every(key=>actual[key]===spec[key])&&
    (spec.phase==='runtime'?actual.time===spec.time:actual.bar===null)
  return {id:spec.id,version:spec.version,source_sha256:program.sha256,status:run.status,native:spec,actual,matched}
}

async function main() {
  const [dist,out,receipt,baselinePath]=process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report path and site API receipt')
  const bytes=await read(manifest), fixture=JSON.parse(bytes)
  const siteEvidence=fixture.siteReplayManifest
  assert.equal(sha(await read(siteEvidence.file)),siteEvidence.sha256)
  const {inputs,site,market,calendars}=await loadStrategyInputs(siteEvidence.file,receipt)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const spec of fixture.captures){
      const row=await replay(page,spec,fixture.sources[spec.id],site,market,calendars)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,inputs:row.inputs.length,compared:row.compared,
        different:Object.fromEntries(Object.entries(row.checks??{}).filter(([,check])=>check.differences).map(([key,check])=>[key,check.first]))}))
    }
    if(cases.every(row=>!row.inputs.length)){
      const [start,end]=fixture.captures
      const bars=site.lookup.get(fixture.symbol.split(':').at(-1)+'-'+fixture.timeframe)
        .filter(bar=>bar.time>=start.first&&bar.time<=end.last)
      for(const spec of fixture.diagnostics??[]){
        const row=await replayDiagnostic(page,spec,fixture.sources[spec.id],bars,{...market,timeframe:fixture.timeframe},calendars)
        diagnostics.push(row)
        console.log(JSON.stringify({id:row.id,status:row.status,matched:row.matched,actual:row.actual}))
      }
    }
    const sum=(mode,key)=>cases.filter(row=>row.mode===mode).reduce((n,row)=>n+(row[key]??0),0)
    const totals={cases:cases.length,bars:cases.reduce((n,row)=>n+row.bars,0),strings:sum('logs','compared'),plots:sum('chart','compared'),
      differences:sum('logs','differences')+sum('chart','differences'),inputDifferences:cases.reduce((n,row)=>n+row.inputs.length,0),
      diagnostics:diagnostics.length,matchedDiagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=cases.every(row=>row.status==='model'&&row.prepared&&row.rendered&&row.inputs.length===0&&row.compared>0&&row.differences===0&&
      !row.logInputDifferences?.length&&!row.extraLogTimes?.length)&&totals.matchedDiagnostics===(fixture.diagnostics?.length??0)
    const prior=baselinePath&&JSON.parse(await readFile(baselinePath,'utf8'))
    const baseline=prior&&{runtime_sha256:prior.runtime_sha256,totals:prior.totals,cases:prior.cases.map(row=>({
      id:row.id,status:row.status,compared:row.compared,differences:row.differences,
      mismatchedFields:Object.entries(row.checks??{}).filter(([,check])=>check.differences).map(([name])=>name)}))}
    const report={runtime_sha256,fixture:manifest,inputs:{...inputs,strings:sha(bytes)},symbol:fixture.symbol,cases,diagnostics,totals,baseline,passed}
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed,totals}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})

