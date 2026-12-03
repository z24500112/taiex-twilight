// Usage: node --experimental-strip-types scripts/pine-taiwan-nested-merges.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,prepareSite} = require('./pine-taiwan-halts.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const manifest = 'pine-tv-taiwan-nested-merges-20261126.json'
const barFields = ['time','open','high','low','close','volume']
const barTitles = ['NMTime','NMOpen','NMHigh','NMLow','NMClose','NMVolume']
const inputCounts = {'TWSE_DLY:2330/1D':454,'TWSE_DLY:2330/1W':96,'TWSE_DLY:00662/1D':450,'TWSE_DLY:00662/1W':96}
const read = file => readFile(join(replayInputs,file))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const taipei = (date,time) => Date.parse(`${date}T${time}:00+08:00`)

async function checked({file,sha256}) {
  const raw=await read(file)
  assert.equal(digest(raw),sha256,file)
  return raw
}

function editorFingerprint(source) {
  const original=source.replaceAll('\n','\r\n')
  let hash=2166136261
  for(let i=0;i<original.length;i++)hash=Math.imul(hash^original.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}

function matchingInput(range,site,native) {
  const start=taipei(range[0],'09:00'), end=taipei(range[1],'13:25')
  const slice=rows=>rows.filter(row=>!row.forming&&row.time>=start&&row.closeTime<=end)
  const values=row=>[...barFields.map(field=>row[field]),row.closeTime]
  const series=[]
  for(const [key,count] of Object.entries(inputCounts)){
    const {bars,captured,symbol,timeframe,symbolInfo}=site.series.get(key)
    const actual=slice(bars), expected=slice(captured)
    assert.equal(actual.length,count,key)
    assert.deepEqual(actual.map(values),expected.map(values),key)
    const {file,csv_sha256}=native.get(key).spec
    series.push({symbol,timeframe,symbolInfo,bars:actual,input:{file,csv_sha256,rows:actual.length}})
  }
  return series
}

async function loadCase(fixture,spec,chart) {
  const program=fixture.sources[spec.id]
  const [sourceBytes,packed]=await Promise.all([checked(program),checked(spec)])
  const source=sourceBytes.toString('utf8'), csv=gunzipSync(packed)
  assert.equal(editorFingerprint(source),spec.editorFNV,spec.id)
  assert.equal(digest(csv),spec.csv_sha256,spec.id)
  assert.deepEqual(program.columns.slice(0,barTitles.length),barTitles,spec.id)
  const raw=parseChartExport(csv,program.columns,{allowExtra:true})
  assert.equal(raw.length,spec.rows,spec.id)
  const [first,last]=fixture.comparisonRange.map(date=>taipei(date,'09:00'))
  const rows=raw.filter(row=>row.bar.time>=first&&row.bar.time<=last)
  const candles=chart.bars.filter(bar=>bar.time>=first&&bar.time<=last)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[297,first,last],spec.id)
  const prices=bar=>barFields.map(field=>bar[field])
  assert.deepEqual(rows.map(row=>prices(row.bar)),candles.map(prices),spec.id)
  for(const {bar,values} of rows)assert.deepEqual(values.slice(0,barTitles.length),prices(bar),`${spec.id} ${bar.time}`)
  const excludedTail=raw.filter(row=>row.bar.time>last).map(row=>row.bar.time)
  assert.equal(rows.length+excludedTail.length,raw.length,spec.id)
  return {spec,program,source,rows,excludedTail}
}

async function compare(page,sample,chart,feeds,calendars,session) {
  const {spec,program,source,rows,excludedTail}=sample
  const {symbol,timeframe,symbolInfo,bars}=chart
  const fields=program.columns
  const result=await executeChart(page,source,bars,{symbol,timeframe,session,symbolInfo},false,fields,feeds,[],'static',{},[],{calendars,reads:true})
  const checks={}
  for(const [i,name] of fields.entries()){
    const index=new Map((result.plots?.[name]??[]).map(point=>[point.time,point]))
    checks[name]=compareChartSeries(rows.map(({bar})=>index.get(bar.time)),rows,i,(actual,expected)=>actual===expected)
  }
  return {id:spec.id,version:spec.version,mode:spec.mode,series:spec.series,source_sha256:program.sha256,
    rows:rows.length,excludedTail,status:result.status,...(result.message&&{message:result.message}),
    reads:result.reads.filter(([kind])=>kind==='bars'),checks,totals:totals(Object.values(checks))}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview and report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes)
  const prior=JSON.parse(await checked(fixture.halts))
  const {native}=await readCaptures(prior)
  const site=await prepareSite(prior,native)
  assert.deepEqual(site.hashes,fixture.site)
  const series=matchingInput(fixture.inputRange,site,native)
  const chart=series.find(row=>row.symbol===fixture.symbol&&row.timeframe===fixture.timeframe)
  const feeds=series.flatMap(({symbol,timeframe,symbolInfo,bars})=>
    [timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,symbolInfo,bars})))
  const samples=await Promise.all(fixture.captures.map(spec=>loadCase(fixture,spec,chart)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const sample of samples)cases.push(await compare(page,sample,chart,feeds,site.calendars,fixture.session))
    const summary={...totals(cases.map(row=>row.totals)),cases:cases.length,rows:cases.reduce((sum,row)=>sum+row.rows,0),
      inputBars:series.reduce((sum,row)=>sum+row.bars.length,0)}
    const passed=summary.cases===8&&summary.compared===76032&&summary.differences===0&&cases.every(row=>row.status==='model')
    const report={fixture:manifest,method:'nested-stock-bar-merge-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,...site.hashes},
      markets:Object.fromEntries(series.map(row=>[row.symbol+'/'+row.timeframe,row.input])),summary,cases,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,cases:cases.map(({id,status,message,totals,checks})=>({id,status,message,totals,
      first:Object.entries(checks).filter(([,check])=>check.differences).slice(0,4).map(([field,check])=>({field,...check.first}))}))}))
    if(!passed)process.exitCode=1
  })
}

module.exports={matchingInput,editorFingerprint}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
