const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('./pine-logs.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-btcusdt-live-broker-20261123.json'
const fixtureHash = '814117eae434e0aa0cc2ca65a81654259aababa0623faaf9dc6fd194013508f3'
const fields = ['time','closeTime','open','high','low','close','volume']
const columns = ['state','tick','action','position','average','open_trades','closed_trades','net','open_pnl','equity',
  'open_time','open_price','entry_time','exit_time','entry_price','exit_price','quantity','profit','fees']
const plotTitles = columns.slice(0,10)
const minute = 60_000
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function parseBatches(messages,version) {
  const tag=new RegExp('^(BASE|EDGE|HIST|TRADE|END)'+version+'\\|(.*)$')
  return messages.map(message=>{
    const [,kind,payload]=tag.exec(message)??[]
    assert.ok(payload,message.slice(0,120))
    const rows=payload.split(';').map(line=>{
      const data=line.split(',').map(cell=>{
        if(cell==='NaN')return null
        assert.match(cell,/^-?\d+(?:\.\d+)?$/)
        return Number(cell)
      })
      const series=['BASE','EDGE'].includes(kind)?fields:[...fields,...columns]
      assert.equal(data.length,series.length)
      assert.ok(data.slice(0,7).every(Number.isFinite) && data[1]===data[0]+minute)
      const value=Object.fromEntries(series.map((name,i)=>[name,data[i]]))
      const bar=Object.fromEntries(fields.map(name=>[name,value[name]]))
      return {kind,data,value,bar:{...bar,forming:value.state!=null && !(value.state&2)}}
    })
    return {kind,rows}
  })
}

function rowsOf(batches) {
  return batches.flatMap(b=>b.rows)
}

function liveReplay(sample,batches,previous) {
  const records=rowsOf(batches)
  const warmup=records.filter(row=>row.kind==='BASE')
  const ticks=records.filter(row=>['TRADE','END'].includes(row.kind))
  assert.equal(ticks.at(-1).kind,'END')
  assert.equal(ticks.at(-1).bar.time,sample.end)
  const previousEdge=records.find(row=>row.kind==='EDGE')
  const formingAtOpen=bar=>({...bar,high:bar.open,low:bar.open,close:bar.open,volume:0,forming:true})
  const frames=[]
  let bars, initialRow
  function apply(bar,row) {
    const end=bars.at(-1)
    if(end.time===bar.time){
      assert.ok(end.forming)
      bars=[...bars.slice(0,-1),bar]
    }else{
      assert.equal(bar.time,end.closeTime)
      assert.equal(end.forming,false)
      bars=[...bars,bar]
    }
    frames.push({bars,row})
  }
  if(sample.version===6){
    const seed=records.find(row=>row.kind==='HIST')
    assert.equal(seed.bar.time,sample.begin)
    assert.equal(seed.value.state,21)
    assert.equal(seed.value.tick,1)
    assert.equal(previousEdge.bar.time,warmup.at(-1).bar.time)
    bars=[...warmup.map(row=>row.bar),seed.bar]
    initialRow=seed
  }else{
    assert.equal(previous.closeTime,previousEdge.bar.time)
    assert.equal(previousEdge.bar.closeTime,warmup[0].bar.time)
    assert.ok(!records.some(row=>row.kind==='HIST'))
    bars=[previous,previousEdge.bar,formingAtOpen(warmup[0].bar)]
  }
  const initial=bars
  const openings=[]
  if(sample.version===5){
    for(const row of [...warmup,...ticks]){
      if(row.bar.time!==bars.at(-1).time){
        apply(formingAtOpen(row.bar))
        openings.push({time:row.bar.time,frame:frames.length})
      }
      apply(row.bar,row)
    }
  }else{
    for(const row of ticks)apply(row.bar,row)
  }
  const chartRows=frames.flatMap(({row},i)=>row?.value.state!=null?[{row,frame:i+1}]:[])
  if(initialRow)chartRows.unshift({row:initialRow,frame:0})
  const closed=ticks.filter(row=>!row.bar.forming)
  assert.equal(closed.length,(sample.end-sample.begin)/minute+Number(sample.version===5))
  return {initial,frames,chartRows,openings,closed,ticks}
}

function historyReplay(sample,batches,before,following) {
  const records=rowsOf(batches)
  const edge=records.find(row=>row.kind==='EDGE')
  const history=records.filter(row=>row.kind==='HIST')
  assert.equal(edge.bar.closeTime,following.time)
  assert.equal(history.at(-1).value.state,39)
  assert.equal(history.length,(sample.end-sample.begin)/minute+1)
  const bars=[...before,...records.filter(row=>row.kind!=='EDGE').map(row=>row.bar),{...following,forming:true}]
  assert.ok(bars.every((bar,i)=>bar.time===bars[0].time+i*minute))
  return {bars,history}
}

function checks() {
  return {compared:0,differences:0}
}

function compare(check,actual,expected,where) {
  check.compared++
  if(sameNumericValue(actual,expected))return
  check.differences++
  check.first??={where,expected,actual:actual??null,present:actual!==undefined}
}

function compareLogs(run,expected,version) {
  const actual=parseBatches(pineMessages(run.logs,new RegExp('^(?:BASE|EDGE|HIST|TRADE|END)'+version+'\\|')),version)
  const result={...checks(),batches:expected.length,emittedBatches:actual.length,
    orderExact:actual.length===expected.length && expected.every((b,i)=>actual[i]?.kind===b.kind && actual[i].rows.length===b.rows.length)}
  for(const [i,batch] of expected.entries())for(const [j,row] of batch.rows.entries()){
    for(const [k,value] of row.data.entries())compare(result,actual[i]?.rows[j]?.data[k],value,[i,j,k])
  }
  return result
}

function comparePlots(rows,points) {
  const result=Object.fromEntries(plotTitles.map(title=>[title,checks()]))
  for(const {row,frame} of rows)for(const [i,title] of plotTitles.entries()){
    const point=points(title,i,frame)?.find(p=>p.time===row.bar.time)
    compare(result[title],point?.value,row.value[title],[row.bar.time,row.value.tick])
  }
  return result
}

function compareLedger(run,rows) {
  const result=checks(), ledger=run.fills??[]
  const expected=rows.filter((row,i)=>row.value.closed_trades>(rows[i-1]?.value.closed_trades??0))
  assert.equal(expected.length,rows.at(-1).value.closed_trades)
  compare(result,ledger.length,expected.length,'count')
  for(const [i,row] of expected.entries()){
    const trade=ledger[i]
    const values={entry_time:trade?.entry.time,exit_time:trade?.exit?.time,entry_price:trade?.entry.price,
      exit_price:trade?.exit?.price,quantity:trade&&(trade.side==='short'?-trade.qty:trade.qty),profit:trade?.pnl,fees:trade?.commission}
    for(const [name,value] of Object.entries(values))compare(result,value,row.value[name],[i,name])
  }
  return {...result,trades:expected.length,net:rows.at(-1).value.net}
}

async function reference(ref,version) {
  const file=await readFile(path.join(replayInputs,ref.file))
  assert.equal(sha(file),ref.sha256,ref.file)
  return parseBatches(messagesFromCSV(file.toString('utf8')),version)
}

async function replayNativeLiveBroker(page) {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const {symbol,timeframe,timezone}=fixture.chart
  const market={symbol,timeframe,symbolInfo:{tickerid:symbol,ticker:'BTCUSDT',prefix:'BINANCE',timezone,
    type:'crypto',basecurrency:'BTC',currency:'USDT',session:'24x7',mintick:0.01,pointvalue:1}}
  const samples=await Promise.all(fixture.captures.map(async sample=>{
    const source=sample.sourceLines.join('\n')
    assert.equal(sha(source),sample.source_sha256)
    const [liveLogs,reloadLogs]=await Promise.all([reference(sample.live,sample.version),reference(sample.reload,sample.version)])
    return {...sample,source,liveLogs,reloadLogs}
  }))
  const v5=samples.find(sample=>sample.version===5)
  const v6=samples.find(sample=>sample.version===6)
  const edge5=rowsOf(v5.liveLogs).find(row=>row.kind==='EDGE').bar
  const edge6=rowsOf(v6.reloadLogs).find(row=>row.kind==='EDGE').bar
  const boundaryRaw=await readFile(path.join(replayInputs,fixture.boundary.file))
  assert.equal(sha(boundaryRaw),fixture.boundary.sha256)
  const [boundary]=messagesFromCSV(boundaryRaw.toString('utf8'))
  assert.match(boundary,/^BOUNDARY\|/)
  const end5=parseBatches([boundary.replace('BOUNDARY','EDGE5')],5)[0].rows[0].bar
  assert.equal(end5.time,fixture.boundary.time)
  const captures=[]
  for(const sample of samples){
    const {version,source,begin,end,source_sha256}=sample
    const live=liveReplay(sample,sample.liveLogs,edge6)
    const history=historyReplay(sample,sample.reloadLogs,version===5?[edge6,edge5]:[],version===5?end5:edge5)
    for(const row of live.closed){
      const match=history.history.find(item=>item.bar.time===row.bar.time)
      assert.ok(match && fields.every(name=>row.bar[name]===match.bar[name]))
    }
    const liveRun=await executeChart(page,source,live.initial,market,true,plotTitles,[],[],'live',{},live.frames.map(({bars})=>({bars})),
      {logs:true,frames:true,queuedUpdates:true})
    const historyRun=await executeChart(page,source,history.bars,market,true,plotTitles,[],[],'live',{},[],{logs:true})
    const uncapturedOpens=checks()
    for(const {time,frame} of live.openings)for(const [i,title] of plotTitles.entries()){
      compare(uncapturedOpens,liveRun.frames?.[frame]?.[i]?.some(point=>point.time===time),false,[time,title])
    }
    captures.push({version,begin,end,source_sha256,live:sample.live,reload:sample.reload,ticks:live.ticks.length,liveRows:live.chartRows.length,
      closedBars:live.closed.length,historyRows:history.history.length,openingInputs:live.openings.length,
      models:liveRun.frames?.length??0,expectedModels:live.frames.length+1,liveStatus:liveRun.status,historyStatus:historyRun.status,
      liveMessage:liveRun.message,historyMessage:historyRun.message,uncapturedOpens,
      livePlots:comparePlots(live.chartRows,(_title,i,frame)=>liveRun.frames?.[frame]?.[i]),
      historyPlots:comparePlots(history.history.map(row=>({row})),title=>historyRun.plots?.[title]),
      liveLogs:compareLogs(liveRun,sample.liveLogs,version),historyLogs:compareLogs(historyRun,sample.reloadLogs,version),
      liveLedger:compareLedger(liveRun,live.chartRows.map(({row})=>row)),historyLedger:compareLedger(historyRun,history.history)})
  }
  const metrics=captures.flatMap(c=>[...Object.values(c.livePlots),...Object.values(c.historyPlots),
    c.liveLogs,c.historyLogs,c.liveLedger,c.historyLedger,c.uncapturedOpens])
  return {source:fixture.source,chart:fixture.chart,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,boundary:fixture.boundary,captures,
    comparisons:metrics.reduce((sum,item)=>sum+item.compared,0),differences:metrics.reduce((sum,item)=>sum+item.differences,0)}
}

function liveBrokerReplaySucceeded(report) {
  return report.differences===0 && report.captures.every(c=>c.liveStatus==='model' && c.historyStatus==='model' &&
    c.models===c.expectedModels && c.liveLogs.orderExact && c.historyLogs.orderExact)
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeLiveBroker(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    console.log(JSON.stringify({comparisons:result.comparisons,differences:result.differences,captures:result.captures.map(c=>({
      version:c.version,models:c.models,expectedModels:c.expectedModels,live:c.liveLedger,history:c.historyLedger,
      status:[c.liveStatus,c.historyStatus],message:c.liveMessage??c.historyMessage}))}))
    if(!liveBrokerReplaySucceeded(result))process.exitCode=1
  })
}

module.exports={replayNativeLiveBroker,liveBrokerReplaySucceeded,compareLedger}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
