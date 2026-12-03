// node --experimental-strip-types scripts/pine-taiwan-legacy-params.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {withPineBrowser,executeChart,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {siteHistory,checkValue} = require('./pine-taiwan-inputs.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-legacy-params-20261125.json'
const read=file=>readFile(join(replayInputs,file))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const types=['int','float','bool','source','timeframe','symbol','session','string']
const parseNumber=text=>{
  if(text==='∅')return null
  const value=Number(text.replaceAll(',',''))
  assert.ok(text&&Number.isFinite(value),text)
  return value
}
function fnv32(value){
  let hash=2166136261
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}

async function readChecked({file,sha256}){
  const raw=await read(file)
  assert.equal(sha(raw),sha256,file)
  return raw
}

function prepareCapture(spec,packet,history){
  const capture=packet.sets.find(set=>set.id===spec.id)
  assert.equal(capture.indexes.length,spec.rows,spec.id)
  const visible=capture.indexes.map(index=>{
    const [date,...values]=packet.observations[index]
    assert.equal(values.length,4+packet.plots.length,spec.id)
    return {date,h:values.slice(0,4),vals:values.slice(4),heading:capture.heading}
  })
  assert.equal(fnv32(JSON.stringify(visible)),spec.fnv32,spec.id)
  const remote=history.find(h=>h.symbol===spec.requested&&h.timeframe===spec.requestedTimeframe)
  assert.ok(remote,spec.id)
  const rows=[], excluded=[]
  for(const {date,h,vals} of visible){
    const time=Date.parse(date.replace("'26",'2026')+' 09:00 GMT+0800')
    const bar=history[0].index.get(time)
    assert.ok(bar,`${spec.id} ${date}`)
    assert.deepEqual(h.map(parseNumber),[bar.open,bar.high,bar.low,bar.close],spec.id)
    if(spec.transient){
      assert.ok(vals.every(value=>value==='∅'),spec.id)
      excluded.push({time,reason:spec.transient})
      continue
    }
    const values=Object.fromEntries(packet.plots.map((title,i)=>[title,parseNumber(vals[i])]))
    assert.equal(values.Volume,bar.volume,spec.id)
    const ref=remote.index.get(values['Remote Time'])
    if(spec.unmatchedRemote&&time>=spec.unmatchedRemote.time){
      assert.equal(ref,undefined,spec.id)
      assert.equal(values['Remote Time'],spec.unmatchedRemote.time,spec.id)
      excluded.push({time,reference:{time:values['Remote Time'],close:values['Remote Close'],volume:values['Remote Volume']},reason:spec.unmatchedRemote.reason})
      continue
    }
    assert.ok(ref,`${spec.id} ${date} reference ${values['Remote Time']}`)
    const source=spec.settings['Main source']
    assert.deepEqual([values['Remote Close'],values['Remote Volume'],values['Remote Source']],[ref.close,ref.volume,ref[source]],spec.id)
    rows.push({time,values})
  }
  assert.equal(excluded.length,spec.transient?spec.rows:(spec.unmatchedRemote?.rows??0),spec.id)
  return {...spec,heading:capture.heading,rows,excluded}
}

