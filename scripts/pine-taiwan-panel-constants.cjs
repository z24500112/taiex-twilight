// node --experimental-strip-types scripts/pine-taiwan-panel-constants.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {input, sha, capture, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {exactChecks} = require('./pine-taiwan-pivot-levels.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {marketOf, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser, executeChart} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const fixture = 'pine-tv-taiwan-panel-constants-20261126.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const siteBytes = await input(spec.site_fixture.file)
  assert.equal(sha(siteBytes),spec.site_fixture.sha256)
  const feed = await siteFeed(JSON.parse(siteBytes))
  try {
    const market = {...marketOf(spec),symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const site = await feed.loadRange(market,{})
    const clock = await capture(spec.captures.find(ref=>ref.version===6))
    const bars = site.filter(b=>b.time>=clock[0].bar.time && b.time<=clock.at(-1).bar.time)
    assert.equal(bars.length,clock.length)
    for(const [i,row] of clock.entries()){
      const [closeTime,volume]=row.values
      assert.ok(!bars[i].forming && sameBar({...row.bar,closeTime,volume},bars[i]),'Different site input at '+row.bar.time)
    }
    const report = {fixture,fixture_sha256:sha(bytes),site_fixture:spec.site_fixture,bars:bars.length,
      first:bars[0].time,last:bars.at(-1).time,cases:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const ref of spec.captures){
        const [source,rows] = await Promise.all([input(ref.program),capture(ref)])
        assert.equal(sha(source),ref.source_sha256)
        assert.equal(rows.length,bars.length)
        const volume=ref.columns.indexOf('Volume shares'),end=ref.columns.indexOf('End time')
        for(const [i,{bar,values}] of rows.entries()){
          assert.ok(sameOHLC(bar,bars[i]))
          assert.equal(values[volume],bars[i].volume)
          if(end>=0)assert.equal(values[end],bars[i].closeTime)
        }
        const run=await executeChart(page,source.toString('utf8'),bars,market,false,ref.columns,[],[],'static',{},[],
          {tables:true,rendering:true})
        const checks=exactChecks(run,ref.columns,rows)
        const result={version:ref.version,status:run.status,message:run.message,titles:Object.keys(run.plots??{}),
          checks,totals:totals(Object.values(checks))}
        if(ref.image){
          const image=await input(ref.image.file)
          assert.equal(sha(image),ref.image.sha256)
          result.tables=(run.tables??[]).map(table=>({position:table.position,text:table.cells?.[0]?.[0]?.text,
            size:table.cells?.[0]?.[0]?.textSize,background:table.cells?.[0]?.[0]?.bgColor}))
        }else{
          // Check both hidden/visible bars and each emitted shape, including its size.
          const labels=run.rendering?.labels??[]
          result.markers=spec.sizes.map((size,i)=>{
            const name='Mark'+(i+1),column=ref.columns.indexOf(name)
            assert.ok(column>=0)
            const expected=rows.filter(row=>row.values[column]===1).map(row=>row.bar.time)
            const markers=labels.filter(label=>label.title===name)
            return {name,size,count:markers.length,matched:expected.length>0&&expected.length===markers.length&&
              markers.every((m,j)=>m.x===expected[j]&&m.xloc==='bar_time'&&m.style==='circle'&&m.yloc==='abovebar'&&m.size===size)}
          })
        }
        report.cases.push(result)
      }
      report.numericControls=[]
      const minuteMarket={...market,timeframe:'1'}
      const minutes=(await feed.loadRange(minuteMarket,{})).filter(bar=>!bar.forming)
      assert.ok(minutes.length)
      for(const ref of spec.numericControls){
        const source=await input(ref.program)
        assert.equal(sha(source),ref.source_sha256)
        const columns=spec.captures.find(c=>c.version===ref.version).columns
        const minute=ref.nativeTimeframe==='1'
        const run=await executeChart(page,source.toString('utf8'),minute?minutes:bars,minute?minuteMarket:market,false,columns,[],[],'static',{},[],{tables:true})
        if(ref.diagnostic){
          const {line,column,message}=ref.diagnostic
          const prefix='第 '+line+' 行，第 '+column+' 欄：'+(ref.version===4?'Pine Script v4 Error at @L'+line+':C'+(column-1)+': ':'')
          const matched=run.status==='diagnostic'&&run.prepared===false&&run.message===prefix+message
          report.numericControls.push({version:ref.version,program:ref.program,status:run.status,prepared:run.prepared,message:run.message,matched})
        }else{
          const rows=await capture({...ref,columns,rows:bars.length,first:report.first,last:report.last})
          const named=spec.captures.find(c=>c.version===ref.version)
          assert.equal(ref.csv_sha256,named.csv_sha256)
          assert.deepEqual(await input(ref.image.file),await input(named.image.file))
          const checks=exactChecks(run,columns,rows)
          const sizes=spec.positions.map(p=>(run.tables??[]).find(t=>t.position===p)?.cells?.[0]?.[0]?.textSize)
          report.numericControls.push({version:ref.version,status:run.status,sizes,totals:totals(Object.values(checks))})
        }
      }
    })
    report.summary=totals(report.cases.map(c=>c.totals))
    report.namedConstantsMatched=report.cases.every((row,i)=>{
      const ref=spec.captures[i]
      return row.status==='model'&&row.totals.compared===ref.rows*ref.columns.length&&row.totals.differences===0&&
        JSON.stringify(row.titles)===JSON.stringify(ref.columns)&&(ref.image?
        row.tables.length===spec.positions.length&&spec.positions.every((pos,j)=>{
          const table=row.tables.find(t=>t.position===pos)
          return table?.text===String(j+1)&&table.size===spec.sizes[j%spec.sizes.length]
        }):row.markers.every(m=>m.matched))
    })
    const control=report.numericControls.at(-1)
    report.passed=report.namedConstantsMatched&&control.status==='model'&&control.totals.compared===5100&&
      control.totals.differences===0&&JSON.stringify(control.sizes)==='[14,8,10,14,20,36,14,8,10]'&&
      report.numericControls.slice(0,-1).every(c=>c.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,bars:report.bars,namedConstants:report.summary,numericSize:control.totals,
      matchedDiagnostics:report.numericControls.filter(c=>c.matched).length,
      mismatchedPrograms:report.numericControls.filter(c=>c.matched===false).map(c=>c.program)}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
