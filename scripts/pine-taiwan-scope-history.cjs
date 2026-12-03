// Usage: node --experimental-strip-types scripts/pine-taiwan-scope-history.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,prepareSite}=require('./pine-taiwan-halts.cjs')
const {editorFingerprint,matchingInput}=require('./pine-taiwan-nested-merges.cjs')
const {totals}=require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-scope-history-20261126.json'
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const priceFields=['time','open','high','low','close','volume']
const inputOf=bar=>priceFields.map(key=>bar[key])
const openTime=date=>Date.parse(date+'T09:00:00+08:00')

async function checked({file,sha256}){
  const bytes=await read(file)
  assert.equal(digest(bytes),sha256,file)
  return bytes
}

async function sampleFor(fixture,spec,byTime){
  const program=fixture.programs[spec.program]
  const [source,packed]=await Promise.all([checked(program).then(bytes=>bytes.toString('utf8')),checked(spec)])
  assert.equal(editorFingerprint(source),spec.editorFNV,spec.id)
  const bytes=gunzipSync(packed)
  assert.equal(digest(bytes),spec.csv_sha256,spec.id)
  const rows=parseChartExport(bytes,program.columns,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const paired=rows.filter(({bar})=>byTime.has(bar.time))
  assert.equal(paired.length,297,spec.id)
  for(const {bar} of paired)assert.deepEqual(inputOf(bar),inputOf(byTime.get(bar.time)),spec.id+' '+bar.time)
  return {spec,source,program,rows:paired,unpaired:rows.filter(({bar})=>!byTime.has(bar.time)).map(({bar})=>bar.time)}
}

async function compare(page,sample,chart,feeds,calendars,session){
  const {spec,source,program,rows,unpaired}=sample, {symbol,timeframe,symbolInfo,bars}=chart
  const run=await executeChart(page,source,bars,{symbol,timeframe,symbolInfo,session},false,program.columns,feeds,[],
    'static',{},[],{calendars,reads:true})
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const byTime=new Map((run.plots?.[name]??[]).map(point=>[point.time,point]))
    return [name,compareChartSeries(rows.map(({bar})=>byTime.get(bar.time)),rows,column,(actual,expected)=>actual===expected)]
  }))
  return {id:spec.id,version:spec.version,group:spec.group,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),reads:run.reads.filter(([kind])=>kind==='bars'),rows:rows.length,unpaired,checks,
    totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes), prior=JSON.parse(await checked(fixture.halts))
  const {native}=await readCaptures(prior), site=await prepareSite(prior,native)
  assert.deepEqual(site.hashes,fixture.site)
  const datasets=matchingInput(fixture.inputRange,site,native)
  const chart=datasets.find(row=>row.symbol===fixture.symbol&&row.timeframe===fixture.timeframe)
  const [first,last]=fixture.comparisonRange.map(openTime)
  const byTime=new Map(chart.bars.filter(bar=>bar.time>=first&&bar.time<=last).map(bar=>[bar.time,bar]))
  const feeds=datasets.flatMap(({symbol,timeframe,symbolInfo,bars})=>[timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,symbolInfo,bars})))
  const samples=await Promise.all(fixture.captures.map(spec=>sampleFor(fixture,spec,byTime)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const sample of samples){
      const row=await compare(page,sample,chart,feeds,site.calendars,fixture.session)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,reads:row.reads,
        differences:Object.entries(row.checks).filter(([,check])=>check.differences).map(([field,check])=>[field,check.differences,check.maxError,check.first])}))
    }
    const groups={alias:14850,datasets:43956}
    const summary={cases:cases.length,inputBars:datasets.reduce((sum,row)=>sum+row.bars.length,0),
      ...Object.fromEntries(Object.keys(groups).map(group=>[group,totals(cases.filter(row=>row.group===group).map(row=>row.totals))]))}
    const passed=cases.length===12&&cases.every(row=>row.status==='model')&&Object.entries(groups).every(([key,compared])=>
      summary[key].compared===compared&&summary[key].differences===0)
    const report={fixture:manifest,method:'stock-function-scope-and-dataset-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,...site.hashes},
      markets:Object.fromEntries(datasets.map(row=>[row.symbol+'/'+row.timeframe,row.input])),cases,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
