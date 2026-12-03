const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs}=require('./pine-test-browser.cjs')

const fixtureName='pine-tv-us-labor-iab-20261124.json'
const fixtureHash='e193af0b8d209dabf17a745162ec2a7eed7da44741b69b67db4d727dff0e4ba0'
const sourceName='internal/httpapi/pine_economic_us_monthly.json'
const sourceHash='d873a58d1dcf1337b18bf00982fa3d83bb3ac1acbbe960bb1758689fe488fd83'
const sha=value=>createHash('sha256').update(value).digest('hex')

function monthOpen(date,offset=0){
  const [year,month]=date.split('-').map(Number)
  return new Date(Date.UTC(year,month-1+offset,1)).toISOString().slice(0,10)
}

function deriveMonthRevisions(raw,{id,clocks}){
  const [header,...rows]=raw.trimEnd().split(/\r?\n/)
  assert.equal(header,'period_start_date,'+id+',realtime_start_date,realtime_end_date')
  const snapshots=new Map(), lastEnd=new Map()
  for(const line of rows){
    const [month,value,vintage,end]=line.split(',')
    assert.match(month,/^\d{4}-(?:0[1-9]|1[0-2])-01$/)
    assert.ok(Object.hasOwn(clocks,vintage)&&vintage>month&&(!end||end>=vintage))
    if(lastEnd.has(month))assert.equal(Date.parse(lastEnd.get(month))+86400000,Date.parse(vintage))
    lastEnd.set(month,end)
    const level=value===''||value==='.'?null:Number(value)
    assert.ok(level===null||Number.isFinite(level))
    if(!snapshots.has(vintage))snapshots.set(vintage,new Map())
    const snapshot=snapshots.get(vintage)
    assert.ok(!snapshot.has(month))
    snapshot.set(month,level)
  }
  assert.ok([...lastEnd.values()].every(end=>end===''))
  const levels=new Map(), previous=new Map(), revisions=[]
  let lastPublished=0
  for(const [vintage,changes] of [...snapshots].sort(([a],[b])=>a.localeCompare(b))){
    const availableAt=Date.parse(clocks[vintage].availableAt)
    assert.ok(availableAt>lastPublished)
    lastPublished=availableAt
    for(const [month,level] of changes)levels.set(month,level)
    for(const [month,level] of [...levels].sort(([a],[b])=>a.localeCompare(b))){
      if(month<'2017-07-01')continue
      const prior=levels.get(monthOpen(month,-1))
      const value=id==='PAYEMS'?(level==null||prior==null?null:(level-prior)*1000):level
      if(value===(previous.get(month)??null))continue
      previous.set(month,value)
      const time=Date.parse(monthOpen(month,1))-86400000
      assert.ok(time<availableAt)
      revisions.push({time,value,availableAt})
    }
  }
  return {revisions,rows:rows.length,vintages:snapshots.size}
}

function monthSnapshot(revisions,cutoff=Infinity){
  const visible=new Map()
  for(const point of revisions)if(point.availableAt<=cutoff)visible.set(point.time,point)
  return [...visible.values()].filter(point=>point.value!==null).sort((a,b)=>a.time-b.time)
}

