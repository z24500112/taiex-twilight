// Replay cumulative Pine Logs without reloading the engine between updates.
// node --experimental-strip-types scripts/pine-taiwan-zigzag-updates.cjs <preview> <report> <site API log>
const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {createHash}=require('node:crypto')
const {loadStrategyInputs}=require('./pine-taiwan-strategy-replay.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {chartFields,compareDrawings,compareLogs,inputFile,matchBars,parse}=require('./pine-taiwan-zigzag-projections.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages}=require('../web/tests/browser/pine-logs.cjs')

const fixture='pine-tv-taiwan-zigzag-updates-20261125.json'
const candleFields=['time',...chartFields]
const priceFields=candleFields.filter(field=>field!=='closeTime')
const message=/^TWZ[BTFP]~/
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const sameBar=(a,b)=>candleFields.every(field=>a?.[field]===b?.[field])
const quote=({time,fields})=>({time,...Object.fromEntries(chartFields.map(key=>[key,fields[key]]))})
const sum=checks=>totals(Object.values(checks))

function group(lines){
  const executions=[]
  for(const [index,row] of parse(lines).entries()){
    if(row.tag==='TWZB')executions.push({bar:quote(row),state:row.fields,rows:[]})
    assert.ok(executions.length)
    const current=executions.at(-1)
    assert.equal(row.time,current.bar.time)
    current.rows.push(row)
    current.logEnd=index+1
  }
  return executions
}

async function captureLane(lane,manifest){
  const steps=manifest.captures.filter(c=>c.lane===lane.id)
  assert.equal(steps.length,lane.captures)
  let previous=[], count=0
  for(const [index,spec] of steps.entries()){
    assert.equal(spec.step,index)
    const raw=await inputFile(spec.file,spec.csv_sha256,{packed:spec.packed_sha256})
    const lines=messagesFromCSV(raw.toString('utf8'))
    assert.equal(lines.length,spec.rows)
    assert.deepEqual(lines.slice(0,previous.length),previous)
    const current=group(lines.slice(previous.length))
    assert.deepEqual([current.length,current[0]?.bar.time??null,current.at(-1)?.bar.time??null],
      [spec.executions,spec.first,spec.last])
    spec.executionEnd=count+=current.length
    previous=lines
  }
  const executions=group(previous)
  assert.equal(executions.length,lane.initialBars+lane.updates)
  return {steps,initial:executions.slice(0,lane.initialBars),live:executions.slice(lane.initialBars),executions}
}

function initialTape(lane,initial,reference,bars,warmupCount){
  const first=initial[0].bar.time, last=initial.at(-1)
  const index=reference.findIndex(row=>row.bar.time===first)
  assert.ok(index>=warmupCount,lane.id)
  const nativeWarmup=reference.slice(index-warmupCount,index).map(row=>row.bar)
  const siteWarmup=bars.filter(bar=>bar.time>=nativeWarmup[0].time&&bar.time<first)
  const chart=bars.filter(bar=>bar.time>=first&&bar.time<=last.bar.time)
  const warmupChecks={}, chartChecks={}
  matchBars(nativeWarmup,siteWarmup,warmupChecks,'warmup',priceFields)
  matchBars(initial.map(row=>row.bar),chart,chartChecks,'chart',candleFields)
  const warmup=sum(warmupChecks), inputs=sum(chartChecks)
  const evidence={warmup,chart:inputs,
    ...(warmup.differences&&{warmupDifferences:Object.entries(warmupChecks)
      .filter(([,check])=>check.differences).map(([field,check])=>({field,examples:check.examples}))})}
  if(inputs.differences||warmup.differences!==lane.warmupDifferences) return {evidence,problem:'unexpected input difference'}
  assert.deepEqual([last.state.last,last.state.history,last.state.realtime,last.state.confirmed],[1,1,0,0])
  assert.ok([...siteWarmup,...chart].every(bar=>!bar.forming))
  // The wide minute capture has one independent volume difference. Retain it
  // in the report and use the exact native warmup value for its replay.
  const prefix=siteWarmup.map((bar,i)=>({...bar,...nativeWarmup[i]}))
  const initialBars=[...prefix,...chart]
  initialBars[initialBars.length-1]={...initialBars.at(-1),forming:true}
  return {evidence,bars:initialBars}
}

