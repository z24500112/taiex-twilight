const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {clockBars,verified}=require('./pine-taiwan-window-momentum.cjs')
const {input,sha,sameOHLC}=require('./pine-taiwan-price-sources.cjs')
const {siteFeed}=require('./pine-taiwan-true-range.cjs')
const {sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {parseChartExport,executeChart,compareChartSeries,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')

const selected={line:'Line',linebr:'Line with breaks',stepline:'Step line',steplinebr:'Step line with breaks',
  stepline_diamond:'Step line with diamonds',area:'Area',areabr:'Area with breaks',columns:'Columns',
  histogram:'Histogram',circles:'Circles',cross:'Cross'}
const velaKind={linebr:'line',areabr:'area',stepline:'step',steplinebr:'step',stepline_diamond:'step'}
async function main(){
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview&&output)
  const fixture='pine-tv-taiwan-plot-styles-20261127.json',raw=await input(fixture),spec=JSON.parse(raw)
  const inputs=JSON.parse(await verified(spec.inputReference.file,spec.inputReference.sha256))
  for(const key of ['symbol','session','timezone','timeframe','cutoff','adjustForDividends'])assert.equal(spec[key],inputs[key])
  const feed=await siteFeed(JSON.parse(await verified(inputs.site.file,inputs.site.sha256)),inputs.instrumentReference)
  try{
    const market={symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const clock=await clockBars(inputs.clock),site=(await feed.loadRange(market,{})).filter(b=>b.time>=clock[0].time&&b.time<=clock.at(-1).time)
    assert.ok(site.length===clock.length&&site.every((b,i)=>sameBar(b,clock[i])&&!b.forming))
    const report={fixture,fixture_sha256:sha(raw),inputReference:spec.inputReference,cutoff:spec.cutoff,
      inputBars:site.length,firstInput:site[0].time,lastInput:site.at(-1).time,cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of spec.captures){
        const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const csv=gunzipSync(await verified(ref.file,ref.packed_sha256));assert.equal(sha(csv),ref.csv_sha256)
        const all=parseChartExport(csv,['Plot',...ref.columns],{includeVolume:false})
        const rows=all.filter(r=>r.bar.time<=site.at(-1).time)
        assert.ok(all.every(r=>r.values[0]===null))
        const window=site.filter(b=>b.time>=rows[0].bar.time&&b.time<=rows.at(-1).bar.time)
        assert.equal(rows.length,window.length)
        assert.ok(rows.every((r,i)=>r.bar.time===window[i].time&&sameOHLC(r.bar,window[i])))
        assert.equal(rows.length,ref.rows-1)
        const run=await executeChart(page,code,site,market,false,ref.columns,[],[],'static',{},[],{plotStyles:true,fullDiagnostic:true})
        const sample={version:ref.version,program:ref.program,bars:rows.length,first:rows[0].bar.time,last:rows.at(-1).bar.time,
          afterCutoff:all.slice(rows.length),status:run.status,checks:{},styles:[],message:run.message}
        if(run.status==='model'){
          for(const [i,name] of ref.columns.entries()){
            const points=new Map((run.plots[name]??[]).map(p=>[p.time,p]))
            sample.checks[name]=compareChartSeries(rows.map(r=>points.get(r.bar.time)),rows,i+1,(a,b)=>a===b)
            const series=run.styles.find(s=>s.title===name)
            const actual=series?.style?.pinePlotStyle??(series?.kind==='step'?'stepline':series?.kind)
            sample.styles.push({name,kind:series?.kind,actual,selected:ref.selected[i],
              matched:actual===name&&series?.kind===(velaKind[name]??name)&&selected[actual]===ref.selected[i]})
          }
          sample.totals=totals(Object.values(sample.checks))
        }
        report.cases.push(sample)
      }
      for(const ref of spec.diagnostics){
        const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const run=await executeChart(page,code,site,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        report.diagnostics.push({version:ref.version,program:ref.program,status:run.status,message:run.message,prepared:run.prepared,
          matched:run.status==='diagnostic'&&run.prepared===false&&run.message?.startsWith('第 '+ref.line+' 行，第 '+ref.column+' 欄：')&&run.message.includes(ref.message)})
      }
    })
    report.passed=report.cases.length===6&&report.cases.every(r=>r.status==='model'&&r.totals.differences===0&&r.totals.compared===r.bars*r.styles.length&&r.styles.every(s=>s.matched))&&report.diagnostics.every(d=>d.matched)
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(r=>[r.version,r.totals??r.message,r.styles.filter(s=>!s.matched).map(s=>s.name)]),diagnostics:report.diagnostics}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
