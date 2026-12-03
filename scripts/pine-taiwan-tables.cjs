// Usage: node --experimental-strip-types scripts/pine-taiwan-tables.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {compareChartSeries,executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {historyFor,sourceFor,readSample} = require('./pine-taiwan-function-history.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-tables-20261126.json'
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))

async function readTableCapture(fixture,spec,chart) {
  const [sample,image]=await Promise.all([readSample(fixture,spec,chart),read(spec.image.file)])
  assert.equal(digest(image),spec.image.sha256,spec.id)
  assert.equal(image.subarray(1,4).toString('ascii'),'PNG',spec.id)
  assert.deepEqual([image.readUInt32BE(16),image.readUInt32BE(20)],spec.image.crop.slice(2),spec.id)
  return sample
}

function nativeBarOrigin(samples,chart) {
  const sample=samples.find(row=>row.spec.id==='v6-lifecycle')
  const indexColumn=sample.program.columns.indexOf('TLIndex'), timeColumn=sample.program.columns.indexOf('TLClock')
  const site=new Map(chart.bars.map(({time},index)=>[time,index]))
  const offset=sample.rows[0].values[indexColumn]-site.get(sample.rows[0].bar.time)
  assert.ok(Number.isSafeInteger(offset)&&offset>0)
  const timeByNativeIndex=new Map()
  for(const {bar,values} of sample.rows){
    const native=values[indexColumn]
    assert.equal(values[timeColumn],bar.time)
    assert.equal(native-site.get(bar.time),offset)
    timeByNativeIndex.set(native,bar.time)
  }
  return {offset,timeByNativeIndex}
}

function visibleCells(table) {
  if(!table)return []
  const merges=table.merges??[]
  return Array.from({length:table.rows},(_,row)=>Array.from({length:table.columns},(_,column)=>{
    const covered=merges.some(rect=>row>=rect.startRow&&row<=rect.endRow&&column>=rect.startCol&&column<=rect.endCol&&
      (row!==rect.startRow||column!==rect.startCol))
    const cell=table.cells?.[row]?.[column]
    return covered||cell?.merged?null:cell?.text??null
  }))
}

function tableLayout(observation,rendered,sourceImage) {
  const table=rendered[0], cells=visibleCells(table), checks={}
  const check=(name,actual,expected)=>{
    checks[name]={actual:actual??null,expected,matched:JSON.stringify(actual??null)===JSON.stringify(expected)}
  }
  check('count',rendered.length,observation.count)
  if(observation.count)check('position',table?.position,observation.position)
  if(observation.texts) {
    check('rows',table?.rows,observation.texts.length)
    check('columns',table?.columns,observation.texts[0].length)
    for(const [row,columns] of observation.texts.entries())
      for(const [column,text] of columns.entries())check('text.'+row+','+column,cells[row]?.[column],text)
    check('merges',table?.merges??[],observation.merges)
    check('header.bold',Boolean(table?.cells?.[0]?.[0]?.bold),observation.header.bold)
    check('header.italic',Boolean(table?.cells?.[0]?.[0]?.italic),observation.header.italic)
  }
  if(observation.visibleText)check('visibleText',cells.flat().filter(text=>text!==null),observation.visibleText)
  for(const [row,column,text] of observation.textEntries??[])check('text.'+row+','+column,cells[row]?.[column],text)
  for(const [field,color] of Object.entries(observation.colors??{}))
    check(field,table?.[field]?.toLowerCase(),color)
  return {nativeImage:sourceImage,...(observation.unobserved&&{unobserved:observation.unobserved}),
    checks,compared:Object.keys(checks).length,
    differences:Object.values(checks).filter(row=>!row.matched).length}
}

