const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName='pine-tv-btcusdt-fill-recalc-20261123.json'
const fixtureHash='0d2e85d88cf6157572c5cbc8973d69431037f23983c283ac421390677dc362b6'
const candleFields=['time','closeTime','open','high','low','close','volume']
const minute=60000
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

function parseRows(messages,version,columns) {
  const tag=new RegExp('^(BASE|EDGE|HIST|RUN|END|TAPE|BOUND)'+version+'\\|(.*)$')
  return messages.map(message=>{
    const [,kind,payload]=tag.exec(message)??[]
    assert.ok(kind,message.slice(0,100))
    const data=payload.split(',').map(cell=>{
      if(cell==='NaN')return null
      assert.match(cell,/^-?\d+(?:\.\d+)?$/)
      return Number(cell)
    })
    const named=kind==='TAPE'?[...candleFields,'state']:['BASE','EDGE','BOUND'].includes(kind)?candleFields:[...candleFields,...columns]
    assert.equal(data.length,named.length)
    const value=Object.fromEntries(named.map((name,i)=>[name,data[i]]))
    const bar=Object.fromEntries(candleFields.map(name=>[name,value[name]]))
    assert.ok(Number.isSafeInteger(bar.time) && bar.closeTime===bar.time+minute && data.slice(0,7).every(Number.isFinite))
    return {kind,bar:{...bar,forming:value.state!=null && !(value.state&2)},value,data}
  })
}

function sameCandle(a,b) {
  return a.forming===b.forming && candleFields.every(key=>a[key]===b[key])
}

function getLiveReplay(rows,sample) {
  const initial=rows.filter(row=>row.kind==='BASE').map(row=>row.bar)
  const expected=rows.filter(row=>['HIST','RUN','END'].includes(row.kind))
  assert.equal(initial.at(-1).closeTime,sample.begin)
  assert.equal(expected[0].bar.time,sample.begin)
  assert.equal(expected.at(-1).kind,'END')
  const updates=[]
  let bars=initial
  const snapshots=[]
  for(const row of expected){
    const previous=snapshots.at(-1)
    if(previous && sameCandle(previous.bar,row.bar) && !row.bar.forming)previous.rows.push(row)
    else snapshots.push({bar:row.bar,rows:[row]})
  }
  const append=(bar)=>{
    const last=bars.at(-1)
    if(last.time===bar.time){
      assert.ok(last.forming)
      bars=[...bars.slice(0,-1),bar]
    }else{
      assert.equal(last.forming,false)
      assert.equal(bar.time,last.closeTime)
      bars=[...bars,bar]
    }
    updates.push({bars})
  }
  let openings=0
  for(const update of snapshots){
    const {bar}=update
    if(sample.version===5 && !bar.forming && bars.at(-1).time!==bar.time){
      append({...bar,high:bar.open,low:bar.open,close:bar.open,volume:0,forming:true})
      openings++
    }
    append(bar)
    update.frame=updates.length
  }
  return {initial,updates,expected,snapshots,openings}
}

function distinctCandleRows(rows) {
  const bars=new Map()
  for(const row of rows)bars.set(row.bar.time,row.bar)
  const result=[...bars.values()]
  assert.ok(result.every((bar,i)=>bar.time===result[0].time+i*minute))
  return result
}

const counts=()=>({compared:0,differences:0})
function compare(check,actual,expected,at) {
  check.compared++
  if(sameNumericValue(actual,expected))return
  check.differences++
  check.first??={at,expected,actual:actual??null,present:actual!==undefined}
}

function compareLogs(run,expected,version,columns) {
  const actual=parseRows(pineMessages(run.logs,new RegExp('^(?:HIST|RUN|END)'+version+'\\|')),version,columns)
  const out={...counts(),rows:expected.length,emitted:actual.length,sequenceExact:expected.length===actual.length}
  const columnsWithPrices=[...candleFields,...columns]
  for(const [i,row] of expected.entries()){
    out.sequenceExact&&=row.kind===actual[i].kind && row.bar.time===actual[i].bar.time && row.value.step===actual[i].value.step
    for(const [j,value] of row.data.entries())compare(out,actual[i]?.data[j],value,[row.bar.time,row.value.step,columnsWithPrices[j]])
  }
  return out
}

function comparePlots(expected,titles,points) {
  const out=Object.fromEntries(titles.map(title=>[title,counts()]))
  for(const {rows,frame} of expected){
    const row=rows.at(-1)
    for(const [i,title] of titles.entries()){
      const point=points(title,i,frame)?.find(p=>p.time===row.bar.time)
      compare(out[title],point?.value,row.value[title],[row.bar.time,row.value.step])
    }
  }
  return out
}

function compareLedger(run,rows) {
  const out=counts()
  const ledger=run.fills??[]
  const transitions=rows.filter((row,i)=>row.value.closed_count>(rows[i-1]?.value.closed_count??0))
  assert.equal(transitions.length,rows.at(-1).value.closed_count,'Each close must be observed in a native execution')
  compare(out,ledger.length,transitions.length,'count')
  for(const [i,{value}] of transitions.entries()){
    const trade=ledger[i]
    const fields={entry_time:trade?.entry.time,exit_time:trade?.exit?.time,entry_price:trade?.entry.price,exit_price:trade?.exit?.price,
      qty:trade&&(trade.side==='short'?-trade.qty:trade.qty),profit:trade?.pnl,fee:trade?.commission}
    for(const [key,actual] of Object.entries(fields))compare(out,actual,value[key],[i,key])
  }
  return {...out,trades:transitions.length,net:rows.at(-1).value.net}
}

