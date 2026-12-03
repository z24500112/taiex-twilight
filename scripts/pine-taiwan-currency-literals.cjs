// node --experimental-strip-types scripts/pine-taiwan-currency-literals.cjs <preview> <report> [manifest]
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {executeChart,parseChartExport,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')
const {compilerEntries} = require('./pine-taiwan-format-types.cjs')
const {input,sameOHLC,sha} = require('./pine-taiwan-price-sources.cjs')

const defaultManifest='pine-tv-taiwan-currency-literals-20261126.json'
async function readSource(spec){
  const bytes=await input(spec.file)
  assert.equal(sha(bytes),spec.sha256,spec.file)
  return bytes.toString('utf8')
}

async function readExport(output){
  const packed=await input(output.file),raw=gunzipSync(packed)
  assert.equal(sha(packed),output.packed_sha256)
  assert.equal(sha(raw),output.csv_sha256)
  // Several indicators can use the same currency constants as plot titles.
  // Locate the ordered block ending at this indicator's unique volume plot.
  const [names,...rows]=raw.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
  assert.ok(rows.every(row=>row.length===names.length))
  return {names,rows,output}
}
function selectPlots({names,rows,output},columns){
  const marker=columns.at(-1),end=names.indexOf(marker)
  assert.ok(end>=0&&end===names.lastIndexOf(marker))
  const start=end-columns.length+1
  assert.deepEqual(names.slice(start,end+1),columns)
  const selected=[names,...rows].map(cells=>{
    return [...cells.slice(0,5),...cells.slice(start,end+1)].join(',')
  })
  const captured=parseChartExport(selected.join('\n'),columns,{includeVolume:false})
  assert.deepEqual([captured.length,captured[0].bar.time,captured.at(-1).bar.time],[output.rows,output.first,output.last])
  return captured
}

function compareRepeatedExports(exports,programs){
  const primary=new Map(programs.map(spec=>[spec.id,new Map(selectPlots(exports.get(spec.output.file),spec.columns)
    .map(row=>[row.bar.time,row]))]))
  const repeated=[]
  for(const [file,capture] of exports)for(const spec of programs){
    if(file===spec.output.file||!capture.names.includes(spec.columns.at(-1)))continue
    const rows=selectPlots(capture,spec.columns),original=primary.get(spec.id)
    const counts={file,program:spec.id,overlap:0,changedInputs:0,compared:0,differences:0}
    for(const row of rows){
      const prior=original.get(row.bar.time)
      if(!prior)continue
      counts.overlap++
      if(!sameOHLC(row.bar,prior.bar)||row.values.at(-1)!==prior.values.at(-1)){counts.changedInputs++;continue}
      for(const [i,value] of row.values.entries()){
        counts.compared++
        if(value!==prior.values[i])counts.differences++
      }
    }
    repeated.push(counts)
  }
  return repeated
}

async function main(){
  const [preview,destination,manifest=defaultManifest]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const bytes=await input(manifest),fixture=JSON.parse(bytes)
  const {feed,hashes}=await openHaltReplayFeed(fixture)
  try{
    assert.deepEqual(hashes,fixture.site)
    await readSource(fixture.clock.source)
    const exports=new Map(await Promise.all([fixture.clock,...fixture.programs].map(async spec=>[spec.output.file,await readExport(spec.output)])))
    const clock=selectPlots(exports.get(fixture.clock.output.file),fixture.clock.columns)
    const [siteBars,symbolInfo]=await Promise.all([
      feed.loadRange({symbol:fixture.symbol,timeframe:fixture.timeframe,session:fixture.session},{}),
      feed.lookupSymbolInfo(fixture.symbol)])
    const chart=new Map(clock.map(({bar,values:[closeTime,volume]})=>{
      assert.ok(Number.isSafeInteger(closeTime)&&closeTime>bar.time&&Number.isFinite(volume))
      return [bar.time,{...bar,closeTime,volume}]
    }))
    const market={...marketOf(fixture),symbolInfo},site=new Map(siteBars.map(b=>[b.time,b]))
    const report={fixture:manifest,fixture_sha256:sha(bytes),site_sha256:hashes,cutoff:fixture.cutoff,cases:[],diagnostics:[],
      repeated:compareRepeatedExports(exports,fixture.programs)}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.programs){
        const source=await readSource(spec.source),rows=selectPlots(exports.get(spec.output.file),spec.columns)
        const run=await executeChart(page,source,siteBars,market,false,spec.columns)
        const excluded={},checks={},matched=[]
        for(const row of rows){
          const t=row.bar.time,native=chart.get(t),local=site.get(t)
          const reason=!native?'outside clock export':!sameOHLC(row.bar,native)||row.values.at(-1)!==native.volume?'different native input':
            !local?'outside site history':local.forming?'forming site bar':!sameBar(native,local)?'different site OHLCV or session bounds':null
          if(reason)excluded[reason]=(excluded[reason]??0)+1
          else matched.push(row)
        }
        assert.ok(matched.length>0,spec.id)
        for(const [i,name] of spec.columns.entries()){
          const points=new Map(run.plots?.[name]?.map(p=>[p.time,p.value]))
          for(const row of matched)record(checks,name,row.bar.time,row.values[i],points.get(row.bar.time))
        }
        report.cases.push({id:spec.id,version:spec.version,kind:spec.kind,source_sha256:spec.source.sha256,
          csv_sha256:spec.output.csv_sha256,status:run.status,message:run.message,bars:matched.length,excluded,checks,totals:totals(Object.values(checks))})
      }
      for(const diagnostic of fixture.diagnostics){
        const source=await readSource(diagnostic.source)
        const run=await executeChart(page,source,siteBars.slice(0,2),market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const transpile=/^Failed to transpile Pine Script version [56]: /
        const phase=run.status==='diagnostic'?(!run.prepared||transpile.test(run.message))?'compile':'runtime':null
        const actual=compilerEntries(run.message).map(entry=>entry.message.replace(transpile,'')).join('\n')||null
        report.diagnostics.push({id:diagnostic.id,source_sha256:diagnostic.source.sha256,status:run.status,prepared:run.prepared,phase,actual,
          matched:phase===diagnostic.phase&&actual===diagnostic.message})
      }
    })
    if(fixture.priorDiagnostic){
      const ref=fixture.priorDiagnostic,original=await input(ref.fixture)
      assert.equal(sha(original),ref.sha256)
      const prior=JSON.parse(original).diagnostics.find(d=>d.id===ref.id)
      assert.equal(sha(prior.sourceLines.join('\n')),ref.source_sha256)
      assert.equal(prior.compilerMessage,ref.message)
      const current=fixture.diagnostics.find(d=>d.source.sha256===ref.source_sha256)
      report.priorDiagnostic={source_sha256:ref.source_sha256,originalChart:ref.chart,originalMessage:ref.message,
        currentChart:fixture.symbol,currentMessage:current.message,matchingText:ref.message===current.message,reason:ref.observedDifference}
    }
    report.summary={models:report.cases.filter(r=>r.status==='model').length,...totals(report.cases.map(r=>r.totals)),
      diagnosticsMatched:report.diagnostics.filter(d=>d.matched).length,diagnostics:report.diagnostics.length}
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
