const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sha, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {verified, clockBars} = require('./pine-taiwan-window-momentum.cjs')
const {sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, compareChartSeries, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const fixture = 'pine-tv-taiwan-price-math-20261127.json'
  const bytes = await input(fixture), f = JSON.parse(bytes)
  const ref = JSON.parse(await verified(f.chartFixture.file,f.chartFixture.sha256))
  const feed = await siteFeed(JSON.parse(await verified(ref.site.file,ref.site.sha256)),ref.instrumentReference)
  try {
    const market = {symbol:f.symbol,timeframe:f.timeframe,session:f.session,symbolInfo:await feed.lookupSymbolInfo(f.symbol)}
    const native = await clockBars(ref.clock)
    const cutoff = Date.parse(f.siteCutoff+'T23:59:59.999+08:00')
    const site = (await feed.loadRange(market,{})).filter(b=>b.time>=native[0].time && b.time<=cutoff)
    assert.equal(site.length,native.length)
    native.forEach((b,i)=>assert.ok(sameBar(b,site[i])&&!site[i].forming))
    const report = {fixture,fixture_sha256:sha(bytes),siteCutoff:f.siteCutoff,bars:site.length,cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for (const spec of f.captures) {
        const raw=await capture(spec), rows=raw.filter(r=>r.bar.time<=cutoff), columns=spec.columns.slice(2)
        assert.equal(rows.length,site.length)
        assert.deepEqual(spec.columns.slice(0,3),['Plot','Plot','Shares'])
        rows.forEach(({bar,values},i)=>{
          assert.ok(sameOHLC(bar,native[i]))
          assert.deepEqual(values.slice(0,3),[null,null,native[i].volume])
        })
        const source=(await verified(spec.program,spec.source_sha256)).toString('utf8')
        const result={version:spec.version,program:spec.program,forming:raw.filter(r=>r.bar.time>cutoff)}
        for (const [lane,bars] of Object.entries({native,site})) {
          const run=await executeChart(page,source,bars,market,false,columns,[],[],'static',{},[],{fullDiagnostic:true})
          if(run.status!=='model'){result[lane]={status:run.status,message:run.message};continue}
          const checks=Object.fromEntries(columns.map((name,i)=>[
            name,compareChartSeries(run.plots[name],rows,2+i,(actual,expected)=>actual===expected),
          ]))
          result[lane]={status:run.status,checks,totals:totals(Object.values(checks))}
        }
        report.cases.push(result)
      }
      for (const spec of f.diagnostics) {
        const source=(await verified(spec.program,spec.source_sha256)).toString('utf8')
        const run=await executeChart(page,source,site,market,false,[],[],[],'static',{},[],{fullDiagnostic:true,reads:true})
        const expected=spec.message.replace(/^Error: /,'')
        report.diagnostics.push({version:spec.version,program:spec.program,status:run.status,prepared:run.prepared,reads:run.reads,message:run.message,
          matched:run.status==='diagnostic' && run.prepared===false && run.reads?.length===0 && run.message?.endsWith(expected)})
      }
    })
    report.passed=report.cases.every((r,i)=>[r.site,r.native].every(l=>l.status==='model' &&
      l.totals.compared===site.length*(f.captures[i].columns.length-2) && l.totals.differences===0))&&report.diagnostics.every(d=>d.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(c=>[c.version,c.site.totals??c.site]),diagnostics:report.diagnostics.map(r=>[r.version,r.status,r.message])}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