async function readCapture(ref,version,columns) {
  const csv=await readFile(path.join(replayInputs,ref.file))
  assert.equal(sha(csv),ref.sha256,ref.file)
  return parseRows(messagesFromCSV(csv.toString('utf8')),version,columns)
}

async function replayNativeFillRecalc(page) {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const {symbol,timeframe,timezone}=fixture.chart
  const market={symbol,timeframe,symbolInfo:{tickerid:symbol,ticker:'BTCUSDT',prefix:'BINANCE',timezone,
    type:'crypto',basecurrency:'BTC',currency:'USDT',session:'24x7',mintick:0.01,pointvalue:1}}
  const columns=fixture.resultColumns,titles=columns.slice(0,12)
  assert.equal(sha(fixture.tape.sourceLines.join('\n')),fixture.tape.source_sha256)
  const tape=await readCapture(fixture.tape,5,columns)
  const captures=[]
  for(const sample of fixture.captures){
    const {version,begin,end,source_sha256}=sample
    const source=sample.sourceLines.join('\n')
    assert.equal(sha(source),source_sha256)
    const liveRows=await readCapture(sample.live,version,columns)
    const live=getLiveReplay(liveRows,sample)
    const liveRun=await executeChart(page,source,live.initial,market,true,titles,[],[],'live',{},live.updates,
      {logs:true,frames:true,queuedUpdates:true})
    const historyRows=await readCapture(sample.reload,version,columns)
    const history=historyRows.filter(row=>row.kind==='HIST')
    const historyBars=distinctCandleRows(historyRows)
    if(sample.historyBoundary){
      const boundary=tape.find(row=>row.kind==='BOUND' && row.bar.time===sample.historyBoundary)
      assert.equal(historyBars.at(-1).closeTime,boundary?.bar.time)
      historyBars.push({...boundary.bar,forming:true})
    }
    const recordedCloses=tape.filter(row=>row.kind==='TAPE' && row.bar.time>=begin && row.bar.time<=end)
    let closedTapeMatches=0
    for(const snapshot of live.snapshots){
      if(snapshot.bar.forming)continue
      const old=history.find(row=>row.bar.time===snapshot.bar.time)
      assert.ok(old && sameCandle(snapshot.bar,old.bar))
      const recorded=recordedCloses.find(row=>row.bar.time===snapshot.bar.time)
      if(recorded){
        assert.ok(sameCandle(snapshot.bar,recorded.bar))
        closedTapeMatches++
      }
    }
    assert.equal(closedTapeMatches,recordedCloses.length)
    const reload=await executeChart(page,source,historyBars,market,true,titles,[],[],'live',{},[],{logs:true})
    captures.push({version,begin,end,source_sha256,live:sample.live,reload:sample.reload,processOnClose:sample.processOnClose,
      historyBoundary:sample.historyBoundary,ticks:live.snapshots.length,closedTapeMatches,
      models:liveRun.frames?.length??0,expectedModels:live.updates.length+1,openings:live.openings,
      liveStatus:liveRun.status,historyStatus:reload.status,message:liveRun.message??reload.message,
      liveLogs:compareLogs(liveRun,live.expected,version,columns),historyLogs:compareLogs(reload,history,version,columns),
      livePlots:comparePlots(live.snapshots,titles,(_title,i,frame)=>liveRun.frames?.[frame]?.[i]),
      historyPlots:comparePlots(history.map(row=>({rows:[row]})),titles,title=>reload.plots?.[title]),
      liveLedger:compareLedger(liveRun,live.expected),historyLedger:compareLedger(reload,history),
      actions:live.expected.filter(row=>row.value.action!==0).map(({value})=>
        [value.time,value.step,value.state,value.action,value.position,value.average,value.closed_count])})
  }
  const metrics=captures.flatMap(c=>[c.liveLogs,c.historyLogs,c.liveLedger,c.historyLedger,...Object.values(c.livePlots),...Object.values(c.historyPlots)])
  return {source:fixture.source,chart:fixture.chart,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,tape:fixture.tape,captures,
    comparisons:metrics.reduce((sum,item)=>sum+item.compared,0),differences:metrics.reduce((sum,item)=>sum+item.differences,0)}
}

function fillRecalcSucceeded(report) {
  return report.differences===0 && report.captures.every(c=>c.liveStatus==='model' && c.historyStatus==='model' &&
    c.models===c.expectedModels && c.liveLogs.sequenceExact && c.historyLogs.sequenceExact)
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const replay=await replayNativeFillRecalc(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...replay},null,2)+'\n')
    console.log(JSON.stringify({comparisons:replay.comparisons,differences:replay.differences,captures:replay.captures.map(c=>({
      version:c.version,ticks:c.ticks,models:[c.models,c.expectedModels],live:c.liveLedger,history:c.historyLedger,
      liveLogs:c.liveLogs,historyLogs:c.historyLogs,actions:c.actions,status:[c.liveStatus,c.historyStatus],message:c.message}))}))
    if(!fillRecalcSucceeded(replay))process.exitCode=1
  })
}

module.exports={replayNativeFillRecalc,fillRecalcSucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
