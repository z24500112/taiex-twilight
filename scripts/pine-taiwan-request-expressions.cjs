// node --experimental-strip-types scripts/pine-taiwan-request-expressions.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {withPineBrowser,executeChart,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {siteHistory,checkValue} = require('./pine-taiwan-inputs.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-request-expressions-20261125.json'
const read=file=>readFile(join(replayInputs,file))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function fnv32(value){
  let hash=2166136261
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}
function number(text){
  if(text==='∅')return null
  const value=Number(text.replaceAll(',','').replace('−','-'))
  assert.ok(text&&Number.isFinite(value),text)
  return value
}
async function readChecked({file,sha256}){
  const raw=await read(file)
  assert.equal(sha(raw),sha256,file)
  return raw
}

function matchedRows(packet,capture,history,month,week){
  const stateful=capture.id==='v4-stateful'?packet.followup.stateful:undefined
  const visible=packet.indices[capture.version].map((index,i)=>{
    const [date,prices,values]=packet.rows[index]
    assert.equal(values.length,packet.codes.length,date)
    const rows=Object.fromEntries(packet.codes.map((code,j)=>[code,values[j]]))
    if(stateful)Object.assign(rows,stateful.differences[i])
    return {x:packet.anchors[i],date,prices,heading:stateful?.heading??packet.snapshots[capture.version].head,rows}
  })
  assert.equal(fnv32(JSON.stringify(visible)),capture.fnv32,capture.id)
  assert.deepEqual([visible.length,visible[0].date,visible.at(-1).date],[capture.rows,capture.first,capture.last],capture.id)
  return visible.map(({date,prices,rows})=>{
    const time=Date.parse(date.replace("'26",'2026')+' 09:00 GMT+0800')
    const bar=history.index.get(time)
    assert.ok(bar,date)
    const values=Object.fromEntries(Object.entries(rows).map(([key,value])=>[key,number(value)]))
    assert.deepEqual([...prices.map(number),values.CV],[bar.open,bar.high,bar.low,bar.close,bar.volume],date)
    const monthly=month.index.get(values.MT), weekly=week.index.get(values.WT)
    assert.ok(monthly&&weekly,capture.id+' '+date)
    assert.deepEqual([values.MC,values.MV,values.MS],[monthly.close,monthly.volume,monthly.high],capture.id+' month '+date)
    assert.deepEqual([values.WC,values.WV],[weekly.close,weekly.volume],capture.id+' week '+date)
    return {time,values}
  })
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report path')
  const raw=await read(fixtureFile), fixture=JSON.parse(raw)
  const [history,tape]=await Promise.all([siteHistory(fixture),readChecked(fixture.raw).then(gunzipSync)])
  assert.equal(sha(tape),fixture.raw.raw_sha256)
  const packet=JSON.parse(tape)
  const [primary,...other]=history
  const [month,week]=fixture.reference.map(({symbol,timeframe})=>other.find(h=>h.symbol===symbol&&h.timeframe===timeframe))
  const {bars,calendars,symbol,timeframe,session,symbolInfo}=primary, market={symbol,timeframe,session,symbolInfo}
  assert.deepEqual([packet.window,packet.chart,packet.resolution],[fixture.window,symbol,timeframe])
  assert.deepEqual(packet.settings,{session,timezone:fixture.timezone,adjustment:fixture.adjustment,...fixture.settings})
  const plotTitles=packet.codes.map(title=>'RX '+title)
  const feeds=other.flatMap(({symbol,timeframe,bars,symbolInfo})=>[timeframe,timeframe.slice(1)].map(tf=>({symbol,timeframe:tf,bars,symbolInfo})))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const capture of fixture.captures){
      const sourceSpec=fixture.sources[capture.id]
      const source=(await readChecked(sourceSpec)).toString()
      const v=capture.version, rows=matchedRows(packet,capture,primary,month,week)
      assert.equal(fnv32(source),capture.id==='v4-stateful'?packet.followup.stateful.sourceFNV:packet.sourceHashes[v],capture.id)
      const result=await executeChart(page,source,bars,market,false,plotTitles,feeds,[],'static',{},[],{inputs:true,reads:true,calendars})
      const indexes=Object.fromEntries(Object.entries(result.plots??{}).map(([title,points])=>[title,new Map(points.map(point=>[point.time,point.value]))]))
      const checks={}
      for(const {time,values} of rows)
        for(const [title,value] of Object.entries(values))checkValue(checks,title,time,value,indexes['RX '+title]?.get(time))
      const settings=Object.fromEntries((result.inputs??[]).map(input=>[input.title,input.defval]))
      const settingsMatch=JSON.stringify(settings)===JSON.stringify(fixture.settings)
      cases.push({id:capture.id,version:v,rows:rows.length,...(result.message&&{message:result.message}),status:result.status,
        source_sha256:sourceSpec.sha256,settings,settingsMatch,reads:result.reads.filter(([kind])=>kind!=='calendar'),
        checks,totals:totals(Object.values(checks))})
    }
    for(const spec of fixture.diagnostics){
      const source=(await readChecked(spec.program)).toString(), native=packet.followup.diagnostics[spec.version]
      assert.equal(source,native.source)
      assert.equal(fnv32(source),native.source_sha32)
      assert.deepEqual([spec.line,spec.column,spec.message],[native.line,native.column,native.message])
      assert.ok(native.raw[0].endsWith('Error at '+spec.line+':'+spec.column+'.'))
      assert.equal(native.raw[1],'text '+spec.message)
      const actual=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{calendars})
      const expected='第 '+spec.line+' 行，第 '+spec.column+' 欄：Pine Script v'+spec.version+
        ' Error at @L'+spec.line+':C'+(spec.column-1)+': '+spec.message
      diagnostics.push({id:spec.id,version:spec.version,source_sha256:spec.program.sha256,line:spec.line,column:spec.column,
        native:spec.message,actual:actual.message??null,status:actual.status,
        matched:actual.status==='diagnostic'&&!actual.prepared&&!actual.rendered&&actual.message===expected})
    }
    const summary={...totals(cases.map(c=>c.totals)),cases:cases.length,
      rows:cases.reduce((sum,c)=>sum+c.rows,0),inputs:Object.fromEntries(history.map(h=>[h.symbol+'/'+h.timeframe,h.bars.length])),
      diagnostics:{compared:diagnostics.length,matched:diagnostics.filter(result=>result.matched).length},
      maxError:Math.max(...cases.flatMap(c=>Object.values(c.checks).map(v=>v.maxError)))}
    const inputs={native:sha(raw),tape:fixture.raw.sha256,site:fixture.site.sha256,daily:fixture.dailyHistory.sha256,higher:fixture.higherHistory.sha256}
    const report={fixture:fixtureFile,inputs,runtime_sha256,method:'static-request-expression-replay',cases,diagnostics,summary,
      passed:cases.length===7&&summary.rows===77&&summary.differences===0&&cases.every(c=>c.status==='model'&&c.settingsMatch)&&
        diagnostics.length===3&&diagnostics.every(result=>result.matched)}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,cases:cases.map(c=>[c.id,c.status,c.settingsMatch,c.totals.differences,c.message]),
      diagnostics:diagnostics.map(result=>[result.id,result.status,result.matched,result.actual])}))
    if(!report.passed)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