function aggregateInputs(parent,children){
  const rows=children.filter(bar=>bar.time>=parent.time&&bar.closeTime<=parent.closeTime)
  assert.ok(rows.length&&rows[0].time===parent.time&&rows.at(-1).closeTime===parent.closeTime)
  const results=[]
  let high=-Infinity,low=Infinity,volume=0
  for(const bar of rows){
    high=Math.max(high,bar.high)
    low=Math.min(low,bar.low)
    volume+=bar.volume
    results.push({bar:{time:parent.time,closeTime:parent.closeTime,open:rows[0].open,high,low,close:bar.close,volume},
      observedThrough:bar.closeTime})
  }
  return results
}

function updateTape(initial,live,main,children){
  const parents=new Map(main.map(bar=>[bar.time,bar]))
  const prefixes=new Map(), current=[...initial], updates=[], inputs=[]
  for(const {bar,state} of live){
    const parent=parents.get(bar.time)
    assert.ok(parent)
    assert.equal(bar.closeTime,parent.closeTime)
    if(!prefixes.has(bar.time))prefixes.set(bar.time,
      children?aggregateInputs(parent,children):[{bar:parent,observedThrough:parent.closeTime}])
    const site=prefixes.get(bar.time).find(sample=>sameBar(bar,sample.bar))
    const previous=current.at(-1), forming=state.confirmed===0
    const snapshot={...(site?.bar??bar),forming}
    assert.deepEqual([state.realtime,state.history,state.last],[1,0,1])
    if(state.confirmed)assert.ok(sameBar(bar,parent),'The closing update must match the site candle')
    if(bar.time===previous.time){
      assert.ok(previous.forming)
      current[current.length-1]=snapshot
    }else{
      assert.ok(bar.time>previous.time&&!previous.forming)
      current.push(snapshot)
    }
    updates.push({bars:[...current]})
    inputs.push({time:bar.time,confirmed:!!state.confirmed,isNew:!!state.new,volume:bar.volume,
      ...(site?{siteThrough:site.observedThrough}:{siteThrough:null})})
  }
  return {updates,inputs}
}

async function replay(page,source,initial,updates,market,libraries,calendars,executions,frames){
  const run=await executeChart(page,source,initial,market,false,[],[],[],'live',{},updates,
    {libraries,calendars,logs:true,drawingFrames:true})
  if(run.status!=='model')return {status:run.status,message:run.message}
  const actual=group(pineMessages(run.logs,message))
  const checks={},drawingChecks={}, last=executions.at(-1).bar.time
  record(checks,'executions',last,executions.length,actual.length)
  record(checks,'renderedFrames',last,frames.length,run.drawingFrames.length)
  for(const [i,expected] of executions.entries())compareLogs(checks,expected.rows,actual[i]?.rows??[])
  let pivots=0, projections=0
  for(const [i,frame] of frames.entries()){
    record(checks,'log.frame',frame.bar.time,frame.logEnd,run.logFrames[i])
    const {pivots:count,projected}=compareDrawings(drawingChecks,run.drawingFrames[i]??{},
      {rows:frame.rows,spec:{last:frame.bar.time}})
    pivots+=count
    projections+=projected
  }
  return {status:run.status,executions:actual.length,models:run.drawingFrames.length,
    totals:sum(checks),drawings:{...sum(drawingChecks),pivots,projections},checks,drawingChecks}
}

