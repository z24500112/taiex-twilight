const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName='pine-tv-btcusdt-historical-fills-20261123.json'
const fixtureHash='71e92df328f904a6c30cecaab467501adfb0f800cba13105e4c0b5619992fc6f'
const priceFields=['time','closeTime','open','high','low','close','volume']
const minute=60000
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const counts=()=>({compared:0,differences:0})

function parseRows(messages,tag,columns) {
  return messages.map(message=>{
    assert.ok(message.startsWith(tag+'|'),message.slice(0,80))
    const cells=message.slice(tag.length+1).split(',')
    assert.equal(cells.length,columns.length)
    return Object.fromEntries(cells.map((cell,i)=>{
      assert.ok(cell==='NaN' || /^-?\d+(?:\.\d+)?$/.test(cell),cell)
      return [columns[i],cell==='NaN'?null:Number(cell)]
    }))
  })
}

async function captureRows(ref,tag,columns) {
  const bytes=await readFile(path.join(replayInputs,ref.file))
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return parseRows(messagesFromCSV(bytes.toString('utf8')),tag,columns)
}

function program(ref) {
  const source=ref.sourceLines.join('\n')
  assert.equal(sha(source),ref.source_sha256,ref.name??source.slice(0,80))
  return source
}

function bar(row,forming=false) {
  assert.ok(row && priceFields.every(name=>Number.isFinite(row[name])) && row.closeTime===row.time+minute)
  return {...Object.fromEntries(priceFields.map(name=>[name,row[name]])),forming}
}

function compare(check,actual,expected,at) {
  check.compared++
  if(sameNumericValue(actual,expected))return
  check.differences++
  check.first??={at,expected,actual:actual??null,present:actual!==undefined}
}

function compareColumns(expect,actual,columns){
  const checks=Object.fromEntries(columns.map(name=>[name,counts()]))
  for(const [i,row] of expect.entries())for(const name of columns)
    compare(checks[name],actual[i]?.[name],row[name],[row.time,row.tick??i])
  return checks
}

function compareLedger(trades,rows){
  const expect=rows.filter((row,i)=>row.closed>(rows[i-1]?.closed??0))
  assert.equal(expect.length,rows.at(-1).closed)
  const check=counts()
  compare(check,trades.length,expect.length,'count')
  for(const [i,row] of expect.entries()){
    const t=trades[i]
    const values={entryTime:t?.entry.time,exitTime:t?.exit?.time,entryPrice:t?.entry.price,exitPrice:t?.exit?.price,
      qty:t&&(t.side==='short'?-t.qty:t.qty),tradeProfit:t?.pnl,fee:t?.commission}
    for(const [name,value] of Object.entries(values))compare(check,value,row[name],[i,name])
  }
  return {...check,trades:expect.length,net:rows.at(-1).profit}
}

function captureMeta(ref) {
  return {version:ref.version,file:ref.file,sha256:ref.sha256,source_sha256:ref.source_sha256}
}

async function historicalStrategy(page,fixture,ref,boundaries,market){
  const columns=fixture.historicalColumns,titles=fixture.historicalPlots
  const tag='HF'+ref.version
  const expected=await captureRows(ref,tag,columns)
  const committed=new Map()
  for(const row of expected){
    const previous=committed.get(row.time)
    if(previous){
      assert.equal(row.tick,previous.tick+1)
      assert.ok(priceFields.every(name=>previous[name]===row[name]))
    }else assert.equal(row.tick,1)
    committed.set(row.time,row)
  }
  const closed=[...committed.values()]
  assert.equal(closed[0].state,71)
  assert.equal(closed.at(-1).state,39)
  assert.ok(closed.every((row,i)=>row.time===closed[0].time+i*minute && row.index===i))
  const before=bar(boundaries.get(closed[0].time-minute))
  const following=bar(boundaries.get(closed.at(-1).closeTime),true)
  const run=await executeChart(page,program(ref),[before,...closed.map(row=>bar(row)),following],
    market,true,titles,[],[],'live',{},[],{logs:true})
  const actual=parseRows(pineMessages(run.logs,new RegExp('^'+tag+'\\|')),tag,columns)
  const actualByTick=new Map(actual.map(row=>[row.time+'/'+row.tick,row]))
  const checks=compareColumns(expected,expected.map(row=>actualByTick.get(row.time+'/'+row.tick)),columns)
  const plots=Object.fromEntries(titles.map(name=>[name,counts()]))
  for(const row of closed)for(const name of titles){
    const p=run.plots?.[name]?.find(point=>point.time===row.time)
    compare(plots[name],p?.value,row[name],row.time)
  }
  const expectedSequence=expected.map(row=>[row.time,row.tick])
  return {...captureMeta(ref),onClose:ref.onClose,bars:closed.length,logged:expected.length,observed:actual.length,
    first:closed[0].time,last:closed.at(-1).time,status:run.status,message:run.message,
    exactSequence:JSON.stringify(actual.map(row=>[row.time,row.tick]))===JSON.stringify(expectedSequence),
    recalcBars:closed.filter(row=>row.tick>1).map(row=>[row.time,row.tick]),checks,plots,ledger:compareLedger(run.fills??[],expected)}
}

