// node --experimental-strip-types scripts/pine-taiwan-assignments.cjs <preview> <report> [typed]
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {record, totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const inputs = ['time','closeTime','open','high','low','close','volume']
const identical = (a,b)=>a&&b&&!b.forming&&inputs.every(k=>Number.isFinite(a[k])&&a[k]===b[k])
async function program(ref) {
  const bytes=await input(ref.program)
  assert.equal(sha(bytes),ref.source_sha256)
  return bytes.toString('utf8')
}

async function chartOutputs(ref) {
  if(!ref.extraPlot)return capture(ref)
  // This layout exported an empty "Plot" from a separate chart study.
  const rows=await capture({...ref,columns:['Plot',...ref.columns]})
  return rows.map(({bar,values:[extra,...values]})=>{
    assert.equal(extra,null,'Unexpected output from the other study')
    return {bar,values}
  })
}

async function checkFirstExport(ref,rows) {
  const first=ref.first_export
  const columns=[...first.leading_columns,...ref.columns]
  const original=await capture({...ref,...first,columns})
  for(const [i,row] of original.entries()){
    assert.deepEqual(row.bar,rows[i].bar)
    assert.deepEqual(row.values.slice(first.leading_columns.length),rows[i].values)
  }
  return {file:first.file,bars:rows.length,values:rows.length*ref.columns.length}
}

async function compare(page,source,market,ref,rows,chart) {
  const run=await executeChart(page,source,chart,market,false,ref.columns,[],[],'static',{},[],{fullDiagnostic:true})
  const plots=ref.columns.map(name=>new Map(run.plots?.[name]?.map(p=>[p.time,p.value])))
  const positions=new Map(chart.map((b,i)=>[b.time,i]))
  const checks={},excluded={current:0,previous:0,fields:{},examples:[]},directions={up:0,down:0,flat:0}
  let fractionalQuantities=0
  for(const [i,{bar,values}] of rows.entries()) {
    const pos=positions.get(bar.time), local=chart[pos]
    if(!identical(bar,local)){
      excluded.current++
      const fields=!local?['absent']:local.forming?['forming']:inputs.filter(k=>bar[k]!==local[k])
      for(const field of fields)excluded.fields[field]=(excluded.fields[field]??0)+1
      if(excluded.examples.length<4)excluded.examples.push({time:bar.time,fields})
      continue
    }
    directions[bar.close>bar.open?'up':bar.close<bar.open?'down':'flat']++
    if(ref.kind==='quantity'&&values[2]!==null&&!Number.isInteger(values[2]))fractionalQuantities++
    ref.columns.forEach((name,j)=>{
      if(name==='Previous'&&(!i||!identical(rows[i-1].bar,chart[pos-1]))){excluded.previous++;return}
      if(run.status==='model')assert.ok(plots[j].has(bar.time),'Missing plotted point '+name+' '+bar.time)
      record(checks,name,bar.time,values[j],plots[j].get(bar.time),(a,b)=>a===b)
    })
  }
  return {status:run.status,message:run.message,directions,excluded,checks,totals:totals(Object.values(checks)),
    ...(ref.kind==='quantity'&&{fractionalQuantities})}
}

async function main() {
  const [dist,out,variant]=process.argv.slice(2)
  assert.ok(dist&&out)
  assert.ok(variant===undefined||variant==='typed')
  const file='pine-tv-taiwan-assignments-20261127'+(variant?'-'+variant:'')+'.json',bytes=await input(file),f=JSON.parse(bytes)
  const diagnostics=[...f.diagnostics]
  if(f.legacy_diagnostics){
    const data=await input(f.legacy_diagnostics.file)
    assert.equal(sha(data),f.legacy_diagnostics.sha256)
    const legacy=JSON.parse(data)
    for(const key of ['symbol','session','cutoff','chartType','dividend_adjustment','timezone'])assert.equal(legacy[key],f[key])
    diagnostics.push(...legacy.diagnostics)
  }
  const site=await input(f.site.file)
  assert.equal(sha(site),f.site.sha256)
  const feed=await siteFeed(JSON.parse(site))
  try {
    const market={symbol:f.symbol,symbolInfo:await feed.lookupSymbolInfo(f.symbol),session:f.session}
    const data=new Map(), clocks=new Map()
    for(const timeframe of ['1D','60']){
      data.set(timeframe,await feed.loadRange({...market,timeframe},{}))
      const dailyOrHourly=f.captures.find(s=>s.version===4&&s.timeframe===timeframe)
      clocks.set(timeframe,(await chartOutputs(dailyOrHourly)).map(({bar,values})=>({...bar,closeTime:values[0],volume:values[1]})))
    }
    const report={fixture:file,fixture_sha256:sha(bytes),site:f.site,cases:[],diagnostics:[]}
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const ref of f.captures){
        const source=await program(ref),raw=await chartOutputs(ref),bars=clocks.get(ref.timeframe)
        const rows=raw.map(({bar,values},i)=>{
          assert.ok(Object.entries(bar).every(([field,value])=>value===bars[i][field]),'Different chart input at '+bar.time)
          assert.equal(values[0],ref.version<4?bars[i].time:bars[i].closeTime)
          assert.equal(values[1],bars[i].volume)
          return {bar:bars[i],values}
        })
        const local=data.get(ref.timeframe).filter(b=>b.time>=ref.first&&b.time<=ref.last)
        const context={...market,timeframe:ref.timeframe}
        const native=await compare(page,source,context,ref,rows,bars)
        const independent=await compare(page,source,context,ref,rows,local)
        const firstExport=ref.first_export&&await checkFirstExport(ref,raw)
        report.cases.push({program:ref.program,timeframe:ref.timeframe,version:ref.version,native,independent,firstExport})
      }
      for(const ref of diagnostics){
        const timeframe=ref.timeframe??'60',bars=clocks.get(timeframe)
        if(ref.chart_export){
          const rows=await capture({...ref.chart_export,columns:['Plot','Plot'],rows:bars.length,first:bars[0].time,last:bars.at(-1).time})
          for(const [i,{bar,values}] of rows.entries()){
            assert.ok(Object.entries(bar).every(([key,value])=>bars[i][key]===value))
            assert.deepEqual(values,[null,null])
          }
        }
        const run=await executeChart(page,await program(ref),bars,{...market,timeframe},false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const message=ref.location_observed===false?run.message?.replace(/^第 \d+ 行，第 \d+ 欄：/,''):run.message
        const expected=ref.location_observed===false?ref.message:'第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
        const matched=!run.prepared&&run.status==='diagnostic'&&message===expected
        report.diagnostics.push({program:ref.program,...(ref.timeframe&&{timeframe}),status:run.status,prepared:run.prepared,message:run.message,matched})
      }
    })
    report.totals=Object.fromEntries(['native','independent'].map(k=>[k,totals(report.cases.map(c=>c[k].totals))]))
    report.passed=report.cases.every(c=>[c.native,c.independent].every(r=>r.status==='model'&&r.totals.compared>0&&!r.totals.differences))&&report.diagnostics.every(c=>c.matched)
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({totals:report.totals,matched:report.diagnostics.filter(d=>d.matched).length,passed:report.passed}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(err=>{console.error(err);process.exitCode=1})