async function main(){
  const [dist,out,receipt]=process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report and site API receipt')
  const {native,inputs,site,market,calendars}=await loadStrategyInputs(fixture,receipt)
  const library=await inputFile(native.library.file,native.library.sha256)
  inputs.library=sha(library)
  const libraries=[{...native.library,source:library.toString('utf8')}]
  const reference={}
  for(const [name,warmup] of Object.entries(native.warmup)){
    const raw=gunzipSync(await read(warmup.file))
    assert.equal(inputs['warmup_'+name]=sha(raw),warmup.csv_sha256)
    reference[name]=parseChartExport(raw,warmup.plots,{allowExtra:true})
  }
  await withPineBrowser(dist,async (page,runtime_sha256)=>{
    const cases=[]
    for(const lane of native.lanes){
      const program=native.sources[lane.id]
      const source=(await inputFile(program.file,program.sha256)).toString('utf8')
      const {steps,initial,live,executions}=await captureLane(lane,native)
      const bars=site.lookup.get('2330-'+lane.timeframe)
      const marketAtFrame={...market,timeframe:lane.timeframe}
      const tape=initialTape(lane,initial,reference[lane.warmup],bars,native.warmup[lane.warmup].bars)
      const evidence={id:lane.id,timeframe:lane.timeframe,source_sha256:program.sha256,
        exports:steps.length,initialBars:initial.length,last:executions.at(-1).bar.time,updates:live.length,
        inputs:tape.evidence}
      if(tape.problem){
        cases.push({...evidence,status:'inputs',message:tape.problem})
        continue
      }
      const next=updateTape(tape.bars,live,bars,lane.timeframe==='30'?site.lookup.get('2330-5'):undefined)
      const siteUpdates=next.inputs.filter(row=>row.siteThrough!==null).length
      assert.equal(siteUpdates,lane.siteUpdates,lane.id)
      const individually=[initial.at(-1),...live]
      const run=await replay(page,source,tape.bars,next.updates,marketAtFrame,libraries,calendars,executions,individually)
      let combined
      if(lane.timeframe==='1D'){
        const published=steps.map(({executionEnd})=>executions[executionEnd-1])
        const batches=steps.slice(1).map(({executionEnd})=>next.updates[executionEnd-initial.length-1])
        combined=await replay(page,source,tape.bars,batches,marketAtFrame,libraries,calendars,executions,published)
      }
      const row={...evidence,siteUpdates,nativeUpdates:live.length-siteUpdates,snapshots:next.inputs,run,...(combined&&{combined})}
      cases.push(row)
      console.log(JSON.stringify({id:lane.id,status:run.status,message:run.message,executions:run.executions,models:run.models,
        siteUpdates,warmup:tape.evidence.warmup,totals:run.totals,drawings:run.drawings,
        combined:combined&&{totals:combined.totals,drawings:combined.drawings,models:combined.models},
        different:Object.entries(run.checks??{}).filter(([,check])=>check.differences).map(([name,check])=>[name,check.examples]),
        drawingErrors:Object.entries(run.drawingChecks??{}).filter(([,check])=>check.differences).map(([name,check])=>[name,check.examples])}))
    }
    const passed=run=>run?.status==='model'&&run.totals?.differences===0&&run.drawings?.differences===0
    const summary={
      passed:cases.filter(row=>passed(row.run)&&(!row.combined||passed(row.combined))).length,
      updates:cases.reduce((n,c)=>n+c.updates,0),
      siteUpdates:cases.reduce((n,c)=>n+(c.siteUpdates??0),0),
      nativeUpdates:cases.reduce((n,c)=>n+(c.nativeUpdates??0),0),
      logs:totals(cases.flatMap(row=>row.run?.totals??[])),
      drawings:totals(cases.flatMap(row=>row.run?.drawings??[])),
      modelFrames:cases.reduce((n,c)=>n+(c.run?.models??0),0),
    }
    await writeFile(out,JSON.stringify({runtime_sha256,fixture,inputs,symbol:native.symbol,summary,cases},null,2)+'\n')
    console.log(JSON.stringify(summary))
    if(summary.passed!==native.lanes.length)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
