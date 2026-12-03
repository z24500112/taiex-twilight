// Usage: node --experimental-strip-types scripts/pine-taiwan-weighted-indicators.cjs <preview> <report>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { readCaptures, prepareSite } = require('./pine-taiwan-halts.cjs')
const { editorFingerprint, matchingInput } = require('./pine-taiwan-nested-merges.cjs')
const { totals } = require('./pine-taiwan-earnings.cjs')

const manifest = 'pine-tv-taiwan-weighted-indicators-20261126.json'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFile(join(replayInputs,file))
const inputs = ({time,open,high,low,close,volume}) => [time,open,high,low,close,volume]
const dayOpen = date => Date.parse(date+'T09:00:00+08:00')
const numericTolerance = (actual, expected) => actual===expected || Number.isFinite(actual)&&Number.isFinite(expected)&&
  Math.abs(actual-expected)<=1e-8+64*Number.EPSILON*Math.abs(expected)
const exact = (a,b) => a===b

async function checked({file,sha256}) {
  const bytes=await read(file)
  assert.equal(digest(bytes),sha256,file)
  return bytes
}

async function programFor(fixture,spec) {
  const program=fixture.programs[spec.program], source=(await checked(program)).toString('utf8')
  assert.equal(editorFingerprint(source),spec.editorFNV,spec.id)
  return {spec,program,source}
}

async function readSample(fixture,spec,byTime) {
  const {program,source}=await programFor(fixture,spec), packed=await checked(spec)
  const csv=gunzipSync(packed)
  assert.equal(digest(csv),spec.csv_sha256,spec.id)
  const rows=parseChartExport(csv,program.columns,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const eligible=rows.filter(({bar})=>byTime.has(bar.time))
  assert.equal(eligible.length,297,spec.id)
  for(const {bar} of eligible)assert.deepEqual(inputs(bar),inputs(byTime.get(bar.time)),spec.id+' '+bar.time)
  return {spec,source,program,rows:eligible,unpaired:rows.filter(({bar})=>!byTime.has(bar.time)).map(({bar})=>bar.time)}
}

async function compare(page,sample,chart,feeds,calendars) {
  const {spec,source,program,rows,unpaired}=sample, {market,bars}=chart
  const run=await executeChart(page,source,bars,market,false,program.columns,feeds,[],'static',{},[],{calendars,reads:true})
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const series=new Map((run.plots?.[name]??[]).map(point=>[point.time,point]))
    const controls=/^WW(?:Source|Sparse|Length|Gate|Clock)$|^WR(?:Day|Week|Early)(?:Time|End|Open|High|Low|Close|Volume)$/
    return [name,compareChartSeries(rows.map(({bar})=>series.get(bar.time)),rows,column,controls.test(name)||name.includes('Cog')?exact:numericTolerance)]
  }))
  return {id:spec.id,group:spec.group,version:spec.version,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),bars:rows.length,unpaired,reads:run.reads.filter(([type])=>type==='bars'),
    checks,totals:totals(Object.values(checks))}
}

async function compareDiagnostic(page,test,chart,calendars) {
  const {spec,source,program}=test
  const run=await executeChart(page,source,chart.bars.slice(0,10),chart.market,false,[],[],[],'static',{},[],{calendars})
  const phase=run.prepared?'runtime':'compile', message=run.message??null
  const position=message?.match(/^第 (\d+) 行，第 (\d+) 欄：/)
  const line=position?Number(position[1]):null, column=position?Number(position[2]):null
  const code=message?.match(/\((CE\d+)\)$/)?.[1]??null
  const matched=run.status==='diagnostic'&&phase===spec.phase&&line===spec.line&&column===spec.column&&
    code===spec.code&&message.includes(spec.message)
  return {id:spec.id,version:spec.version,source_sha256:program.sha256,status:run.status,phase,message,line,column,code,matched,
    native:{message:spec.message,line:spec.line,column:spec.column,code:spec.code}}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes), basis=JSON.parse(await checked(fixture.halts))
  const {native}=await readCaptures(basis), site=await prepareSite(basis,native)
  assert.deepEqual(site.hashes,fixture.site)
  const datasets=matchingInput(fixture.inputRange,site,native)
  const primary=datasets.find(({symbol,timeframe})=>symbol===fixture.symbol&&timeframe===fixture.timeframe)
  const {bars,symbol,timeframe,symbolInfo}=primary
  const chart={bars,market:{symbol,timeframe,symbolInfo,session:fixture.session}}
  const [first,last]=fixture.comparisonRange.map(dayOpen)
  const byTime=new Map(bars.filter(bar=>bar.time>=first&&bar.time<=last).map(bar=>[bar.time,bar]))
  const feeds=datasets.flatMap(({timeframe,...feed})=>[timeframe,timeframe.slice(1)].map(frame=>({...feed,timeframe:frame})))
  const [samples,rejected]=await Promise.all([
    Promise.all(fixture.captures.map(spec=>readSample(fixture,spec,byTime))),
    Promise.all(fixture.diagnostics.map(spec=>programFor(fixture,spec))),
  ])
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const sample of samples){
      const row=await compare(page,sample,chart,feeds,site.calendars)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,reads:row.reads,
        differences:Object.entries(row.checks).filter(([,check])=>check.differences)
          .map(([field,check])=>[field,check.differences,check.maxError,check.first])}))
    }
    for(const test of rejected){
      const diagnostic=await compareDiagnostic(page,test,chart,site.calendars)
      diagnostics.push(diagnostic)
      console.log(JSON.stringify(diagnostic))
    }
    const groups={daily:53460,request:22275}
    const summary={cases:cases.length,inputBars:datasets.reduce((sum,row)=>sum+row.bars.length,0),
      ...Object.fromEntries(Object.keys(groups).map(group=>[group,totals(cases.filter(row=>row.group===group).map(row=>row.totals))])),
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=cases.length===8&&cases.every(row=>row.status==='model')&&summary.diagnostics===6&&
      Object.entries(groups).every(([group,compared])=>summary[group].compared===compared&&summary[group].differences===0)
    const report={fixture:manifest,method:'stock-weighted-indicators-and-dataset-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,...site.hashes},
      markets:Object.fromEntries(datasets.map(row=>[row.symbol+'/'+row.timeframe,row.input])),
      cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
