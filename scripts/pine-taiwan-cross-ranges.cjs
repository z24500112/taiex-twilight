// node --experimental-strip-types scripts/pine-taiwan-cross-ranges.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sha, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {exactChecks} = require('./pine-taiwan-pivot-levels.cjs')
const {marketOf, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fields = ['time','closeTime','open','high','low','close','volume']

function weeklyInputs(rows, bars) {
  const observed = new Map()
  for (const {values} of rows) {
    const quote = values.slice(2,9)
    if (observed.has(quote[0])) assert.deepEqual(observed.get(quote[0]),quote)
    observed.set(quote[0],quote)
  }
  const weeks = bars.filter(b=>observed.has(b.time))
  assert.deepEqual(weeks.map(b=>b.time),[...observed.keys()])
  const unpaired = [], eligible = new Set()
  let previousPaired = false
  for (const bar of weeks) {
    const raw = observed.get(bar.time)
    const differences = fields.flatMap((name,i)=>bar[name]===raw[i] ? [] : [{name,site:bar[name],native:raw[i]}])
    const paired = !bar.forming && !differences.length
    if (!paired) unpaired.push({time:bar.time,forming:!!bar.forming,differences})
    // The first chart days of a week can use the previous confirmed weekly output.
    if (paired && previousPaired) eligible.add(bar.time)
    previousPaired = paired
  }
  // The script feeds na before August 2026. From its first price sample all
  // preceding weekly inputs for the averages, ranges and cross state must match.
  const start = Date.parse('2026-08-01T00:00:00+08:00')
  assert.ok(unpaired.every(b=>b.time<start||b.forming&&b.time===weeks.at(-1).time))
  return {weeks:weeks.length,unpaired,rows:rows.filter(r=>eligible.has(r.values[2]))}
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const fixture = 'pine-tv-taiwan-cross-ranges-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const siteBytes = await input(spec.site_fixture.file)
  assert.equal(sha(siteBytes),spec.site_fixture.sha256)
  const feed = await siteFeed(JSON.parse(siteBytes))
  try {
    const market = {...marketOf(spec),symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const [daily,weekly,peerInfo] = await Promise.all([feed.loadRange(market,{}),
      feed.loadRange({symbol:spec.peer,timeframe:'1W',session:spec.session},{}),feed.lookupSymbolInfo(spec.peer)])
    const clock = await capture(spec.captures.find(c=>c.frame==='daily'&&c.version===6))
    const bars = daily.filter(b=>b.time>=clock[0].bar.time&&b.time<=clock.at(-1).bar.time)
    assert.equal(bars.length,clock.length)
    assert.ok(clock.every(({bar,values},i)=>sameOHLC(bar,bars[i])&&!bars[i].forming&&values[0]===bars[i].volume&&values[1]===bars[i].closeTime))
    const report = {fixture,fixture_sha256:sha(bytes),site_fixture:spec.site_fixture,bars:bars.length,
      first:bars[0].time,last:bars.at(-1).time,cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for (const ref of spec.captures) {
        const [source,rows] = await Promise.all([input(ref.program),capture(ref)])
        assert.equal(sha(source),ref.source_sha256)
        assert.equal(rows.length,bars.length)
        const volume=ref.columns.indexOf('Shares'),end=ref.columns.indexOf('End time')
        assert.ok(rows.every(({bar,values},i)=>sameOHLC(bar,bars[i])&&values[volume]===bars[i].volume&&(end<0||values[end]===bars[i].closeTime)))
        const peer=ref.frame==='weekly' ? weeklyInputs(rows,weekly) : undefined
        const matched=peer?.rows??rows
        const feeds=peer ? ['W','1W'].map(timeframe=>({symbol:spec.peer,timeframe,bars:weekly,symbolInfo:peerInfo})) : []
        const run=await executeChart(page,source.toString('utf8'),bars,market,false,ref.columns,feeds,[],'static',{},[],{reads:true})
        const checks=exactChecks(run,ref.columns,matched)
        const examples={}
        for(const [j,name] of ref.columns.entries()){
          if(!checks[name]?.differences)continue
          const points=new Map(run.plots[name].map(p=>[p.time,p.value]))
          examples[name]=matched.filter(r=>points.get(r.bar.time)!==r.values[j]).slice(0,3).map(r=>({
            time:r.bar.time,expected:r.values[j],actual:points.get(r.bar.time)
          }))
        }
        report.cases.push({program:ref.program,status:run.status,message:run.message,pairedDays:matched.length,
          ...(peer&&{weeks:peer.weeks,unpairedWeeks:peer.unpaired,excludedDays:rows.length-matched.length,reads:run.reads}),
          checks,totals:totals(Object.values(checks)),...(Object.keys(examples).length>0&&{examples})})
      }
      for(const ref of spec.diagnostics){
        const source=await input(ref.program)
        assert.equal(sha(source),ref.source_sha256)
        const run=await executeChart(page,source.toString('utf8'),bars,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        // The legacy editor also labels the offending token in the original source.
        const location=ref.version===4?'第 5 行，第 6 欄：':''
        const expected=location+ref.code+' · '+ref.native.replace(' at  #main () : 5','（第 5 行）')
        report.diagnostics.push({program:ref.program,status:run.status,prepared:run.prepared,message:run.message,
          matched:run.prepared===true&&run.status==='diagnostic'&&run.message===expected})
      }
    })
    report.summary=totals(report.cases.map(c=>c.totals))
    report.passed=report.cases.every((c,i)=>c.status==='model'&&c.pairedDays>0&&
      c.totals.compared===spec.captures[i].columns.length*c.pairedDays&&c.totals.differences===0)&&report.diagnostics.every(c=>c.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,summary:report.summary,diagnostics:report.diagnostics.filter(r=>r.matched).length,
      cases:report.cases.map(c=>({program:c.program,status:c.status,message:c.message,paired:c.pairedDays,differences:c.totals.differences,columns:Object.keys(c.examples??{})}))}))
    if(!report.passed)process.exitCode=1
  } finally { feed.destroy() }
}
main().catch(error=>{console.error(error);process.exitCode=1})
