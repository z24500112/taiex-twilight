// node --experimental-strip-types scripts/pine-taiwan-nested-expressions.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {withPineBrowser,executeChart,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {siteHistory,checkValue} = require('./pine-taiwan-inputs.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-nested-expressions-20261125.json'
const read=file=>readFile(join(replayInputs,file))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function fingerprint(value){
  let hash=2166136261
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}
const numeric=text=>{
  if(text==='∅')return null
  const number=Number(text.replaceAll(',','').replace('−','-'))
  assert.ok(text&&Number.isFinite(number),text)
  return number
}

async function readChecked(spec){
  const bytes=await read(spec.file)
  assert.equal(sha(bytes),spec.sha256,spec.file)
  return bytes
}

function nativeSample(packet,chart){
  assert.deepEqual(packet.marketFields,['Open','High','Low','Close','Vol'])
  return packet.quoteAxis.map(([,date,quote])=>{
    const time=Date.parse(date.replace("'26",'2026')+' 09:00 GMT+0800')
    const bar=chart.index.get(time)
    assert.ok(bar,date)
    const [open,high,low,close,volume]=quote
    assert.deepEqual([open,high,low,close].map(numeric),[bar.open,bar.high,bar.low,bar.close],date)
    const shown=volume.match(/^([\d,.]+)\s+M$/u)
    assert.ok(shown,volume)
    assert.equal(numeric(shown[1]),Math.round(bar.volume/1e4)/100,date)
    return time
  })
}

async function compare(page,fixture,packet,history,market,feeds,capture,times){
  const spec=fixture.sources[capture.id]
  const source=(await readChecked(spec)).toString()
  const observed=packet.captures.find(row=>row.id===capture.id)
  assert.ok(observed&&observed.values.length===capture.rows,capture.id)
  assert.deepEqual([observed.title,observed.sourceFNV],[capture.title,capture.sourceFNV])
  assert.equal(fingerprint(source),observed.sourceFNV,capture.id)
  const model=await executeChart(page,source,history.bars,market,false,packet.columns,feeds,[],'static',{},[],
    {reads:true,calendars:history.calendars})
  const plots=Object.fromEntries(Object.entries(model.plots??{}).map(([title,points])=>[title,new Map(points.map(point=>[point.time,point.value]))]))
  const checks={}
  for(const [i,time] of times.entries()){
    const row=observed.values[i]
    assert.equal(row.length,packet.columns.length,capture.id)
    for(const [j,title] of packet.columns.entries())checkValue(checks,title,time,numeric(packet.dictionary[row[j]]),plots[title]?.get(time))
  }
  return {id:capture.id,version:capture.version,mode:capture.mode,source_sha256:spec.sha256,rows:times.length,status:model.status,
    ...(model.message&&{message:model.message}),reads:model.reads.filter(([kind])=>kind!=='calendar'),checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report path')
  const raw=await read(fixtureFile),fixture=JSON.parse(raw)
  const [histories,tape,boundTape]=await Promise.all([
    siteHistory(fixture),readChecked(fixture.raw).then(gunzipSync),readChecked(fixture.bound).then(gunzipSync),
  ])
  assert.equal(sha(tape),fixture.raw.raw_sha256)
  assert.equal(sha(boundTape),fixture.bound.raw_sha256)
  const packet=JSON.parse(tape),bound=JSON.parse(boundTape),chart=histories[0]
  assert.deepEqual([packet.symbol,packet.timeframe,packet.timeZone,packet.range,packet.captureUtc,packet.adjustDividends],
    [fixture.symbol,fixture.timeframe,fixture.timezone,fixture.window,fixture.captureUtc,false])
  assert.deepEqual(packet.columns,['HX','BA','MC','MO','NI','NB','ND','NP','NF','NU','NW','NE'])
  assert.deepEqual([bound.columns,bound.captureRange,bound.captureUtc,bound.quotesFNV],
    [packet.columns,packet.range,fixture.bound.captureUtc,fingerprint(JSON.stringify(packet.quoteAxis))])
  assert.ok(bound.captures.every(c=>c.readbackVerified))
  const times=nativeSample(packet,chart)
  assert.deepEqual([times.length,times[0],times.at(-1)],[12,Date.parse(fixture.window[0]+'T09:00:00+08:00'),
    Date.parse(fixture.window.at(-1)+'T09:00:00+08:00')])
  const {symbol,timeframe,session,symbolInfo}=chart,market={symbol,timeframe,session,symbolInfo}
  const feeds=histories.flatMap(({symbol,timeframe,bars,symbolInfo})=>
    [timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,bars,symbolInfo})))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const capture of fixture.captures){
      const source=capture.id.startsWith('bound-')?bound:packet
      cases.push(await compare(page,fixture,source,chart,market,feeds,capture,times))
    }
    const summary={...totals(cases.map(result=>result.totals)),cases:cases.length,rows:cases.reduce((n,row)=>n+row.rows,0),
      inputs:Object.fromEntries(histories.map(row=>[row.symbol+'/'+row.timeframe,row.bars.length]))}
    const inputs={native:sha(raw),tape:fixture.raw.sha256,bound:fixture.bound.sha256,site:fixture.site.sha256,
      daily:fixture.dailyHistory.sha256,higher:fixture.higherHistory.sha256}
    const passed=summary.cases===13&&summary.compared===1872&&summary.differences===0&&cases.every(row=>row.status==='model')
    const report={fixture:fixtureFile,method:'nested-request-expression-replay',runtime_sha256,inputs,cases,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,cases:cases.map(({id,status,checks,message})=>({id,status,differences:Object.fromEntries(
      Object.entries(checks).filter(([,v])=>v.differences).map(([key,v])=>[key,v.differences])),message}))}))
    if(!passed)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