async function readPinned(file,hash){
  const text=(await readFile(file,'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),hash,file)
  return JSON.parse(text)
}

async function blsMonthlyEvidence(observations){
  const fixture=await readPinned(path.join(replayInputs,fixtureName),fixtureHash)
  const source=await readPinned(path.resolve(replayInputs,'..',sourceName),sourceHash)
  const series={}, verified=[]
  for(const {id,field,file,sha256,csv_sha256,clocks,records,vintages,url,api} of fixture.series){
    const compressed=await readFile(path.join(replayInputs,file)), raw=gunzipSync(compressed)
    assert.equal(sha(compressed),sha256)
    assert.equal(sha(raw),csv_sha256)
    const {revisions,rows,vintages:derivedVintages}=deriveMonthRevisions(raw.toString('utf8'),{id,clocks})
    assert.equal(rows,records)
    assert.equal(derivedVintages,vintages)
    assert.deepEqual(revisions,source[field])
    const recent=monthSnapshot(revisions)
    const native=observations.find(o=>o.region==='US'&&o.field===field).bars
    assert.deepEqual(recent.map(({time,value})=>({time,value})),native.map(({time,value})=>({time,value})))
    const symbol='ECONOMICS:US'+field
    series[symbol]=recent
    verified.push({id,field,file,sha256,csv_sha256,url,api,records,vintages,revisions:revisions.length,matched:recent.length,
      first:recent[0].time,last:recent.at(-1).time,
      dateOnlyClocks:Object.entries(clocks).filter(([,clock])=>clock.precision==='date').map(([day])=>day)})
  }
  const cutoffChecks=fixture.cutoffs.map(({field,asOf,observation,value})=>{
    const point=monthSnapshot(source[field],Date.parse(asOf)).find(p=>p.time===Date.parse(observation))
    assert.equal(point?.value??null,value)
    return {field,asOf,observation,value}
  })
  return {series,fixture,proof:{fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:sourceName,
    source_sha256:sourceHash,series:verified,cutoffs:cutoffChecks}}
}

async function replayMonthlyCharts(page,marketInfo,verified){
  const {series,fixture}=verified
  const events=fixture.series.map(({field,unit})=>({kind:'economic',ticker:'US',field,
    dataset:{unit,items:series['ECONOMICS:US'+field]}}))
  const captures=[]
  for(const {sourceLines,titles,...ref} of fixture.captures){
    const source=sourceLines.join('\n')
    assert.equal(sha(source),ref.source_sha256)
    assert.equal(sourceLines[0],'//@version='+ref.version)
    const zipped=await readFile(path.join(replayInputs,ref.file)), raw=gunzipSync(zipped)
    assert.equal(sha(zipped),ref.sha256)
    assert.equal(sha(raw),ref.csv_sha256)
    const rows=parseChartExport(raw,titles,{allowExtra:true})
    assert.equal(rows.length,ref.rows)
    assert.equal(rows[0].bar.time,ref.firstBar)
    assert.equal(rows.at(-1).bar.time,ref.lastBar)
    assert.equal(rows.at(-1).values[1],1)
    assert.ok(rows.slice(0,-1).every(r=>r.values[0]===ref.barMinutes&&r.values[1]===0))
    const bars=rows.slice(0,-1).map(({bar,values})=>({...bar,closeTime:bar.time+values[0]*60000}))
    const measured=rows.slice(1,-1), market={symbol:ref.symbol,timeframe:ref.timeframe,session:'regular',
      symbolInfo:{...marketInfo,tickerid:ref.symbol}}
    const run=await executeChart(page,source,bars,market,false,titles,[],events,'static',{},[],{reads:true})
    const checks=Object.fromEntries(titles.map((title,i)=>[title,
      compareChartSeries(run.plots?.[title]?.slice(1),measured,i,(actual,expected)=>actual===expected)]))
    const shutdown=ref.timeframe==='1W'?measured.find(r=>r.bar.time===Date.parse('2025-10-27')):undefined
    captures.push({...ref,status:run.status,prepared:run.prepared,rendered:run.rendered,message:run.message??null,
      ...(shutdown&&{shutdown:{time:shutdown.bar.time,plots:shutdown.values.slice(2)}}),
      reads:run.reads,inputBars:bars.length,comparedBars:measured.length,checks})
  }
  const checks=captures.flatMap(c=>Object.values(c.checks))
  return {...verified.proof,captures,comparisons:checks.reduce((n,c)=>n+c.compared,0),
    differences:checks.reduce((n,c)=>n+c.differences,0)}
}

module.exports={deriveMonthRevisions,monthSnapshot,blsMonthlyEvidence,replayMonthlyCharts}
