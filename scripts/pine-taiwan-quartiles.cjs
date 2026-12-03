// node --experimental-strip-types scripts/pine-taiwan-quartiles.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {marketOf, record, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const fixture = 'pine-tv-taiwan-quartiles-20261126.json'
  const bytes = await input(fixture)
  const spec = JSON.parse(bytes)
  const siteBytes = await input(spec.site_fixture.file)
  assert.equal(sha(siteBytes), spec.site_fixture.sha256)
  const feed = await siteFeed(JSON.parse(siteBytes))
  const market = marketOf(spec)
  const report = {fixture, fixture_sha256:sha(bytes), site_fixture:spec.site_fixture, cases:[], missingWindows:[], diagnostics:[],
    namedWindows:[], namedDiagnostics:[], precisionWindows:[]}
  try {
    const marketInfo = await feed.lookupSymbolInfo(spec.symbol)
    const allBars = await feed.loadRange(market,{})
    await withPineBrowser(preview, async (page, runtime) => {
      report.runtime_sha256 = runtime
      for (const sample of spec.captures) {
        const [source, rows] = await Promise.all([input(sample.program), capture({...sample, columns:spec.columns})])
        assert.equal(sha(source), sample.source_sha256)
        const bars = allBars.filter(bar => bar.time >= sample.first && bar.time <= sample.last)
        // The source is explicitly na before activation. The chart clock and every
        // subsequent quote are checked before comparing the stateful windows.
        assert.deepEqual(bars.map(bar => bar.time), rows.map(row => row.bar.time))
        const first = rows.findIndex(row => row.bar.time >= spec.active_first)
        assert.ok(first >= spec.length && first < rows.length)
        for (const [i, bar] of bars.entries()) {
          assert.ok(!bar.forming && (i < first || sameOHLC(rows[i].bar, bar)), 'unpaired site bar '+bar.time)
        }
        const run = await executeChart(page, source.toString('utf8'), bars, {...market, symbolInfo:marketInfo}, false, spec.columns)
        const checks = {}
        if (run.status === 'model') {
          for (const [column, name] of spec.columns.entries()) {
            const values = new Map(run.plots[name]?.map(point => [point.time, point.value]))
            for (const row of rows.slice(first - spec.length)) {
              record(checks, name, row.bar.time, row.values[column], values.get(row.bar.time), (a,b) => a === b)
            }
          }
        }
        const entry = {version:sample.version, status:run.status, message:run.message, chartBars:bars.length,
          activeBars:rows.length-first, precedingBars:spec.length, checks, totals:totals(Object.values(checks))}
        report.cases.push(entry)
        console.log(JSON.stringify({version:entry.version, status:entry.status, totals:entry.totals, message:entry.message,
          differences:Object.entries(checks).filter(([,c])=>c.differences).map(([name,c])=>[name,c.differences,c.examples[0]])}))
      }
      const bars = allBars.filter(bar => bar.time >= spec.captures[0].first && bar.time <= spec.captures[0].last)
      const chart = {...market, symbolInfo:marketInfo}
      for (const sample of spec.missingWindows) {
        const source = await input(sample.program)
        assert.equal(sha(source), sample.source_sha256)
        const rows = await capture({...sample, columns:['Result']})
        assert.deepEqual(rows.map(row => row.bar.time), bars.map(bar => bar.time))
        const first = rows.findIndex(row => row.bar.time >= spec.active_first)
        assert.ok(first > 2*spec.length)
        for (let i=first-spec.length; i<rows.length; i++) assert.ok(sameOHLC(rows[i].bar,bars[i]) && !bars[i].forming)
        const run = await executeChart(page, source.toString('utf8'), bars, chart, false, ['Result'])
        const points = new Map(run.plots?.Result?.map(p=>[p.time,p.value]))
        const checks = {}
        for (const row of rows.slice(first)) record(checks,'Result',row.bar.time,row.values[0],points.get(row.bar.time),(a,b)=>a===b)
        report.missingWindows.push({program:sample.program, status:run.status, checks})
      }
      for (const sample of spec.diagnostics) {
        const source = await input(sample.program)
        assert.equal(sha(source), sample.source_sha256)
        const run = await executeChart(page,source.toString('utf8'),bars,chart,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const message = run.message ?? ''
        const line = sample.location?.split(':').at(-1)
        const expected = sample.code+' · '+sample.message+(line?'（第 '+line+' 行）':'')
        const matched = run.status === 'diagnostic' && run.prepared && message.replace(/^第 \d+ 行，第 \d+ 欄：/,'') === expected
        report.diagnostics.push({program:sample.program, status:run.status, prepared:run.prepared, message, matched})
      }
      const origins = new Map()
      for (const sample of spec.namedWindows) {
        const source = await input(sample.program), rows = await capture(sample)
        assert.equal(sha(source),sample.source_sha256)
        assert.deepEqual(rows.map(row=>row.bar.time),bars.map(bar=>bar.time))
        const origin = rows[0].values[0]
        origins.set(sample.version,origin)
        const run = await executeChart(page,source.toString('utf8'),bars,chart,false,sample.columns)
        const checks = {}, volumeDifferences = []
        const points = sample.columns.map(name=>new Map(run.plots?.[name]?.map(p=>[p.time,p.value])))
        for (const [i,{bar,values}] of rows.entries()) {
          assert.equal(values[0],origin+i)
          if (bar.time<spec.active_first) continue
          assert.ok(sameOHLC(bar,bars[i])&&!bars[i].forming&&bars[i].closeTime===values[1])
          if (bars[i].volume!==values[2]) volumeDifferences.push({time:bar.time,native:values[2],site:bars[i].volume})
          for (const [j,name] of sample.columns.entries()) {
            if (name==='Volume shares' && bars[i].volume!==values[j]) continue
            const expected=j===0?values[j]-origin:values[j]
            const value=points[j].get(bar.time)
            record(checks,name,bar.time,expected,value,(a,b)=>a===b)
            const check=checks[name]
            check.nonidentical=(check.nonidentical??0)+Number(expected!==value)
            if (Number.isFinite(expected)&&Number.isFinite(value)) {
              check.maxAbsoluteError=Math.max(check.maxAbsoluteError??0,Math.abs(value-expected))
            }
          }
        }
        report.namedWindows.push({program:sample.program,origin,status:run.status,message:run.message,checks,volumeDifferences})
      }
      for (const sample of spec.namedDiagnostics) {
        const source = await input(sample.program)
        assert.equal(sha(source),sample.source_sha256)
        const bar = bars.findIndex(row=>row.time===sample.time)
        assert.equal(bar+origins.get(sample.version),sample.nativeBar)
        const run = await executeChart(page,source.toString('utf8'),bars,chart,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const expected=sample.code+' · Error on bar '+bar+': '+sample.message+'（第 4 行） at '+sample.frames.join(' at ')
        const matched=run.prepared && run.status==='diagnostic' && run.message===expected
        report.namedDiagnostics.push({program:sample.program,time:sample.time,siteBar:bar,nativeBar:sample.nativeBar,
          status:run.status,prepared:run.prepared,message:run.message,matched})
      }
      for (const sample of spec.precisionWindows) {
        const source = await input(sample.program), rows = await capture(sample)
        assert.equal(sha(source),sample.source_sha256)
        assert.deepEqual(rows.map(row=>row.bar.time),bars.map(bar=>bar.time))
        const run = await executeChart(page,source.toString('utf8'),bars,chart,false,sample.columns)
        const checks={}, excluded={}
        for (const [column,name] of sample.columns.entries()) {
          const length=Number(name.slice('Rank'.length))
          const points=new Map(run.plots?.[name]?.map(p=>[p.time,p.value]))
          let consecutive=0
          excluded[name]={warmup:length, differentInput:0}
          for (const [i,row] of rows.entries()) {
            consecutive=sameOHLC(row.bar,bars[i])&&!bars[i].forming ? consecutive+1 : 0
            if(i<length)continue
            if(consecutive<=length){excluded[name].differentInput++;continue}
            record(checks,name,row.bar.time,row.values[column],points.get(row.bar.time),(a,b)=>a===b)
          }
        }
        report.precisionWindows.push({version:sample.version,status:run.status,checks,excluded,totals:totals(Object.values(checks))})
      }
    })
  } finally { feed.destroy() }
  report.passed = report.cases.length === 6 && report.cases.every(row => row.status === 'model' &&
    row.totals.compared === (row.activeBars+row.precedingBars)*spec.columns.length && row.totals.differences === 0) &&
    report.missingWindows.length === 8 && report.missingWindows.every(row=>row.status==='model' && row.checks.Result.differences===0) &&
    report.diagnostics.length === 26 && report.diagnostics.every(row=>row.matched) &&
    report.namedWindows.length===2 && report.namedWindows.every(row=>row.status==='model' && Object.values(row.checks).every(c=>c.compared>0&&!c.differences)) &&
    report.namedDiagnostics.length===6 && report.namedDiagnostics.every(row=>row.matched) &&
    report.precisionWindows.length===6 && report.precisionWindows.every(row=>row.status==='model' && row.totals.compared>0 && !row.totals.differences)
  console.log({passed:report.passed, missingDifferences:report.missingWindows.map(row=>row.checks.Result.differences),
    matchedDiagnostics:report.diagnostics.filter(row=>row.matched).length, matchedNamed:report.namedDiagnostics.filter(row=>row.matched).length,
    precision:report.precisionWindows.map(row=>row.totals)})
  await writeFile(destination, JSON.stringify(report,null,2)+'\n')
  if (!report.passed) process.exitCode = 1
}
main().catch(error=>{console.error(error);process.exitCode=1})
