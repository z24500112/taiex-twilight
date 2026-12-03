const assert=require('node:assert/strict')
const {writeFile,readFile,readdir}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {input,sha,sameOHLC}=require('./pine-taiwan-price-sources.cjs')
const {clockBars,verified}=require('./pine-taiwan-window-momentum.cjs')
const {siteFeed}=require('./pine-taiwan-true-range.cjs')
const {sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {parseChartExport,executeChart,compareChartSeries,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {comparePaths}=require('./pine-taiwan-path-images.cjs')
async function main(){
  const [preview,output,scope]=process.argv.slice(2)
  assert.ok(preview&&output)
  assert.ok(scope===undefined||scope==='--v6')
  const fixture='pine-tv-taiwan-candle-paths-20261127.json',bytes=await input(fixture),spec=JSON.parse(bytes)
  const reference=JSON.parse(await verified(spec.inputReference.file,spec.inputReference.sha256))
  for(const key of ['symbol','session','timezone','timeframe','cutoff','adjustForDividends'])assert.equal(spec[key],reference[key])
  const clock=await clockBars(reference.clock)
  const feed=await siteFeed(JSON.parse(await verified(reference.site.file,reference.site.sha256)),reference.instrumentReference)
  try{
    const market={symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const site=(await feed.loadRange(market,{})).filter(b=>b.time>=clock[0].time&&b.time<=clock.at(-1).time)
    assert.equal(site.length,clock.length)
    assert.ok(site.every((b,i)=>sameBar(b,clock[i])&&!b.forming))
    const renderer={}
    for(const file of ['src/pine-plot-geometry.ts','pine-vela-build.ts'])renderer[file]=sha((await readFile('web/'+file,'utf8')).replaceAll('\r\n','\n'))
    const report={fixture,fixture_sha256:sha(bytes),inputReference:spec.inputReference,renderer,cutoff:spec.cutoff,cases:[]}
    const assets=path.join(preview,'assets'),workspace=(await readdir(assets)).filter(name=>/^PineWorkspace-.*\.js$/.test(name))
    assert.equal(workspace.length,1)
    report.renderer_sha256=sha(await readFile(path.join(assets,workspace[0])))
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      const captures=spec.captures.filter(ref=>scope!=='--v6'||ref.version===6)
      assert.ok(captures.length)
      for(const ref of captures){
        const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
        const csv=gunzipSync(await verified(ref.file,ref.packed_sha256));assert.equal(sha(csv),ref.csv_sha256)
        const all=parseChartExport(csv,['Plot',...ref.columns],{includeVolume:false})
        assert.deepEqual([all.length,all[0].bar.time,all.at(-1).bar.time],[ref.rows,ref.first,ref.last])
        assert.ok(all.every(r=>r.values[0]===null))
        const rows=all.filter(r=>r.bar.time<=site.at(-1).time),matching=site.filter(b=>b.time>=ref.first)
        assert.equal(rows.length,matching.length);assert.ok(rows.every((r,i)=>sameOHLC(r.bar,matching[i])))
        const run=await executeChart(page,code,site,market,false,ref.columns,[],[],'static',{},[],{plotStyles:true})
        assert.equal(run.status,'model',run.message)
        const checks={}
        for(const [j,name] of ref.columns.entries()){
          const points=new Map(run.plots[name].map(p=>[p.time,p]))
          checks[name]=compareChartSeries(rows.map(r=>points.get(r.bar.time)),rows,j+1,(a,b)=>a===b)
        }
        const sample={id:ref.id,version:ref.version,program:ref.program,bars:rows.length,first:rows[0].bar.time,last:rows.at(-1).bar.time,
          afterCutoff:all.slice(rows.length),checks,totals:totals(Object.values(checks)),images:[]}
        for(const image of ref.images){
          const raw=await verified(image.file,image.sha256)
          if(image.view.startsWith('indicator'))sample.images.push(await comparePaths(ref,image,raw,site,run))
        }
        report.cases.push(sample)
      }
    })
    report.geometrySamplesMatched=report.cases.every(c=>c.totals.differences===0&&c.images.every(im=>
      im.plots.every(p=>[p.path,p.markers,p.diamondInk].every(check=>check.differences===0))))
    report.strokeOpacityDifferences=report.cases.flatMap(c=>c.images.flatMap(im=>im.plots.filter(p=>p.strokeOpacity?.matched===false)
      .map(p=>({program:c.program,image:im.file,plot:p.name,...p.strokeOpacity}))))
    report.passed=report.geometrySamplesMatched&&report.strokeOpacityDifferences.length===0
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(c=>[c.id,c.totals]),geometrySamplesMatched:report.geometrySamplesMatched,
      strokeOpacityDifferences:report.strokeOpacityDifferences.map(p=>[p.program,p.plot,p.native,p.site])}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
