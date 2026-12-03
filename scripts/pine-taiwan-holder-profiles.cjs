// node --experimental-strip-types scripts/pine-taiwan-holder-profiles.cjs <preview> <report>
const assert = require('node:assert/strict')
const {readFile,writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {matchInputs} = require('./pine-taiwan-issuer-equity.cjs')
const {compareChartSeries,executeChart,parseChartExport,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture='pine-tv-taiwan-holder-profiles-20261128.json'
const earlier='pine-tv-taiwan-issuer-equity-20261128.json'
async function checked(ref) {
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes
}

async function main() {
  const [preview,destination]=process.argv.slice(2)
  const raw=await input(fixture), spec=JSON.parse(raw), priorRaw=await input(earlier), prior=JSON.parse(priorRaw)
  const reports=await readFile(spec.disclosures.file)
  assert.equal(sha(reports),spec.disclosures.sha256)
  await checked(spec.records)
  const old=prior.captures.find(c=>c.version===6)
  const cases=[...spec.captures.map(c=>({...c,source:spec.source,columns:spec.columns,requests:spec.requests,program:'shareholders'})),
    {...old,program:'issuer',chart:prior.chart,columns:prior.columns,requests:prior.requests}]
  const report={fixture,fixture_sha256:sha(raw),prior_sha256:sha(priorRaw),cutoff:spec.through,
    disclosures_sha256:sha(reports),records_sha256:spec.records.sha256,cases:[]}
  await withPineBrowser(preview,async (page,hash)=>{
    report.runtime_sha256=hash
    for (const lane of ['before','after']) {
      for (const ref of cases) {
        const contexts=[{label:'Chart',symbol:ref.chart,timeframe:spec.timeframe},...ref.requests]
        const feeds=await siteMarkets(spec,spec[lane],undefined,contexts), chart=feeds[0]
        const source=await checked(ref.source), csv=gunzipSync(await checked(ref))
        assert.equal(sha(csv),ref.csv_sha256)
        const rows=parseChartExport(csv,ref.columns,{includeVolume:false,allowExtra:true})
        assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
        const inputs=matchInputs(rows,ref.columns,contexts,feeds)
        const run=await executeChart(page,source.toString('utf8'),chart.bars,chart,false,ref.columns,feeds,[],'static',{},[],
          {seriesTitles:true,fullDiagnostic:true})
        const result={lane,program:ref.program,chart:ref.chart,site_sha256:spec[lane].sha256,
          csv_sha256:ref.csv_sha256,source_sha256:ref.source.sha256,rows:rows.length,status:run.status,inputs}
        report.cases.push(result)
        if(run.status!=='model'){result.message=run.message;continue}
        assert.deepEqual(run.seriesTitles,ref.columns)
        result.outputs={}
        for(const [index,title] of ref.columns.entries()){
          const points=run.plots[title].filter(p=>p.time>=ref.first&&p.time<=ref.last)
          assert.equal(points.length,rows.length,title)
          const label=title.split(' ')[0]
          const excluded=new Set([...inputs.Chart.mismatches,...inputs[label].mismatches].map(m=>m.time))
          const eligible=rows.filter(row=>!excluded.has(row.bar.time)), replay=points.filter(p=>!excluded.has(p.time))
          result.outputs[title]={all:compareChartSeries(points,rows,index,(a,b)=>a===b),
            sameCandles:compareChartSeries(replay,eligible,index,(a,b)=>a===b),
            replay_sha256:sha(JSON.stringify(replay.map(({time,value})=>[time,value])))}
        }
      }
    }
  })
  report.complete=report.cases.filter(c=>c.lane==='after').every(c=>c.status==='model' &&
    Object.values(c.inputs).every(s=>s.mismatches.length===0) && Object.values(c.outputs).every(s=>s.all.differences===0))
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
  for(const c of report.cases)console.log(c.lane,c.program,c.chart,c.status,
    c.message??Object.entries(c.outputs).filter(([key])=>key.endsWith(' holders')).map(([title,s])=>[title,s.sameCandles.differences]),
    Object.entries(c.inputs).map(([key,input])=>[key,input.mismatches.length]).filter(([,n])=>n))
  if(!report.complete)process.exitCode=1
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
