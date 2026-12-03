// Replay original v5/v6 library imports on matching Taiwan stock candles.
// node --experimental-strip-types scripts/pine-taiwan-zigzag-periods.cjs <preview> <report> <site API log>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {loadStrategyInputs}=require('./pine-taiwan-strategy-replay.cjs')
const {compareInputs,recordedObjects,compareRecordedObjects}=require('./pine-taiwan-zigzag.cjs')

const manifest='pine-tv-taiwan-zigzag-periods-20261126.json'
const fields=['time','closeTime','open','high','low','close','volume']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const tags=/^ZZ(?:Q|V|LINE|LABEL|OBJECTS)~/

function parsePeriod(messages,spec,plots) {
  const bars=[],rows=[]
  for(const text of messages){
    const [tag,period,...cells]=text.split('~')
    if(tag!=='ZZQ'&&tag!=='ZZV')continue
    assert.equal(period,spec.period,text)
    const values=cells.map(cell=>cell==='NaN'?null:Number(cell))
    assert.ok(cells.every((cell,i)=>cell&&(values[i]===null||Number.isFinite(values[i]))),text)
    if(tag==='ZZQ'){
      assert.ok(values.length===fields.length&&values.every(Number.isFinite)&&values[1]>values[0],text)
      bars.push(Object.fromEntries(fields.map((field,i)=>[field,values[i]])))
    }else{
      assert.ok(values.length===plots.length+1&&Number.isSafeInteger(values[0]),text)
      rows.push({bar:{time:values[0]},values:values.slice(1)})
    }
  }
  assert.deepEqual([bars.length,bars[0]?.time,bars.at(-1)?.time,rows.length,rows[0]?.bar.time],
    [spec.bars,spec.first,spec.last,spec.values,spec.activeFirst])
  assert.ok(bars.every((bar,i)=>i===0||bar.time>bars[i-1].time))
  assert.deepEqual(rows.map(row=>row.bar.time),bars.slice(spec.warmup).map(row=>row.time))
  const objects=recordedObjects(messages,spec.period,spec.last)
  assert.deepEqual([objects.lines.length,objects.labels.length],[spec.lines,spec.labels])
  return {bars,rows,objects}
}

async function replay(page,fixture,spec,site,market,calendars,libraries) {
  const program=fixture.sources[spec.version], plots=fixture.plots
  const [source,raw]=await Promise.all([read(program.file),read(spec.file).then(gunzipSync)])
  assert.equal(sha(source),program.sha256)
  assert.equal(sha(raw),spec.csv_sha256)
  const messages=messagesFromCSV(raw.toString('utf8'))
  assert.equal(messages.length,spec.logs)
  const native=parsePeriod(messages,spec,plots)
  const bars=site.lookup.get('2330-'+spec.timeframe).filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
  const inputDifferences=compareInputs(native.bars,bars,fields)
  if(bars.length!==spec.bars)inputDifferences.push({field:'count',tradingView:spec.bars,site:bars.length})
  const evidence={version:spec.version,timeframe:spec.timeframe,period:spec.period,source_sha256:program.sha256,csv_sha256:spec.csv_sha256,
    first:spec.first,activeFirst:spec.activeFirst,last:spec.last,siteBars:bars.length,inputs:inputDifferences}
  if(inputDifferences.length)return {...evidence,status:'inputs'}
  const run=await executeChart(page,source.toString('utf8'),bars,{...market,timeframe:spec.timeframe},false,plots,[],[],'static',{},[],
    {logs:true,drawings:true,rendering:true,inputs:true,reads:true,calendars,libraries})
  const result={...evidence,status:run.status,prepared:run.prepared,rendered:run.rendered,message:run.message,reads:run.reads,parameters:run.inputs}
  if(run.status!=='model')return result
  const checks=Object.fromEntries(plots.map((name,i)=>{
    const points=new Map((run.plots[name]??[]).map(point=>[point.time,point]))
    return [name,compareChartSeries(native.rows.map(row=>points.get(row.bar.time)),native.rows,i,sameNumericValue)]
  }))
  const compared=Object.values(checks).reduce((n,row)=>n+row.compared,0)
  const differences=Object.values(checks).reduce((n,row)=>n+row.differences,0)
  const drawing=compareRecordedObjects(run,native.objects)
  const actual=pineMessages(run.logs,tags)
  let logComparison
  try{
    const replayed=parsePeriod(actual,spec,plots)
    const inputs=compareInputs(native.bars,replayed.bars,fields)
    const values=native.rows.reduce((count,row,i)=>count+row.values.reduce((n,value,j)=>
      n+Number(!sameNumericValue(value,replayed.rows[i].values[j])),0),0)
    const drawings=compareRecordedObjects({drawings:{lines:replayed.objects.lines},rendering:{labels:replayed.objects.labels}},native.objects)
    logComparison={inputs:inputs.length,values,drawings:drawings.geometry.differences.length,text:drawings.text.differences.length}
  }catch(error){
    logComparison={error:error.message.slice(0,500),messages:actual.length}
  }
  return {...result,compared,differences,checks,drawing,logComparison}
}

async function main(){
  const [dist,out,receipt]=process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report path and site API receipt')
  const bytes=await read(manifest), fixture=JSON.parse(bytes)
  const upstream=await read(fixture.siteReplayManifest.file)
  assert.equal(sha(upstream),fixture.siteReplayManifest.sha256)
  const {native,inputs,site,market,calendars}=await loadStrategyInputs(fixture.siteReplayManifest.file,receipt,{higherTimeframes:['1W','1M']})
  const library=await read(fixture.library.file)
  assert.deepEqual(native.library,fixture.library)
  assert.equal(sha(library),fixture.library.sha256)
  const libraries=[{...fixture.library,source:library.toString('utf8')}]
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const spec of fixture.captures){
      const item=await replay(page,fixture,spec,site,market,calendars,libraries)
      cases.push(item)
      const {version,timeframe,status,message,inputs,differences,drawing,logComparison}=item
      console.log(JSON.stringify({version,timeframe,status,message,inputs:inputs.length,differences,logComparison,
        geometry:drawing?.geometry.differences.length,text:drawing?.text.differences.length,
        first:drawing?.text.differences[0]??drawing?.geometry.differences[0]}))
    }
    const sum=key=>cases.reduce((n,row)=>n+key(row),0)
    const totals={runs:cases.length,bars:sum(row=>row.siteBars),values:sum(row=>row.compared??0),differences:sum(row=>row.differences??0),
      inputDifferences:sum(row=>row.inputs.length),pivots:sum(row=>row.drawing?.lines??0),
      geometry:sum(row=>row.drawing?.geometry.compared??0),geometryDifferences:sum(row=>row.drawing?.geometry.differences.length??0),
      labels:sum(row=>row.drawing?.text.compared??0),labelDifferences:sum(row=>row.drawing?.text.differences.length??0)}
    const passed=totals.runs===16&&totals.bars===1598&&totals.values===30040&&totals.pivots===234&&totals.labels===234&&
      !totals.inputDifferences&&!totals.differences&&!totals.geometryDifferences&&!totals.labelDifferences&&cases.every(row=>
        row.status==='model'&&row.prepared&&row.rendered&&row.logComparison&&!row.logComparison.error&&
        Object.values(row.logComparison).every(value=>value===0))
    const report={runtime_sha256,fixture:manifest,inputs:{...inputs,periods:sha(bytes),library:sha(library)},
      symbol:fixture.symbol,totals,cases,passed}
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed,totals}))
    if(!passed)process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={parsePeriod}
