// Usage: node --experimental-strip-types scripts/pine-taiwan-declaration.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,prepareSite} = require('./pine-taiwan-halts.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const manifest = 'pine-tv-taiwan-declaration-20261126.json'
const chartFields = ['time','open','high','low','close','volume']
const shifts = {DTForward:1,DTBackward:-1}
const historyCounts = {'1D':454,'1W':96}
const outputCounts = {'1D':297,'1W':96}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFile(join(replayInputs,file))

async function checked({file,sha256}) {
  const bytes=await read(file)
  assert.equal(digest(bytes),sha256,file)
  return bytes
}

async function loadSource(program, spec) {
  const source=(await checked(program)).toString('utf8'), clipboard=source.replaceAll('\n','\r\n')
  let hash=2166136261
  for(let i=0;i<clipboard.length;i++)hash=Math.imul(hash^clipboard.charCodeAt(i),16777619)
  assert.equal((hash>>>0).toString(16).padStart(8,'0'),spec.editorFNV,spec.id)
  return source
}

function matchHistory(fixture,site,native) {
  const start=Date.parse(fixture.inputRange[0]+'T09:00:00+08:00'), end=Date.parse(fixture.inputRange[1]+'T13:25:00+08:00')
  const slice=bars=>bars.filter(bar=>!bar.forming&&bar.time>=start&&bar.closeTime<=end)
  const values=bar=>[...chartFields.map(field=>bar[field]),bar.closeTime]
  return Object.fromEntries(Object.entries(historyCounts).map(([timeframe,count])=>{
    const key=fixture.symbol+'/'+timeframe
    const {bars,captured,symbol,symbolInfo}=site.series.get(key)
    const chart=slice(bars), reference=slice(captured)
    assert.equal(chart.length,count,key)
    assert.deepEqual(chart.map(values),reference.map(values),key)
    const {file,csv_sha256}=native.get(key).spec
    return [timeframe,{bars:chart,market:{symbol,timeframe,symbolInfo,session:fixture.session},history:{file,csv_sha256,rows:count}}]
  }))
}

async function loadCase(fixture,spec,chart) {
  const program=fixture.sources[spec.id]
  const [source,packed]=await Promise.all([loadSource(program,spec),checked(spec)])
  const raw=gunzipSync(packed)
  assert.equal(digest(raw),spec.csv_sha256,spec.id)
  const rows=parseChartExport(raw,program.columns,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const bars=chart.bars.filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
  assert.equal(bars.length,outputCounts[spec.chart],spec.id)
  const times=new Set(bars.map(bar=>bar.time))
  const eligible=rows.map((row,i)=>({row,i})).filter(({row})=>times.has(row.bar.time))
  const prices=bar=>chartFields.map(key=>bar[key])
  assert.deepEqual(eligible.map(({row})=>prices(row.bar)),bars.map(prices),spec.id)
  return {spec,program,source,rows,eligible,times}
}

async function compare(page,sample,chart,feeds,calendars) {
  const {spec,program,source,rows,eligible,times}=sample
  const result=await executeChart(page,source,chart.bars,chart.market,false,program.columns,feeds,[],'static',{},[],{calendars,reads:true,inputs:true})
  const checks={}, excludedOffsets={}
  for(const [column,name] of program.columns.entries()){
    const shift=shifts[name]
    const compared=eligible.filter(({i})=>!shift||times.has(rows[i-shift]?.bar.time)).map(({row})=>row)
    if(shift)excludedOffsets[name]=eligible.filter(({i})=>!times.has(rows[i-shift]?.bar.time)).map(({row,i})=>
      ({time:row.bar.time,inputTime:rows[i-shift]?.bar.time??null}))
    const byTime=new Map((result.plots?.[name]??[]).map(point=>[point.time,point]))
    checks[name]=compareChartSeries(compared.map(({bar})=>byTime.get(bar.time)),compared,column,(actual,expected)=>actual===expected)
  }
  return {id:spec.id,version:spec.version,chart:spec.chart,declared:spec.declared,gaps:spec.gaps,source_sha256:program.sha256,
    rows:eligible.length,first:eligible[0].row.bar.time,last:eligible.at(-1).row.bar.time,
    unpairedRows:rows.length-eligible.length,excludedOffsets,status:result.status,...(result.message&&{message:result.message}),
    reads:result.reads.filter(([kind])=>kind==='bars'),inputs:result.inputs?.map(({key,defval})=>({key,defval})),
    checks,totals:totals(Object.values(checks))}
}

async function compareRejection(page,fixture,spec,chart,feeds,calendars) {
  const program=fixture.sources[spec.id], source=await loadSource(program,spec)
  const result=await executeChart(page,source,chart.bars.slice(-8),chart.market,false,[],feeds,[],'static',{},[],{calendars})
  const phase=result.prepared?'runtime':'compile', message=result.message??null
  const position=message?.match(/^第 (\d+) 行，第 (\d+) 欄：/)
  const line=position&&Number(position[1]), column=position&&Number(position[2])
  let reason=position?message.slice(position[0].length):message
  if(reason&&spec.version===4)reason=reason.replace(`Pine Script v4 Error at @L${line}:C${column-1}: `,'')
  const matched=result.status==='diagnostic'&&phase===spec.phase&&line===spec.line&&column===spec.column&&reason===spec.message
  return {id:spec.id,version:spec.version,source_sha256:program.sha256,native:{message:spec.message,line:spec.line,column:spec.column},
    status:result.status,phase,message,line:line??null,column:column??null,matched}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview and report path')
  const bytes=await read(manifest),fixture=JSON.parse(bytes),prior=JSON.parse(await checked(fixture.halts))
  const {native}=await readCaptures(prior)
  const site=await prepareSite(prior,native)
  for(const [name,hash] of Object.entries(fixture.site))assert.equal(site.hashes[name],hash,name)
  const chart=matchHistory(fixture,site,native)
  const feeds=Object.values(chart).flatMap(({bars,market:{symbol,timeframe,symbolInfo}})=>
    [timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,bars,symbolInfo})))
  const samples=await Promise.all(fixture.captures.map(spec=>loadCase(fixture,spec,chart[spec.chart])))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[],diagnostics=[]
    for(const sample of samples)cases.push(await compare(page,sample,chart[sample.spec.chart],feeds,site.calendars))
    for(const spec of fixture.diagnostics)diagnostics.push(await compareRejection(page,fixture,spec,chart[spec.chart],feeds,site.calendars))
    const summary={...totals(cases.map(row=>row.totals)),cases:cases.length,rows:cases.reduce((sum,row)=>sum+row.rows,0),
      inputBars:Object.values(chart).reduce((sum,row)=>sum+row.bars.length,0),diagnostics:diagnostics.filter(row=>row.matched).length}
    const passed=summary.cases===15&&summary.compared===38958&&summary.differences===0&&summary.diagnostics===3&&cases.every(row=>row.status==='model')
    const report={fixture:manifest,method:'declared-timeframe-stock-replay',runtime_sha256,
      inputs:{native:digest(bytes),halts:fixture.halts.sha256,stock:site.hashes.stock,calendar:site.hashes.calendar},
      markets:Object.fromEntries(Object.entries(chart).map(([frame,row])=>[frame,row.history])),cases,diagnostics,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,diagnostics:diagnostics.map(({id,status,phase,message,matched})=>({id,status,phase,message,matched})),
      cases:cases.map(({id,status,message,totals,checks})=>({id,status,message,totals,first:Object.entries(checks)
        .filter(([,check])=>check.differences).slice(0,4).map(([field,check])=>({field,...check.first}))}))}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
