// Usage: node --experimental-strip-types scripts/pine-taiwan-function-history.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,prepareSite}=require('./pine-taiwan-halts.cjs')
const {totals}=require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-function-history-20261126.json'
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const chartFields=['time','open','high','low','close','volume']
const fields=(bar,names)=>names.map(key=>bar[key])
const taipeiDate=time=>new Date(time+28_800_000).toISOString().slice(0,10)

async function checked({file,sha256}) {
  const bytes=await read(file)
  assert.equal(digest(bytes),sha256,file)
  return bytes
}

async function sourceFor(fixture,spec) {
  const program=fixture.programs[spec.program], source=(await checked(program)).toString('utf8')
  const clipboard=source.replaceAll('\n','\r\n')
  let hash=2166136261
  for(let i=0;i<clipboard.length;i++)hash=Math.imul(hash^clipboard.charCodeAt(i),16777619)
  assert.equal((hash>>>0).toString(16).padStart(8,'0'),spec.editorFNV,spec.id)
  return source
}

async function historyFor(fixture) {
  const prior=JSON.parse(await checked(fixture.halts)), {native}=await readCaptures(prior)
  const site=await prepareSite(prior,native)
  assert.equal(site.hashes.stock,fixture.stock.sha256)
  assert.equal(site.hashes.calendar,fixture.calendar.sha256)
  const {symbol,timeframe,session,inputRange}=fixture, key=symbol+'/'+timeframe
  const {bars,captured,symbolInfo}=site.series.get(key)
  const window=series=>series.filter(bar=>!bar.forming&&taipeiDate(bar.time)>=inputRange[0]&&taipeiDate(bar.time)<=inputRange[1])
  const history=window(bars), reference=window(captured)
  assert.equal(history.length,454,key)
  const inputs=[...chartFields,'closeTime']
  assert.deepEqual(history.map(bar=>fields(bar,inputs)),reference.map(bar=>fields(bar,inputs)),key)
  const {file,csv_sha256}=native.get(key).spec
  return {bars:history,byTime:new Map(history.map(bar=>[bar.time,bar])),
    market:{symbol,timeframe,session,symbolInfo},calendars:site.calendars,quotes:{file,csv_sha256,rows:history.length}}
}

async function readSample(fixture,spec,chart) {
  const [source,packed]=await Promise.all([sourceFor(fixture,spec),checked(spec)])
  const program=fixture.programs[spec.program], raw=gunzipSync(packed)
  assert.equal(digest(raw),spec.csv_sha256,spec.id)
  const rows=parseChartExport(raw,program.columns,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const eligible=rows.filter(({bar})=>chart.byTime.has(bar.time))
  assert.equal(eligible.length,297,spec.id)
  for(const {bar} of eligible)assert.deepEqual(fields(bar,chartFields),fields(chart.byTime.get(bar.time),chartFields),spec.id+' '+bar.time)
  return {spec,source,program,rows:eligible,unpaired:rows.filter(({bar})=>!chart.byTime.has(bar.time)).map(({bar})=>bar.time)}
}

function literalExamples(rows,program) {
  const times=[1756429200000,1756688400000,1756774800000,1756861200000,1756947600000,1794790800000,1794963600000]
  const chosen=rows.filter(({bar})=>times.includes(bar.time))
  return Object.fromEntries(chosen.map(({bar,values})=>[bar.time,Object.fromEntries(program.columns.map((name,i)=>[name,values[i]]))]))
}

async function compare(page,sample,chart) {
  const {spec,program,source,rows,unpaired}=sample
  const run=await executeChart(page,source,chart.bars,chart.market,false,program.columns,[],[],'static',{},[],{calendars:chart.calendars})
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const points=new Map((run.plots?.[name]??[]).map(point=>[point.time,point]))
    return [name,compareChartSeries(rows.map(({bar})=>points.get(bar.time)),rows,column,(a,b)=>a===b)]
  }))
  return {id:spec.id,group:spec.group,version:spec.version,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),rows:rows.length,unpaired,checks,totals:totals(Object.values(checks)),
    nativeExamples:literalExamples(rows,program)}
}

async function reject(page,fixture,spec,chart) {
  const source=await sourceFor(fixture,spec)
  const run=await executeChart(page,source,chart.bars.slice(0,5),chart.market,false,[],[],[],'static',{},[],{calendars:chart.calendars})
  const phase=run.prepared?'runtime':'compile', message=run.message??null
  const matched=run.status==='diagnostic'&&phase===spec.phase&&/for (?:requires|.*not (?:supported|available)|step = 0 to last)/i.test(message??'')
  return {id:spec.id,version:spec.version,source_sha256:fixture.programs[spec.program].sha256,status:run.status,phase,message,matched,
    native:{message:spec.message,line:spec.line,column:spec.column}}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes), chart=await historyFor(fixture)
  const samples=await Promise.all(fixture.captures.map(spec=>readSample(fixture,spec,chart)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const sample of samples){
      const row=await compare(page,sample,chart)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,
        differences:Object.fromEntries(Object.entries(row.checks).filter(([,check])=>check.differences)
          .map(([name,check])=>[name,{count:check.differences,...check.first}]))}))
    }
    for(const spec of fixture.diagnostics)diagnostics.push(await reject(page,fixture,spec,chart))
    const groups={history:6,loop:5,offsets:6}, comparisons={history:21384,loop:8910,offsets:15147}
    const measured=Object.fromEntries(Object.keys(groups).map(group=>[group,cases.filter(row=>row.group===group)]))
    const summary={cases:cases.length,inputBars:chart.bars.length,...Object.fromEntries(Object.entries(measured)
      .map(([group,rows])=>[group,totals(rows.map(row=>row.totals))])),diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=Object.entries(groups).every(([group,count])=>measured[group].length===count&&
      summary[group].compared===comparisons[group]&&summary[group].differences===0)&&
      cases.every(row=>row.status==='model')&&summary.diagnostics===2
    const report={fixture:manifest,method:'stock-function-history-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,stock:fixture.stock.sha256,calendar:fixture.calendar.sha256},
      market:{symbol:fixture.symbol,timeframe:fixture.timeframe,range:fixture.inputRange,history:chart.quotes},
      cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,diagnostics,passed}))
    if(!passed)process.exitCode=1
  })
}

module.exports={historyFor,sourceFor,readSample}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