async function compare(page,sample,fixture,chart,origin) {
  const {spec,program,source,rows,unpaired}=sample
  const run=await executeChart(page,source,chart.bars,chart.market,false,program.columns,[],[],'static',{},[],
    {calendars:chart.calendars,tables:true})
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const points=new Map((run.plots?.[name]??[]).map(point=>[point.time,
      name==='TLIndex'&&Number.isInteger(point.value)?{...point,value:point.value+origin.offset}:point]))
    return [name,compareChartSeries(rows.map(({bar})=>points.get(bar.time)),rows,column,(a,b)=>a===b)]
  }))
  return {id:spec.id,version:spec.version,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),bars:rows.length,unpaired,checks,totals:totals(Object.values(checks)),
    layout:tableLayout(fixture.observedLayout[spec.id],run.tables??[],spec.image.file)}
}

async function compareDiagnostic(page,fixture,spec,chart,origin) {
  const source=await sourceFor(fixture,spec)
  const run=await executeChart(page,source,chart.bars,chart.market,false,[],[],[],'static',{},[],{calendars:chart.calendars})
  const phase=run.prepared?'runtime':'compile', message=run.message??''
  const compile=message.match(/^第 (\d+) 行，第 (\d+) 欄：(.*)$/)
  const runtime=message.match(/^(RE\d+) · Error on bar (\d+): (.*?)(?:（第 (\d+) 行）)?$/)
  const bar=runtime?Number(runtime[2]):null
  const diagnostic=compile?.[3]?.replace(/^Pine Script v4 Error at @L\d+:C\d+: /,'')??runtime?.[3]??message
  const actual={code:runtime?.[1]??null,line:compile?Number(compile[1]):runtime?.[4]?Number(runtime[4]):null,
    column:compile?Number(compile[2]):null,bar,time:bar===null?null:chart.bars[bar]?.time??null,message:diagnostic}
  const expectedTime=spec.phase==='runtime'?origin.timeByNativeIndex.get(spec.nativeBar):null
  if(spec.phase==='runtime')assert.equal(expectedTime,spec.time,spec.id)
  const native={code:spec.code??null,line:spec.line,column:spec.column,bar:spec.nativeBar??null,time:expectedTime,message:spec.message}
  const matched=run.status==='diagnostic'&&phase===spec.phase&&actual.line===native.line&&actual.column===native.column&&
    actual.code===native.code&&actual.message===native.message&&
    (spec.phase==='runtime'?bar!==null&&bar+origin.offset===native.bar&&actual.time===native.time:bar===null)
  return {id:spec.id,version:spec.version,source_sha256:fixture.programs[spec.program].sha256,status:run.status,
    phase,message:message||null,matched,native,actual}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await read(manifest), fixture=JSON.parse(bytes), chart=await historyFor(fixture)
  const samples=await Promise.all(fixture.captures.map(spec=>readTableCapture(fixture,spec,chart)))
  const origin=nativeBarOrigin(samples,chart)
  assert.equal(chart.bars.at(-1).time,fixture.targetTime)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const sample of samples){
      const row=await compare(page,sample,fixture,chart,origin)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,
        differences:Object.entries(row.checks).filter(([,check])=>check.differences).map(([name,check])=>[name,check.differences,check.first]),
        layout:Object.entries(row.layout.checks).filter(([,check])=>!check.matched)}))
    }
    for(const spec of fixture.diagnostics){
      const row=await compareDiagnostic(page,fixture,spec,chart,origin)
      diagnostics.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,phase:row.phase,message:row.message,matched:row.matched}))
    }
    const summary={cases:cases.length,inputBars:chart.bars.length,values:totals(cases.map(row=>row.totals)),
      layout:{compared:cases.reduce((sum,row)=>sum+row.layout.compared,0),differences:cases.reduce((sum,row)=>sum+row.layout.differences,0)},
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=summary.cases===6&&cases.every(row=>row.status==='model')&&summary.values.compared===8019&&
      summary.values.missing===592&&summary.values.differences===0&&summary.layout.compared===58&&
      summary.layout.differences===0&&summary.diagnostics===5
    const report={fixture:manifest,method:'stock-table-drawing-and-diagnostic-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,stock:fixture.stock.sha256,calendar:fixture.calendar.sha256},
      market:{symbol:fixture.symbol,timeframe:fixture.timeframe,range:fixture.inputRange,history:chart.quotes},
      nativeIndexOffset:origin.offset,targetTime:fixture.targetTime,cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