function compare(capture,frame,keyOf,source_sha256){
  const indexes=Object.fromEntries(Object.entries(frame?.plots??{}).map(([title,points])=>[title,new Map(points.map(point=>[point.time,point.value]))]))
  const checks={}
  for(const {time,values} of capture.rows)
    for(const [title,value] of Object.entries(values))checkValue(checks,title,time,value,indexes['LI '+title]?.get(time),10)
  const settingsDifferences=Object.entries(capture.settings).flatMap(([title,expected])=>{
    const actual=frame?.values?.[keyOf.get(title)]
    return actual===expected?[]:[{title,expected,actual:actual??null}]
  })
  return {id:capture.id,version:Number(capture.program.slice(1)),source_sha256,heading:capture.heading,
    rows:capture.rows.length,excluded:capture.excluded,settings:capture.settings,settingsDifferences,
    reads:frame?.reads?.filter(([kind])=>kind!=='calendar')??[],checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report path')
  const raw=await read(fixtureFile), fixture=JSON.parse(raw)
  const [history,tape]=await Promise.all([siteHistory(fixture),readChecked(fixture.raw).then(gunzipSync)])
  assert.equal(sha(tape),fixture.raw.raw_sha256)
  const packet=JSON.parse(tape)
  const captures=fixture.captures.map(spec=>prepareCapture(spec,packet,history))
  const plotTitles=packet.plots.map(title=>'LI '+title)
  const [{bars,calendars,symbol,timeframe,session,symbolInfo},...other]=history
  const market={symbol,timeframe,session,symbolInfo}
  const feeds=other.flatMap(({symbol,timeframe,bars,symbolInfo})=>[timeframe,timeframe.slice(1)].map(tf=>({symbol,timeframe:tf,bars,symbolInfo})))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], inputSchemas={}, diagnostics=[], schemaDifferences=[]
    for(const [program,meta] of Object.entries(fixture.sources)){
      const source=(await readChecked(meta)).toString()
      assert.equal(source,packet.programs[program])
      const active=captures.filter(spec=>spec.program===program&&!spec.transient)
      const defaults=active.find(spec=>spec.id.endsWith('-default')).settings
      const updates=active.filter(spec=>!spec.id.endsWith('-default')&&!spec.id.endsWith('-october'))
      const keyOf=new Map(Object.keys(defaults).map((title,i)=>[title,'input_'+i]))
      const inputUpdates=updates.map(spec=>Object.fromEntries(Object.entries(spec.settings).map(([title,value])=>[keyOf.get(title),value])))
      const run=await executeChart(page,source,bars,market,false,plotTitles,feeds,[],'static',{},[],{inputs:true,reads:true,calendars,inputUpdates})
      inputSchemas[program]=run.inputs??[]
      const actual=run.inputs?.map(input=>[input.key,input.title,input.type,input.defval])
      const expected=Object.entries(defaults).map(([title,value],i)=>[keyOf.get(title),title,types[i],value])
      if(JSON.stringify(actual)!==JSON.stringify(expected))schemaDifferences.push({program,expected,actual:actual??null})
      if(run.status!=='model'||run.inputFrames?.length!==updates.length+1)
        diagnostics.push({program,status:run.status,message:run.message,frames:run.inputFrames?.length})
      for(const spec of active){
        const frameIndex=updates.indexOf(spec)+1
        cases.push(compare(spec,run.inputFrames?.[frameIndex],keyOf,meta.sha256))
      }
    }
    const excluded=captures.filter(spec=>spec.transient).map(({id,heading,excluded})=>({id,heading,excluded}))
    const summary={...totals(cases.map(c=>c.totals)),cases:cases.length,
      rows:cases.reduce((sum,c)=>sum+c.rows,0),unmatched:cases.reduce((sum,c)=>sum+c.excluded.length,0),
      transient:excluded.reduce((sum,c)=>sum+c.excluded.length,0),
      settingsDifferences:cases.reduce((sum,c)=>sum+c.settingsDifferences.length,0),schemaDifferences:schemaDifferences.length,
      inputs:Object.fromEntries(history.map(h=>[h.symbol+'/'+h.timeframe,h.bars.length])),
      maxError:Math.max(...cases.flatMap(c=>Object.values(c.checks).map(v=>v.maxError)))}
    const inputs={native:sha(raw),tape:fixture.raw.sha256,site:fixture.site.sha256,daily:fixture.dailyHistory.sha256,higher:fixture.higherHistory.sha256}
    const report={fixture:fixtureFile,inputs,runtime_sha256,method:'static-legacy-parameter-updates',referenceDecimals:10,inputSchemas,
      schemaDifferences,diagnostics,cases,excluded,summary,
      passed:cases.length===11&&summary.rows===114&&summary.differences===0&&summary.settingsDifferences===0&&schemaDifferences.length===0&&diagnostics.length===0}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,diagnostics,schemas:schemaDifferences.map(item=>item.program)}))
    if(!report.passed)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
