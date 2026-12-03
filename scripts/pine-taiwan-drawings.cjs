// Usage: node --experimental-strip-types scripts/pine-taiwan-drawings.cjs <preview> <report>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { compareChartSeries, executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { historyFor, sourceFor, readSample } = require('./pine-taiwan-function-history.cjs')
const { totals } = require('./pine-taiwan-earnings.cjs')

const manifest = 'pine-tv-taiwan-drawings-20261126.json'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const equal = (a,b) => a===b||Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-8
const renderedCounts = {
  line:{lines:4,boxes:0,labels:0},
  'box-label':{lines:0,boxes:2,labels:2},
  point:{lines:2,boxes:1,labels:1},
}

function geometry(sample,chart,run,time) {
  const {spec,program,rows}=sample
  const pairs=Object.fromEntries(program.columns.map((column,index)=>[column,rows.find(row=>row.bar.time===time).values[index]]))
  const index=chart.bars.findIndex(bar=>bar.time===time)
  const checks={}
  const ref=(column,relative=false)=>relative?index+pairs[column]:pairs[column]
  const field=(name,actual,expected)=>{checks[name]={actual:actual??null,expected,matched:actual===expected}}
  const object=(kind,which,loc,columns,label)=>{
    const drawings=kind==='labels'?run.rendering?.labels:run.drawings?.[kind]
    const shape=drawings?.[which]
    const base=kind+'.'+which
    field(base+'.xloc',shape?.xloc,loc)
    for(const [coordinate,column,relative] of columns)field(base+'.'+coordinate,shape?.[coordinate],ref(column,relative))
    if(label)field(base+'.text',shape?.text,label)
  }
  for(const [kind,count] of Object.entries(renderedCounts[spec.group])){
    const byKind=kind==='labels'?run.rendering?.labels:run.drawings?.[kind]
    field(kind+'.count',byKind?.length??0,count)
  }
  if(spec.group==='line'){
    object('lines',0,'bar_index',[
      ['x1','DLMainX1',true],['x2','DLMainX2',true],['y1','DLMainY1'],['y2','DLMainY2'],
    ])
    object('lines',3,'bar_time',[
      ['x1','DLCopyX1'],['x2','DLCopyX2'],['y1','DLCopyY1'],['y2','DLCopyY2'],
    ])
  }else if(spec.group==='box-label'){
    object('boxes',0,'bar_index',[
      ['left','DBLeft',true],['right','DBRight',true],['top','DBTop'],['bottom','DBBottom'],
    ])
    object('boxes',1,'bar_index',[
      ['left','DBCopyLeft',true],['right','DBCopyRight',true],['top','DBCopyTop'],['bottom','DBCopyBottom'],
    ])
    object('labels',0,'bar_index',[['x','DBStartX',true],['y','DBStartY']],pairs.DBStartText===1?'Start':null)
    object('labels',1,'bar_time',[['x','DBEndX'],['y','DBEndY']],pairs.DBEndText===1?'Finish':null)
  }else{
    object('lines',0,'bar_index',[
      ['x1','DPIndexLeft',true],['x2','DPIndexRight',true],['y1','DPIndexY1'],['y2','DPIndexY2'],
    ])
    object('lines',1,'bar_time',[
      ['x1','DPTimeLeft'],['x2','DPTimeRight'],['y1','DPTimeY1'],['y2','DPTimeY2'],
    ])
    object('boxes',0,'bar_index',[
      ['left','DPBoxLeft',true],['right','DPBoxRight',true],['top','DPBoxTop'],['bottom','DPBoxBottom'],
    ])
    object('labels',0,'bar_time',[['x','DPLabelX'],['y','DPLabelY']])
  }
  return {time,index,checks,compared:Object.keys(checks).length,differences:Object.values(checks).filter(value=>!value.matched).length}
}

