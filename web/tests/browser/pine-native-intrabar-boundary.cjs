const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages}=require('./pine-logs.cjs')
const {parseIntrabarLog,compareIntrabarLogs}=require('./pine-native-live-intrabars.cjs')
const {buildBinanceTape,fields}=require('./pine-binance-boundary-data.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')

const fixtureHashes={
  5:'22ccf317593131bbb2651e5811b55db5db918b410b7ab4173819300d0b1a7ca9',
  6:'cc0839251244d100b5bfbab550ba8c878373337aaf9d5f980aca2d7ed36c70d3',
}
const nameOf=version=>'pine-tv-btcusdt-intrabar-boundary-v'+version+'-20261123.json'
const tagOf=version=>'LTFBOUND'+version
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const tupleOf=bar=>fields.map(k=>bar[k])

function parseBoundaryLogs(raw,fixture) {
  return messagesFromCSV(raw).map(line=>parseIntrabarLog(line,fixture.timeframes,fixture.variants,tagOf(fixture.version)))
}

function inputTuples(row,fixture) {
  return [
    [fixture.chart.timeframe,tupleOf(row.bar)],
    ...fixture.timeframes.map(tf=>[tf,row.outputs[tf].scalar[0]]),
  ]
}

async function capture(file) {
  const raw=await readFile(path.join(replayInputs,file.file))
  assert.equal(sha(raw),file.sha256,file.file)
  return raw.toString('utf8')
}

async function readBoundaryFixture(version) {
  const fixtureName=nameOf(version),fixtureHash=fixtureHashes[version]
  assert.ok(fixtureHash,'Missing reference for Pine v'+version)
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash,fixtureName)
  const fixture=JSON.parse(raw)
  assert.equal(fixture.version,version)
  const [live,history,exchange]=await Promise.all([capture(fixture.live),capture(fixture.reload),capture(fixture.inputs)])
  const liveRows=parseBoundaryLogs(live,fixture),reloadRows=parseBoundaryLogs(history,fixture)
  const inputs=JSON.parse(exchange)
  assert.equal(liveRows.length,fixture.live.rows)
  assert.equal(reloadRows.length,fixture.reload.rows)
  assert.equal(inputs.candles.rows.length,fixture.inputs.minutes)
  assert.equal(inputs.trades.rows.length,fixture.inputs.aggregates)
  assert.equal(inputs.fills.length,fixture.inputs.expandedGroups)
  assert.equal(inputs.fills.reduce((sum,g)=>sum+g.rows.length,0),fixture.inputs.individualFills)
  return {fixture,live:liveRows,history:reloadRows,exchange:inputs}
}

function liveSchedule(rows,fixture,tape) {
  let bars=tape.candlesBefore(fixture.chart.timeframe,fixture.begin)
  const updates=[]
  let verifiedInputFields=0
  for(const [i,row] of rows.entries()){
    const inputs=inputTuples(row,fixture).map(([tf,tuple])=>{
      const found=tape.lookup(tf,tuple,row.observedAt)
      assert.ok(found.bar,'Unmatched exchange input '+JSON.stringify({i,tf,at:row.observedAt,tuple,group:found.group}))
      verifiedInputFields+=fields.length
      return found
    })
    const chartBar={...inputs[0].bar,forming:row.bar.forming}
    assert.deepEqual(chartBar,row.bar)
    const prior=bars.at(-1)
    if(prior.time===chartBar.time)bars=[...bars.slice(0,-1),chartBar]
    else{
      assert.equal(prior.closeTime,chartBar.time)
      assert.equal(prior.forming,false)
      bars=[...bars,chartBar]
    }
    const feeds=fixture.timeframes.map((tf,j)=>{
      const requested=inputs[j+1].bar
      const candles=[...tape.candlesBefore(tf,requested.time),requested]
      const byTime=new Map(candles.map(b=>[b.time,b]))
      for(const tuple of row.outputs[tf].intrabars){
        const child=byTime.get(tuple[0])
        assert.ok(child,'Requested child absent on reconstructed exchange input '+JSON.stringify({i,tf,tuple,requested}))
        assert.deepEqual(tupleOf(child),tuple,'Independently reconstructed child candle '+JSON.stringify({i,tf}))
        verifiedInputFields+=fields.length
      }
      return {symbol:fixture.chart.symbol,timeframe:tf,bars:candles}
    })
    updates.push({bars,feeds})
  }
  return {updates,verifiedInputFields}
}

function stats(expected,observed,fixture,status,extra={}) {
  return {status,expected:expected.length,logged:observed.filter(Boolean).length,
    ...compareIntrabarLogs(expected,observed,fixture.timeframes,fixture.variants),...extra}
}

function updateBatches(rows,schedule) {
  const batches=[]
  for(let i=0;i<rows.length;i++){
    const row=rows[i],next=rows[i+1],update=schedule[i]
    const shared=row.flags===6&&next?.flags===5&&row.observedAt===next.observedAt&&
      JSON.stringify(update.feeds)===JSON.stringify(schedule[i+1].feeds)
    if(shared)batches.push({update:schedule[++i],count:2})
    else batches.push({update,count:1})
  }
  return batches
}

