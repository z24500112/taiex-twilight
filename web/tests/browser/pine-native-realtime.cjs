const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-btcusdt-realtime-20261123.json'
const fixtureHash = '33bfe6829095244657da10807b1c0e730d37e2d8935bf2d6977df5a9741b3068'
const outputs = ['state','ordinary','intrabar','tick','accumulated','previousIntrabar','previousClose','ema','sma','cumulative','highest']
const minute = 60_000
const sha = value => createHash('sha256').update(value).digest('hex')
const numeric = str => {
  if(str==='NaN')return null
  assert.match(str,/^-?\d+(?:\.\d+)?$/)
  return Number(str)
}
const equal = (a,b) => a===b ||
  (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=1e-8+64*Number.EPSILON*Math.abs(b))

function parseMessages(messages, version) {
  const prefix = new RegExp('^(LIVE|HIST|BASE|OPEN|EDGE)'+version+'\\|(.*)$')
  return messages.map(message=>{
    const match=prefix.exec(message)
    assert.ok(match,'Unexpected log message '+message.slice(0,125))
    const [,kind,payload]=match
    const rows=payload.split(';').map(line=>{
      const values=line.split(',').map(numeric)
      assert.equal(values.length,kind==='EDGE'?7:kind==='LIVE'||kind==='HIST'?18:8)
      const [time,closeTime,open,high,low,close,volume,state]=values
      assert.ok(values.slice(0,7).every(Number.isFinite) && Number.isSafeInteger(time) && closeTime===time+minute)
      return {kind,bar:{time,closeTime,open,high,low,close,volume,forming:kind!=='EDGE'&&!(state&2)},values,state}
    })
    return {kind,rows}
  })
}

function note(check,got,want) {
  check.compared++
  if(equal(got,want))return
  check.differences++
  check.first??={expected:want??null,actual:got??null}
}

function compareLogs(run, expected, version, kinds) {
  const pattern=new RegExp('^(?:'+kinds.join('|')+')'+version+'\\|')
  const actual=parseMessages(pineMessages(run.logs,pattern),version)
  const check={batches:expected.length,emittedBatches:actual.length,compared:0,differences:0}
  check.orderExact=actual.length===expected.length && expected.every(({kind,rows},i)=>
    actual[i]?.kind===kind && actual[i].rows.length===rows.length)
  for (const [i,batch] of expected.entries()) {
    for (const [j,row] of batch.rows.entries()) {
      for (const [k,value] of row.values.entries())
        note(check,actual[i]?.rows[j]?.values[k],value)
    }
  }
  return check
}

function liveSchedule(batches, capture) {
  const records=batches.flatMap(batch=>batch.rows)
  const live=records.filter(row=>row.kind==='LIVE')
  const edge=records.find(row=>row.kind==='EDGE')
  const warmup=records.filter(row=>row.bar.time<capture.begin && row.kind==='BASE')
  const firstOpen=records.find(row=>row.kind==='OPEN')
  // OPEN is logged on the first observed live update, after the script's
  // unlogged initial attachment to this candle. Replay the quote as an update.
  const initial=[edge,...(firstOpen?[firstOpen]:warmup)].map(row=>row.bar)
  const updates=firstOpen
    ? records.slice(records.indexOf(firstOpen))
    : live
  let bars=initial
  let combined=0
  function apply(row) {
    const last=bars.at(-1)
    if(row.bar.time===last.time)bars=[...bars.slice(0,-1),row.bar]
    else{
      assert.equal(row.bar.time,last.time+minute)
      assert.equal(last.forming,false)
      bars=[...bars,row.bar]
    }
  }
  const frames=[]
  for(let index=0;index<updates.length;index++){
    const row=updates[index], next=updates[index+1]
    const observed=[row]
    apply(row)
    // The chart feed can deliver confirmation and the next open in one snapshot.
    // Use the same recorded final candle and first update for both executions.
    if(firstOpen && !row.bar.forming && next?.bar.time===row.bar.closeTime && next.bar.forming){
      apply(next)
      observed.push(next)
      combined++
      index++
    }
    frames.push({bars,observed})
  }
  return {initial,live,frames,combined}
}

function ticksPerBar(live, begin, end) {
  const counts=[]
  let total=0
  for(let time=begin;time<end;time+=minute){
    const rows=live.filter(row=>row.bar.time===time)
    assert.ok(rows.length>2)
    for(const [i,row] of rows.entries()){
      assert.equal(row.state,i===0?25:i===rows.length-1?26:24)
      assert.equal(row.values[10],i+1)
      assert.equal(row.values[9],++total)
    }
    counts.push(rows.length)
  }
  assert.equal(total,live.length)
  return counts
}