async function declaredWindow(page,fixture,ref,boundaries,market,earlier){
  const tag='WINDOW'+ref.version
  const expected=await captureRows(ref,tag,fixture.windowColumns)
  const seed=expected.findIndex(row=>row.state===21)
  assert.equal(seed,ref.limited?2:1)
  assert.ok(expected.slice(seed+1).every(row=>row.time===expected[seed].time && row.state===24))
  const first=expected[0]
  const preceding=ref.limited?boundaries.get(first.time-minute):earlier
  assert.equal(preceding.closeTime,first.time)
  const fixed=[bar(preceding),...expected.slice(0,seed).map(row=>bar(row))]
  const initial=[...fixed,bar(expected[seed],true)]
  const updates=expected.slice(seed+1).map(row=>({bars:[...fixed,bar(row,true)]}))
  // The unrestricted original logs only the two most recent timestamps.
  // Its absolute bar index depends on earlier bars outside the export.
  const columns=fixture.windowColumns.filter(name=>ref.limited||name!=='index')
  const titles=ref.limited?['index','prior']:['prior']
  const run=await executeChart(page,program(ref),initial,market,false,titles,[],[],'live',{},updates,
    {logs:true,frames:true,queuedUpdates:true})
  const actual=parseRows(pineMessages(run.logs,new RegExp('^'+tag+'\\|')),tag,fixture.windowColumns)
  const checks=compareColumns(expected,actual,columns)
  const plots=Object.fromEntries(titles.map(name=>[name,counts()]))
  for(const [i,row] of expected.entries())for(const [j,name] of titles.entries()){
    // Vela preserves the source order of series even when only one title is
    // selected for the final context, so prior is always the second series.
    const col=ref.limited?j:1
    const point=run.frames?.[Math.max(0,i-seed)]?.[col]?.find(p=>p.time===row.time)
    compare(plots[name],point?.value,row[name],i)
  }
  return {...captureMeta(ref),limited:ref.limited,logged:expected.length,observed:actual.length,first:first.time,
    seedTime:expected[seed].time,seedState:expected[seed].state,models:run.frames?.length??0,expectedModels:1+updates.length,
    status:run.status,message:run.message,checks,plots}
}

async function replayNativeHistoricalFills(page){
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const {symbol,timeframe,timezone}=fixture.chart
  const market={symbol,timeframe,symbolInfo:{tickerid:symbol,ticker:'BTCUSDT',prefix:'BINANCE',timezone,
    type:'crypto',basecurrency:'BTC',currency:'USDT',session:'24x7',mintick:0.01,pointvalue:1}}
  program(fixture.boundary)
  const boundaryRows=await captureRows(fixture.boundary,'BOUND',priceFields)
  const boundaries=new Map(boundaryRows.map(row=>[row.time,row]))
  const captures=[]
  for(const sample of fixture.captures)captures.push(await historicalStrategy(page,fixture,sample,boundaries,market))
  const firstWindow=await captureRows(fixture.windows[0],'WINDOW5',fixture.windowColumns)
  const windows=[]
  for(const sample of fixture.windows)windows.push(await declaredWindow(page,fixture,sample,boundaries,market,firstWindow[1]))
  const diagnostics=[]
  for(const ref of fixture.diagnostics){
    const run=await executeChart(page,program(ref),[bar(boundaryRows[0])],market)
    diagnostics.push({version:ref.version,source_sha256:ref.source_sha256,referenceStage:ref.stage,reference:ref.message,
      status:run.status,prepared:run.prepared,message:run.message,
      matched:run.status==='diagnostic'&&run.message?.endsWith(ref.message)===true})
  }
  // The official account restriction leaves the v6 execution mode unverified.
  // Keep a distinct regression check so the local runtime cannot silently
  // substitute normal historical execution for this unsupported option.
  const unsupported=await executeChart(page,`//@version=6
strategy("Historical tick execution", calc_on_every_history_tick=true)
plot(close)`,[bar(boundaryRows[0])],market)
  const localRestriction={status:unsupported.status,prepared:unsupported.prepared,rendered:unsupported.rendered,message:unsupported.message}
  const metrics=[...captures.flatMap(c=>[...Object.values(c.checks),...Object.values(c.plots),c.ledger]),
    ...windows.flatMap(c=>[...Object.values(c.checks),...Object.values(c.plots)])]
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,chart:fixture.chart,
    boundary:fixture.boundary,captures,windows,diagnostics,nativeRestriction:fixture.nativeRestriction,localRestriction,
    comparisons:metrics.reduce((n,c)=>n+c.compared,0),differences:metrics.reduce((n,c)=>n+c.differences,0)}
}

function historicalFillsSucceeded(report){
  return report.differences===0 && report.diagnostics.every(r=>r.matched) &&
    report.localRestriction.status==='diagnostic' && report.localRestriction.prepared && !report.localRestriction.rendered &&
    report.localRestriction.message?.includes('尚未實作 calc_on_every_history_tick=true') &&
    report.captures.every(c=>c.status==='model' && c.exactSequence) &&
    report.windows.every(c=>c.status==='model' && c.logged===c.observed && c.models===c.expectedModels)
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const replay=await replayNativeHistoricalFills(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...replay},null,2)+'\n')
    const mismatch=checks=>Object.fromEntries(Object.entries(checks).filter(([,p])=>p.differences))
    console.log(JSON.stringify({comparisons:replay.comparisons,differences:replay.differences,captures:replay.captures.map(c=>({
      v:c.version,onClose:c.onClose,status:c.status,sequence:c.exactSequence,rows:[c.logged,c.observed],ledger:c.ledger,
      differing:mismatch(c.checks),message:c.message})),windows:replay.windows.map(c=>({
        v:c.version,limited:c.limited,status:c.status,rows:[c.logged,c.observed],differing:mismatch(c.checks)
      })),diagnostics:replay.diagnostics,localRestriction:replay.localRestriction}))
    if(!historicalFillsSucceeded(replay))process.exitCode=1
  })
}

module.exports={replayNativeHistoricalFills,historicalFillsSucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