function sameChartChanges(rows, timeframes) {
  const byTimeframe=Object.fromEntries(timeframes.map(tf=>[tf,0]))
  let updates=0, first
  for(const [i, row] of rows.entries()){
    const before=rows[i-1]
    if(!before || row.flags!==4 || JSON.stringify(before.bar)!==JSON.stringify(row.bar))continue
    const changed=timeframes.filter(tf=>JSON.stringify(before.outputs[tf])!==JSON.stringify(row.outputs[tf]))
    if(!changed.length)continue
    updates++
    for(const tf of changed)byTimeframe[tf]++
    first??={index:i, time:row.bar.time, priorObservedAt:before.observedAt, observedAt:row.observedAt,
      chart:tupleOf(row.bar), changed}
  }
  return {updates,byTimeframe,first}
}

async function replayBoundary(page,{fixture,live,history,exchange}) {
  const {chart,timeframes,variants,version}=fixture
  const [prefix,ticker]=chart.symbol.split(':')
  const tape=buildBinanceTape(exchange.candles,exchange.trades,exchange.fills)
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',
    symbolInfo:{...chart,tickerid:chart.symbol,ticker,prefix,type:'crypto',pointvalue:1}}
  const source=sourceOf(fixture.program)
  const watched=live.filter(row=>row.flags&4)
  assert.equal(watched.length,fixture.live.realtimeRows)
  const {updates:schedule,verifiedInputFields}=liveSchedule(watched,fixture,tape)
  const batches=updateBatches(watched,schedule)
  const tag=tagOf(version),linePattern=new RegExp('^'+tag+'\\|')
  const parse=line=>parseIntrabarLog(line,timeframes,variants,tag)
  const readLogs=logs=>pineMessages(logs,linePattern).map(parse)
  const startBars=tape.candlesBefore(chart.timeframe,fixture.begin)
  const run=await executeChart(page,source,startBars,market,false,[],schedule[0].feeds,[],
    'live',{},batches.map(batch=>batch.update),{logs:true})
  const updates=batches.flatMap(({count},i)=>{
    const from=run.logFrames[i],to=run.logFrames[i+1]
    return to===from+count?readLogs(run.logs.slice(from,to)):new Array(count).fill(undefined)
  })
  const liveResult=stats(watched,updates,fixture,run.status,{message:run.message,models:run.logFrames.length,
    verifiedInputFields,
    ...(version===6 && {sameChartChanges:sameChartChanges(watched,timeframes)}),
    batched:batches.filter(batch=>batch.count===2).length,
    opens:watched.filter(row=>row.flags===5).map(row=>row.bar.time),
    closes:watched.filter(row=>row.flags===6).map(row=>row.bar.time)})
  const historical=history.filter(row=>!(row.flags&4)&&row.flags&2)
  assert.equal(historical.length,history.length)
  const historyBars=tape.candlesBefore(chart.timeframe,fixture.end)
  let reloadInputFields=0
  for(const row of historical){
    const independent=historyBars.find(b=>b.time===row.bar.time)
    assert.deepEqual(independent,row.bar)
    reloadInputFields+=fields.length
    for(const tf of timeframes)for(const tuple of row.outputs[tf].intrabars){
      assert.deepEqual(tupleOf(tape.closedBar(tuple[0],tf)),tuple)
      reloadInputFields+=fields.length
    }
  }
  const next=schedule.at(-1).bars.at(-1)
  assert.equal(next.time,fixture.end)
  const historyFeeds=timeframes.map(timeframe=>({symbol:chart.symbol,timeframe,bars:tape.candlesBefore(timeframe,fixture.end)}))
  const reloaded=await executeChart(page,source,[...historyBars,next],market,false,[],historyFeeds,[],
    'live',{},[],{logs:true})
  return {live:liveResult,reload:stats(historical,readLogs(reloaded.logs),fixture,reloaded.status,
    {message:reloaded.message,verifiedInputFields:reloadInputFields})}
}

async function replayNativeBoundary(page,version) {
  const evidence=await readBoundaryFixture(version),{fixture}=evidence
  const {live,reload}=await replayBoundary(page,evidence)
  return {fixture:'testdata/'+nameOf(version),fixture_sha256:fixtureHashes[version],source:fixture.source,version,
    chart:fixture.chart,source_sha256:fixture.program.source_sha256,inputs:fixture.inputs,
    captures:{live:fixture.live,reload:fixture.reload},comparisons:live.comparisons+reload.comparisons,
    differences:live.differences+reload.differences,live,reload}
}

function boundarySucceeded(report) {
  return [report.live,report.reload].every(c=>c.status==='model'&&c.differences===0&&c.logged===c.expected)
}

async function main(){
  const [dist,output,version='5']=process.argv.slice(2)
  if(!dist||!output)throw Error('Pass the preview build and the report output path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeBoundary(page,Number(version))
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify(report))
    if(!boundarySucceeded(report))process.exitCode=1
  })
}

module.exports={replayNativeBoundary,boundarySucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