function historySchedule(batches,capture,preceding) {
  const records=batches.flatMap(batch=>batch.rows)
  const edge=records.find(row=>row.kind==='EDGE')
  const closed=records.filter(row=>['BASE','HIST'].includes(row.kind)&&row.bar.time<=edge.bar.time)
  const opening=records.find(row=>row.kind==='OPEN')
  const following=opening??records.find(row=>row.kind==='BASE'&&row.bar.time===edge.bar.closeTime)
  assert.equal(following.bar.time,edge.bar.closeTime)
  const bars=[preceding,...closed.map(row=>row.bar),{...following.bar,forming:true}]
  assert.ok(bars.every((bar,i)=>bar.time===bars[0].time+i*minute))
  const history=closed.filter(row=>row.kind==='HIST')
  assert.equal(history.length,(capture.end-capture.begin)/minute)
  const kinds=opening?['BASE','EDGE','HIST','OPEN']:['EDGE','HIST']
  return {bars,history,kinds,updates:opening?[{bars}]:[],tailObservedAtOpen:!!opening,expected:batches.filter(batch=>kinds.includes(batch.kind))}
}

function comparePlots(rows, points) {
  const checks=Object.fromEntries(outputs.map(name=>[name,{compared:0,differences:0}]))
  for(const [i,name] of outputs.entries()){
    for(const [k,row] of rows.entries()){
      const point=points(k,name,i)?.find(p=>p.time===row.bar.time)
      note(checks[name],point?.value,row.values[7+i])
    }
  }
  return checks
}

async function replayNativeRealtime(page) {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const {symbol,timeframe,timezone}=fixture.chart
  const market={symbol,timeframe,symbolInfo:{tickerid:symbol,ticker:'BTCUSDT',prefix:'BINANCE',timezone,
    type:'crypto',basecurrency:'BTC',currency:'USDT',session:'24x7',mintick:0.01,pointvalue:1}}
  const captures=[]
  for (const sample of fixture.captures){
    const {version,begin,end,source_sha256}=sample
    const source=sample.sourceLines.join('\n')
    assert.equal(sha(source),source_sha256)
    const [liveBatches,historyBatches]=await Promise.all([sample.live,sample.reload].map(async ref=>{
      const text=await readFile(path.join(replayInputs,ref.file))
      assert.equal(sha(text),ref.sha256)
      return parseMessages(messagesFromCSV(text.toString('utf8')),version)
    }))
    const scheduled=liveSchedule(liveBatches,sample)
    const {initial,frames,live,combined}=scheduled
    const tickCounts=ticksPerBar(live,begin,end)
    const reload=historySchedule(historyBatches,sample,initial[0])
    const queuedUpdates=version===5
    const liveRun=await executeChart(page,source,initial,market,false,outputs,[],[],'live',{},frames,{logs:true,frames:true,queuedUpdates})
    const reloaded=await executeChart(page,source,reload.bars,market,false,outputs,[],[],'live',{},reload.updates,{logs:true})
    const indexes=frames.flatMap(({observed},i)=>observed.filter(row=>row.kind==='LIVE').map(()=>i+1))
    const liveChecks=comparePlots(live,(row,_name,col)=>liveRun.frames?.[indexes[row]]?.[col])
    const histChecks=comparePlots(reload.history,(_row,name)=>reloaded.plots?.[name])
    const liveKinds=version===5?['LIVE','BASE','OPEN','EDGE']:['LIVE']
    const confirmed=live.filter(row=>row.state===26)
    assert.ok(confirmed.every((row,i)=>row.values.slice(0,7).every((value,j)=>value===reload.history[i].values[j])))
    captures.push({version,begin,end,source_sha256,live:sample.live,reload:sample.reload,tickCounts,combined,queuedUpdates,
      liveStatus:liveRun.status,liveMessage:liveRun.message,historyStatus:reloaded.status,historyMessage:reloaded.message,
      matchedClosedBars:confirmed.length,models:liveRun.frames?.length??0,expectedModels:frames.length+1,
      liveChecks,histChecks,tailObservedAtOpen:reload.tailObservedAtOpen,
      liveLogs:compareLogs(liveRun,liveBatches.filter(batch=>liveKinds.includes(batch.kind)),version,liveKinds),
      historyLogs:compareLogs(reloaded,reload.expected,version,reload.kinds)})
  }
  const metrics=captures.flatMap(c=>[...Object.values(c.liveChecks),...Object.values(c.histChecks),c.liveLogs,c.historyLogs])
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,chart:fixture.chart,captures,
    comparisons:metrics.reduce((n,c)=>n+c.compared,0),differences:metrics.reduce((n,c)=>n+c.differences,0)}
}

function realtimeReplaySucceeded(report) {
  return report.differences===0 && report.captures.every(c=>c.liveStatus==='model' && c.historyStatus==='model' &&
    c.models===c.expectedModels && c.liveLogs.orderExact && c.historyLogs.orderExact)
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeRealtime(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    for(const c of result.captures){
      console.log(JSON.stringify({version:c.version,status:[c.liveStatus,c.historyStatus],
        message:c.liveMessage??c.historyMessage,ticks:c.tickCounts,models:[c.models,c.expectedModels],combined:c.combined,
        differing:Object.fromEntries(Object.entries(c.liveChecks).filter(([,p])=>p.differences)),
        historyDiffering:Object.fromEntries(Object.entries(c.histChecks).filter(([,p])=>p.differences)),
        liveLogs:c.liveLogs,historyLogs:c.historyLogs}))
    }
    console.log(result.comparisons,result.differences)
    if(!realtimeReplaySucceeded(result))process.exitCode=1
  })
}

module.exports={replayNativeRealtime,realtimeReplaySucceeded}
if(require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
