// Usage: node --experimental-strip-types scripts/pine-taiwan-runtime-locations.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {compareChartSeries,executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {historyFor,sourceFor,readSample} = require('./pine-taiwan-function-history.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const manifest = 'pine-tv-taiwan-runtime-locations-20261126.json'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const runtimeText = "'line.get_price' must be used with lines created using 'xloc=xloc.bar_index'."
const framesOf = message => [...message.matchAll(/ at\s+([#\w]+)\s*\(\s*\)\s*:\s*(\d+)/g)]
  .map(([,name,line])=>({name,line:Number(line)}))

async function compareSeries(page,sample,chart) {
  const {spec,program,source,rows,unpaired}=sample
  const run=await executeChart(page,source,chart.bars,chart.market,false,program.columns,[],[],'static',{},[],{calendars:chart.calendars})
  const indexByTime=new Map(chart.bars.map((bar,index)=>[bar.time,index]))
  const indexColumn=program.columns.indexOf(spec.indexColumn)
  const timeColumn=program.columns.indexOf(spec.timeColumn)
  const origin=rows[0].values[indexColumn]-indexByTime.get(rows[0].bar.time)
  assert.ok(Number.isSafeInteger(origin)&&origin>0,spec.id)
  const nativeTimes=new Map()
  for(const {bar,values} of rows) {
    const nativeIndex=values[indexColumn]
    assert.equal(nativeIndex-indexByTime.get(bar.time),origin,spec.id+' '+bar.time)
    assert.equal(values[timeColumn],bar.time,spec.id+' '+bar.time)
    nativeTimes.set(nativeIndex,bar.time)
  }
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const points=new Map((run.plots?.[name]??[]).map(point=>{
      // bar_index starts at each chart's own oldest loaded bar.
      return [point.time,column===indexColumn&&Number.isInteger(point.value)?{...point,value:point.value+origin}:point]
    }))
    return [name,compareChartSeries(rows.map(({bar})=>points.get(bar.time)),rows,column,(a,b)=>a===b)]
  }))
  return {nativeTimes,origin,report:{id:spec.id,version:spec.version,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),bars:rows.length,unpaired,origin,checks,totals:totals(Object.values(checks))}}
}

async function compareDiagnostic(page,fixture,spec,chart,reference) {
  const source=await sourceFor(fixture,spec)
  const {origin,nativeTimes}=reference
  const native={code:spec.dialogTitle.match(/^Runtime error: (RE\d+)$/)?.[1]??null,
    bar:spec.nativeBar,time:nativeTimes.get(spec.nativeBar)??null,frames:framesOf(spec.dialogBody),
    message:spec.dialogBody.split(/ at\s+/)[0].replace(/^Error on bar \d+: /,'')}
  assert.equal(native.time,spec.time,spec.id)
  assert.equal(native.message,runtimeText,spec.id)
  const run=await executeChart(page,source,chart.bars,chart.market,false,[],[],[],'static',{},[],{calendars:chart.calendars})
  const message=run.message??''
  const body=message.match(/^(?:(RE\d+) · )?Error on bar (\d+): (.*?)(?:（第 \d+ 行）| at |$)/)
  const bar=body?Number(body[2]):null, lineMatch=message.match(/（第 (\d+) 行）/)
  const line=lineMatch?Number(lineMatch[1]):null, frames=framesOf(message)
  // A single root frame is displayed with the site's existing line-number label.
  if(!frames.length&&line!==null)frames.push({name:'#main',line})
  const actual={code:body?.[1]??null,bar,time:bar===null?null:chart.bars[bar]?.time??null,line,frames,message:body?.[3]??null}
  const phase=run.prepared?'runtime':'compile'
  const matched=run.status==='diagnostic'&&phase==='runtime'&&bar!==null&&bar+origin===native.bar&&actual.time===native.time&&
    actual.code===native.code&&actual.message===native.message&&(actual.line??null)===(native.frames[0]?.line??null)&&
    JSON.stringify(actual.frames)===JSON.stringify(native.frames)
  return {id:spec.id,version:spec.version,source_sha256:fixture.programs[spec.program].sha256,status:run.status,phase,
    message:run.message??null,matched,native,actual}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await readFile(join(replayInputs,manifest)), fixture=JSON.parse(bytes), chart=await historyFor(fixture)
  const samples=await Promise.all(fixture.captures.map(spec=>readSample(fixture,spec,chart)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], references=new Map()
    for(const sample of samples) {
      const result=await compareSeries(page,sample,chart)
      cases.push(result.report)
      references.set(sample.spec.version,result)
    }
    assert.deepEqual([...references.get(4).nativeTimes],[...references.get(6).nativeTimes])
    const diagnostics=[]
    for(const spec of fixture.diagnostics)
      diagnostics.push(await compareDiagnostic(page,fixture,spec,chart,references.get(spec.version===4?4:6)))
    const summary={cases:cases.length,inputBars:chart.bars.length,values:totals(cases.map(row=>row.totals)),
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=summary.cases===2&&summary.values.compared===3267&&summary.values.missing===0&&summary.values.differences===0&&
      cases.every(row=>row.status==='model')&&summary.diagnostics===7
    const report={fixture:manifest,method:'stock-line-price-runtime-site-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,stock:fixture.stock.sha256,calendar:fixture.calendar.sha256},
      market:{symbol:fixture.symbol,timeframe:fixture.timeframe,range:fixture.inputRange,history:chart.quotes},
      cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    for(const {id,status,checks,message} of cases)console.log(JSON.stringify({id,status,message,
      differences:Object.fromEntries(Object.entries(checks).filter(([,check])=>check.differences)
        .map(([name,check])=>[name,{count:check.differences,...check.first}]))}))
    for(const {id,status,message,phase,matched} of diagnostics)console.log(JSON.stringify({id,status,phase,message,matched}))
    console.log(JSON.stringify({summary,passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
