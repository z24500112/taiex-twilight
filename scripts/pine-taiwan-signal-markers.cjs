const assert = require('node:assert/strict')
const {readFile,writeFile} = require('node:fs/promises')
const path=require('node:path')
const {capture,input,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart,compareChartSeries,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {compareArrowImages} = require('./pine-taiwan-arrow-images.cjs')

function compareMarkers(run, rows, titles, group) {
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={}, markers={}
  for(const [column,title] of titles.entries()){
    checks[title]=compareChartSeries(run.plots[title],rows,column,(a,b)=>a===b)
    let marker=group==='markers'&&column>=2?title:({
      BodyRelative:'triangleup belowbar',SparseRelative:'flag top',SparseAbsolute:'diamond absolute',BoolAbsolute:'circle absolute',Up:'circle absolute',
    })[title]
    let size
    if(group==='outlines'&&column>=2){marker=title+' absolute';size='small'}
    if((group==='sizes'||group==='spacing')&&column>=2){
      const [direction,namedSize]=title.split(' ')
      marker='arrow'+direction+' absolute';size=namedSize
    }
    if(group==='compactArrows'&&column>=2){
      marker='arrow'+title.split(' ')[1]+' absolute'
      size='tiny'
    }
    if(!marker)continue
    const [shape,location]=marker.split(' ')
    const style=({labelup:'label_up',labeldown:'label_down'})[shape]??shape
    const absolute=location==='absolute'
    const labels=run.rendering.labels.filter(label=>label.style===style&&(!size||(label.pineShapeArrowSize??label.size)===size))
    const byTime=new Map(labels.map(label=>[label.x,label]))
    const check={compared:0,signals:0,differences:0,unexpected:0}
    for(const {bar,values} of rows){
      const value=values[column],signal=value!==null&&(absolute||value!==0)
      const label=byTime.get(bar.time)
      check.compared++
      if(signal)check.signals++
      if(signal===!!label&&(!label||(label.xloc==='bar_time'&&label.yloc===(absolute?'price':location)&&(!absolute||label.y===value))))continue
      check.differences++
      check.first??={time:bar.time,value,actual:label?{yloc:label.yloc,y:label.y}:null}
    }
    const times=new Set(rows.map(({bar})=>bar.time))
    check.unexpected=labels.length-byTime.size+[...byTime.keys()].filter(t=>!times.has(t)).length
    markers[title]=check
  }
  return {status:'model',checks,totals:totals(Object.values(checks)),markers,labelCount:run.rendering.labels.length,
    expectedLabelCount:Object.values(markers).reduce((sum,m)=>sum+m.signals,0)}
}

async function main(){
  const [preview,out,mode]=process.argv.slice(2)
  assert.ok(preview&&out,'Pass the preview directory and report destination')
  const glyphs=mode==='glyphs'||mode==='stock-sizes'
  const suite=mode==='stock-sizes'?'stock-sizes':glyphs?'marker-glyphs':'signal-markers'
  const fixture='pine-tv-taiwan-'+suite+'-20261127.json'
  const bytes=await input(fixture), f=JSON.parse(bytes)
  const siteBytes=await input(f.site.file)
  assert.equal(sha(siteBytes),f.site.sha256)
  const feed=await siteFeed(JSON.parse(siteBytes))
  try{
    const market={symbol:f.symbol,timeframe:f.timeframe,session:f.session,symbolInfo:await feed.lookupSymbolInfo(f.symbol)}
    const clock=f.clock.capture, columns=[...f.clock.columns,...clock.columns]
    const end=columns.indexOf(f.clock.end),volume=columns.indexOf(f.clock.volume)
    assert.ok(end>=0&&volume>=0)
    const bars=(await capture({...clock,columns})).map(({bar,values})=>({...bar,closeTime:values[end],volume:values[volume]}))
    const site=(await feed.loadRange(market,{})).filter(b=>b.time>=clock.first&&b.time<=clock.last)
    assert.equal(bars.length,site.length)
    assert.ok(bars.every((b,i)=>sameBar(b,site[i])&&!site[i].forming))
    const report={fixture,fixture_sha256:sha(bytes),site:f.site,first:clock.first,last:clock.last,bars:bars.length,cases:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of [...f.captures,...(f.visual??[])]){
        const source=await input(ref.program)
        assert.equal(sha(source),ref.source_sha256)
        const group=ref.group??'absolute',leadingPlots=group==='absolute'||glyphs
        if(ref.image)assert.equal(sha(await input(ref.image)),ref.image_sha256)
        const start=ref.firstPlot?ref.columns.indexOf(ref.firstPlot):leadingPlots?2:0
        assert.ok(start>=0)
        const end=leadingPlots?ref.columns.length:ref.columns.length-2
        const titles=ref.columns.slice(start,end)
        const full=await capture(ref),rows=full.map(({bar,values})=>({bar,values:values.slice(start,end)}))
        if(ref.repeat)assert.deepEqual(await capture({...ref,...ref.repeat}),full)
        assert.deepEqual(leadingPlots?ref.columns.slice(0,2):ref.columns.slice(-2),['Plot','Plot'])
        assert.equal(rows.length,bars.length)
        full.forEach(({bar,values},i)=>{
          assert.ok(sameOHLC(bar,bars[i])&&(leadingPlots||values[0]===bars[i].volume))
          if(group==='sizeConstants')assert.equal(values[start],site[i].volume)
          assert.deepEqual(leadingPlots?values.slice(0,2):values.slice(-2),[null,null])
        })
        const result={version:ref.version,group,program:ref.program}
        for(const [lane,data] of Object.entries({native:bars,site})){
          const run=await executeChart(page,source.toString('utf8'),data,market,false,titles,[],[],'static',{},[],{rendering:true,fullDiagnostic:true})
          result[lane]=compareMarkers(run,rows,titles,group)
          if(lane==='site'&&ref.images)result.images=await compareArrowImages(page,ref,run)
        }
        report.cases.push(result)
        console.log(ref.version,result.site.totals??result.site,result.site.labelCount,result.site.expectedLabelCount)
      }
    })
    report.passed=report.cases.every(r=>['native','site'].every(lane=>r[lane].status==='model'&&r[lane].totals.differences===0&&
      r[lane].labelCount===r[lane].expectedLabelCount&&Object.values(r[lane].markers).every(m=>!m.unexpected&&!m.differences)))
    if(glyphs){
      report.renderer=Object.fromEntries(await Promise.all(['src/pine-marker-geometry.ts','pine-vela-build.ts'].map(async name=>[
        name,sha((await readFile(path.resolve(__dirname,'../web',name),'utf8')).replaceAll('\r\n','\n')),
      ])))
      const all=report.cases.flatMap(c=>(c.images??[]).flatMap(image=>image.checks))
      assert.ok(all.length)
      report.seriesAndMarkersMatched=report.passed
      report.outlines={samples:all.length,matched:all.filter(c=>c.outlineMatched).length}
      report.passed=report.passed&&report.outlines.matched===all.length
      if(mode==='stock-sizes'){
        assert.ok(all.every(c=>c.coverage))
        report.coverage={compared:all.reduce((n,c)=>n+c.coverage.compared,0),
          differences:all.reduce((n,c)=>n+c.coverage.differences,0)}
        report.passed=report.passed&&report.coverage.differences===0
        console.log(report.coverage)
      }
      console.log(report.outlines)
    }
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
