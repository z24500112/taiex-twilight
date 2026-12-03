// node --experimental-strip-types scripts/pine-taiwan-drawing-constants.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart,compareChartSeries,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

function checkDrawingProperties(run,group,rows) {
  const last=rows.at(-1).bar, previous=rows.at(-2).bar
  const setters=group==='setters'
  const expectedLine={xloc:'bar_time',x1:previous.time,y1:previous.low,x2:last.time,y2:last.high,
    style:setters?'dotted':'dashed',extend:setters?'both':'right'}
  const expectedLabel={xloc:'bar_time',yloc:'price',x:setters?previous.time:last.time,
    y:setters?previous.low:group==='labels'?last.close:last.low,
    ...(group==='drawings'?{textAlign:'right'}:{style:'label_upper_right'})}
  const lines=run.drawings.lines??[], labels=run.rendering.labels??[]
  const mismatches=[]
  function compareObjects(name,objects,expected) {
    if(objects.length!==expected.length)mismatches.push({name,field:'count',expected:expected.length,actual:objects.length})
    for(const [i,properties] of expected.entries())for(const [field,value] of Object.entries(properties)) {
      const actual=objects[i]?.[field]
      if(actual!==value)mismatches.push({name,field,expected:value,actual:actual??null})
    }
  }
  compareObjects('line',lines,group==='labels'?[]:[expectedLine])
  compareObjects('label',labels,[expectedLabel])
  return {lines:lines.length,labels:labels.length,mismatches}
}

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination, 'Pass a preview directory and report destination')
  const fixture = 'pine-tv-taiwan-drawing-constants-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const siteSnapshot = await input(spec.site.file)
  assert.equal(sha(siteSnapshot), spec.site.sha256)
  const feed = await siteFeed(JSON.parse(siteSnapshot),spec.instrumentReference)
  try {
    const market = {symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const siteRange = await feed.loadRange(market,{})
    const report = {fixture,fixture_sha256:sha(bytes),site:spec.site,mintick:market.symbolInfo.mintick,cases:[]}
    await withPineBrowser(preview, async (page,hash) => {
      report.runtime_sha256 = hash
      for (const ref of spec.captures) {
        const rows = await capture(ref)
        if (ref.repeat) assert.deepEqual(await capture(ref.repeat),rows)
        assert.deepEqual(ref.columns.slice(0,4),['Plot','Plot','Drawing shares','Drawing end'])
        const source = await input(ref.program)
        assert.equal(sha(source),ref.source_sha256)
        const bars = rows.map(({bar,values}) => ({...bar,volume:values[2],closeTime:values[3]}))
        const site = siteRange.filter(b => b.time >= ref.first && b.time <= ref.last)
        assert.equal(site.length,bars.length)
        bars.forEach((bar,i) => assert.ok(sameBar(bar,site[i]) && !site[i].forming))
        const titles = ref.columns.slice(2)
        const priceField = ref.group==='drawings' ? 'close' : 'open'
        // In these originals the first constant's plot adds exactly one tick.
        if(ref.group!=='setters')for (const {bar,values} of rows) assert.equal(values[4]-bar[priceField],market.symbolInfo.mintick)
        const entry = {group:ref.group,version:ref.version,program:ref.program,first:ref.first,last:ref.last,bars:bars.length}
        for (const [lane,data] of Object.entries({native:bars,site})) {
          const run = await executeChart(page,source.toString('utf8'),data,market,false,titles,[],[],'static',{},[],
            {seriesTitles:true,drawings:true,rendering:true,fullDiagnostic:true})
          if (run.status !== 'model') {
            entry[lane] = {status:run.status,message:run.message}
            continue
          }
          const checks = Object.fromEntries(titles.map((title,i) => [title,compareChartSeries(run.plots[title],rows,i+2,(a,b) => a===b)]))
          entry[lane] = {status:run.status,actualTitles:run.seriesTitles,checks,totals:totals(Object.values(checks)),
            drawingProperties:checkDrawingProperties(run,ref.group,rows),
            titlesMatch:run.seriesTitles.length===titles.length && run.seriesTitles.every((title,i) => title===titles[i])}
        }
        report.cases.push(entry)
        console.log(ref.group,ref.version,entry.site.totals ?? entry.site)
      }
    })
    report.passed = report.cases.every(entry => ['native','site'].every(lane => entry[lane].titlesMatch && entry[lane].totals.differences===0 &&
      entry[lane].drawingProperties.mismatches.length===0))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    if (!report.passed) process.exitCode=1
  } finally { feed.destroy() }
}
main().catch(error => { console.error(error);process.exitCode=1 })
