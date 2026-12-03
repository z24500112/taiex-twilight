const assert = require('node:assert/strict')
const {readFile, writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {compareChartSeries, executeChart, parseChartExport, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-common-shares-20261128.json'
async function checked(ref) {
  const raw = await input(ref.file)
  assert.equal(sha(raw),ref.sha256,ref.file)
  return raw
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const raw = await input(fixture), spec = JSON.parse(raw)
  assert.equal(sha(await readFile(spec.filings.file)),spec.filings.sha256)
  const {annualShareFixture,commonShareSources,financialReplaySourcesMatch} = await import('../web/scripts/pine-coverage.mjs')
  const annual = JSON.parse(await checked(annualShareFixture))
  assert.equal(annual.previous.sha256,sha(raw))
  const current = JSON.parse(gunzipSync(await checked(annual.events)))
  const previous = JSON.parse(await checked(spec.after))
  for (const q of previous.queries.filter(q=>q.end===spec.through)) {
    const actual=current.find(e=>e.ticker===q.ticker && e.field===spec.field && e.period===q.period)
    assert.deepEqual([actual.status,actual.body],[q.status,q.body])
  }
  assert.ok(financialReplaySourcesMatch(commonShareSources(spec,annualShareFixture.sha256)))
  await checked(spec.balances)
  const [chart] = await siteMarkets(spec,spec.site,undefined,[{symbol:spec.chart,timeframe:spec.timeframe}])
  const report = {fixture,fixture_sha256:sha(raw),site_sha256:spec.site.sha256,filings_sha256:spec.filings.sha256,
    cutoff:spec.through,backend_fixture_sha256:annualShareFixture.sha256,cases:[]}
  await withPineBrowser(preview,async (page,hash)=>{
    report.runtime_sha256 = hash
    for (const lane of ['before','mapped','after']) {
      const {queries} = JSON.parse(await checked(spec[lane]))
      const events = queries.filter(q=>q.end===spec.through).map(({ticker,period,status,body})=>({
        kind:'financial',ticker,field:spec.field,period,
        ...(status===200?{dataset:{unit:body.unit,items:body.items}}:{error:{status,message:body.error}}),
      }))
      for (const ref of spec.captures) {
        const source = await checked(ref.source), csv = gunzipSync(await checked(ref))
        assert.equal(sha(csv),ref.csv_sha256)
        const rows = parseChartExport(csv,ref.columns,{includeVolume:false,allowExtra:true})
        assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.bars,ref.first,ref.last])
        const site = chart.bars.filter(b=>b.time>=ref.first && b.time<=ref.last)
        const inputFields = ({time,open,high,low,close,closeTime,volume})=>[time,open,high,low,close,closeTime,volume]
        const observed = rows.map(r=>inputFields({...r.bar,closeTime:r.values[0],volume:r.values[1]}))
        assert.deepEqual(site.map(inputFields),observed,ref.id+' dated stock feed')
        const run = await executeChart(page,source.toString('utf8'),chart.bars,chart,false,ref.columns,[chart],events,'static',{},[],
          {seriesTitles:true,fullDiagnostic:true})
        const result = {id:ref.id,lane,api_sha256:spec[lane].sha256,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,
          bars:rows.length,input_sha256:sha(JSON.stringify(site.map(inputFields))),status:run.status}
        report.cases.push(result)
        if (run.status!=='model') {
          result.message=run.message
          continue
        }
        assert.deepEqual(run.seriesTitles,ref.columns)
        result.outputs = {}
        for (const [index,title] of ref.columns.entries()) {
          const points = run.plots[title].filter(p=>p.time>=ref.first && p.time<=ref.last)
          assert.equal(points.length,rows.length,title)
          result.outputs[title] = {...compareChartSeries(points,rows,index,(a,b)=>a===b),
            replay_sha256:sha(JSON.stringify(points.map(({time,value})=>[time,value])))}
        }
      }
    }
  })
  const finalCases = report.cases.filter(c=>c.lane==='after')
  report.financialOutputsMatch = finalCases.every(c=>c.status==='model' &&
    Object.entries(c.outputs).every(([title,check])=>title==='Profile shares' || check.differences===0))
  report.complete = finalCases.every(c=>c.status==='model' && Object.values(c.outputs).every(check=>check.differences===0))
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
  for (const {id,lane,status,message,outputs} of report.cases)
    console.log(lane,id,status,message??Object.entries(outputs).filter(([,c])=>c.differences).map(([name,c])=>[name,c.differences]))
  if (!report.complete) process.exitCode=1
}
if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