async function compare(page,sample,chart,renderedAt) {
  const {spec,program,source,rows,unpaired}=sample
  const run=await executeChart(page,source,chart.bars,chart.market,false,program.columns,[],[],'static',{},[],
    {calendars:chart.calendars,drawings:true,rendering:true})
  const checks=Object.fromEntries(program.columns.map((name,column)=>{
    const series=new Map((run.plots?.[name]??[]).map(point=>[point.time,point]))
    const isPriceOnLine=/^DL(?:Main|Back)(?:Left|At|Right)$/.test(name)
    return [name,compareChartSeries(rows.map(({bar})=>series.get(bar.time)),rows,column,isPriceOnLine?equal:(a,b)=>a===b)]
  }))
  return {id:spec.id,group:spec.group,version:spec.version,source_sha256:program.sha256,status:run.status,
    ...(run.message&&{message:run.message}),bars:rows.length,unpaired,checks,totals:totals(Object.values(checks)),
    geometry:geometry(sample,chart,run,renderedAt)}
}

async function reject(page,fixture,spec,chart) {
  const source=await sourceFor(fixture,spec)
  const run=await executeChart(page,source,chart.bars.slice(0,3),chart.market,false,[],[],[],'static',{},[],
    {calendars:chart.calendars})
  const message=run.message??null, phase=run.prepared?'runtime':'compile'
  const compileLocation=message?.match(/^第 (\d+) 行，第 (\d+) 欄：/)
  const runtimeLocation=message?.match(/（第 (\d+) 行）/)
  const line=compileLocation?Number(compileLocation[1]):runtimeLocation?Number(runtimeLocation[1]):null
  const column=compileLocation?Number(compileLocation[2]):null
  const barNumber=message?.match(/Error on bar (\d+)/)
  const bar=barNumber?Number(barNumber[1]):null, code=message?.match(/\bRE\d+\b/)?.[0]??null
  const matched=run.status==='diagnostic'&&phase===spec.phase&&line===spec.line&&column===spec.column&&
    bar===spec.bar&&code===spec.code&&message.includes(spec.message)
  return {id:spec.id,version:spec.version,source_sha256:fixture.programs[spec.program].sha256,
    status:run.status,phase,message,line,column,bar,code,matched,
    native:{message:spec.message,line:spec.line,column:spec.column,bar:spec.bar,code:spec.code}}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and a report path')
  const bytes=await readFile(join(replayInputs,manifest)), fixture=JSON.parse(bytes)
  const chart=await historyFor(fixture)
  const samples=await Promise.all(fixture.captures.map(spec=>readSample(fixture,spec,chart)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], diagnostics=[]
    for(const sample of samples){
      const row=await compare(page,sample,chart,fixture.renderedAt)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,
        differences:Object.entries(row.checks).filter(([,check])=>check.differences)
          .map(([field,check])=>[field,check.differences,check.first]),
        geometry:Object.entries(row.geometry.checks).filter(([,check])=>!check.matched)}))
    }
    for(const spec of fixture.diagnostics){
      const result=await reject(page,fixture,spec,chart)
      diagnostics.push(result)
      console.log(JSON.stringify(result))
    }
    const summary={cases:cases.length,inputBars:chart.bars.length,values:totals(cases.map(row=>row.totals)),
      geometry:{compared:cases.reduce((sum,row)=>sum+row.geometry.compared,0),differences:cases.reduce((sum,row)=>sum+row.geometry.differences,0)},
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=cases.length===8&&cases.every(row=>row.status==='model')&&summary.values.compared===45738&&
      summary.values.differences===0&&summary.geometry.differences===0&&summary.diagnostics===5
    const report={fixture:manifest,method:'stock-drawing-geometry-and-diagnostic-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,stock:fixture.stock.sha256,calendar:fixture.calendar.sha256},
      market:{symbol:fixture.symbol,timeframe:fixture.timeframe,range:fixture.inputRange,history:chart.quotes},
      cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,passed}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
