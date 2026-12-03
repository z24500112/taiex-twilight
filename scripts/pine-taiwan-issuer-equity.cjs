// Replay the original scripts with the dated stock API inputs, including the weekly request.
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {compareChartSeries, executeChart, parseChartExport, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-issuer-equity-20261128.json'
const candle = ['time','closeTime','open','high','low','close','volume']
const nativeNames = ['start','end','open','high','low','close','volume']
const equal = (a,b) => a === b

async function checked(ref) {
  const raw = await input(ref.file)
  assert.equal(sha(raw),ref.sha256,ref.file)
  return raw
}

// A higher-timeframe gaps_on cell can be empty between two published values.
// Check those deliveries against the full script output as well as checking
// the real weekly candle behind every nonempty result.
function matchInputs(rows, columns, contexts, markets) {
  const comparison = {}
  for (const [index,context] of contexts.entries()) {
    const bars = new Map(markets[index].bars.map(bar=>[bar.time,bar]))
    const checks = {compared:0, gaps:0, mismatches:[]}
    for (const row of rows) {
      const read = name => row.values[columns.indexOf(context.label+' '+name)]
      const expected = index === 0
        ? {...row.bar,closeTime:read('end'),volume:read('volume')}
        : Object.fromEntries(candle.map((name,j)=>[name,read(nativeNames[j])]))
      if (expected.time === null) {
        assert.ok(context.timeframe==='1W' && candle.every(key=>expected[key]===null))
        checks.gaps++
        continue
      }
      checks.compared++
      const actual = bars.get(expected.time)
      const fields = candle.filter(key=>expected[key]!==actual?.[key])
      if (fields.length) checks.mismatches.push({time:row.bar.time,sourceTime:expected.time,
        fields:Object.fromEntries(fields.map(key=>[key,{native:expected[key],site:actual?.[key]??null}]))})
    }
    comparison[context.label] = checks
  }
  return comparison
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const contexts = [{label:'Chart',symbol:spec.chart,timeframe:spec.timeframe},...spec.requests]
  const markets = await siteMarkets(spec,spec.site,undefined,contexts)
  const columns = spec.columns
  const report = {fixture,fixture_sha256:sha(bytes),site:spec.site,through:spec.through,cases:[]}
  const chart = markets[0]
  await withPineBrowser(preview,async (page,hash) => {
    report.runtime_sha256 = hash
    const active = spec.captures.filter(ref=>ref.version===6)
    assert.equal(active.length,1,'expected the original v6 export')
    for (const ref of active) {
      const source = await checked(ref.source), csv = gunzipSync(await checked(ref))
      assert.equal(sha(csv),ref.csv_sha256)
      const rows = parseChartExport(csv,columns,{includeVolume:false,allowExtra:true})
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
      const inputs = matchInputs(rows,columns,contexts,markets)
      const run = await executeChart(page,source.toString('utf8'),chart.bars,chart,false,columns,markets,[],'static',{},[],
        {reads:true,fullDiagnostic:true})
      const result = {version:ref.version,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,
        rows:rows.length,status:run.status,inputs}
      report.cases.push(result)
      if (run.status!=='model') {
        result.message = run.message
        result.diagnostic = run.diagnostic
        continue
      }
      result.reads = run.reads
      result.outputs = {}
      for (const [i,name] of columns.entries()) {
        const points = run.plots[name]?.filter(p=>p.time>=ref.first)
        assert.equal(points?.length,rows.length,name)
        const label = name.split(' ')[0]
        const excluded = new Set([...inputs.Chart.mismatches,...inputs[label].mismatches].map(entry=>entry.time))
        const eligible = rows.filter(row=>!excluded.has(row.bar.time))
        result.outputs[name] = {all:compareChartSeries(points,rows,i,equal),
          sameCandles:compareChartSeries(points.filter(p=>!excluded.has(p.time)),eligible,i,equal),
          closing:{native:rows.at(-1).values[i],site:points.at(-1).value}}
      }
    }
  })
  report.complete = report.cases.every(result => result.status==='model' &&
    Object.values(result.inputs).every(check=>check.mismatches.length===0) &&
    Object.values(result.outputs).every(check=>check.all.differences===0))
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  console.log(report.cases.map(({version,status,message,inputs,outputs})=>({version,status,message,
    inputDifferences:Object.fromEntries(Object.entries(inputs).map(([name,test])=>[name,test.mismatches.length])),
    outputDifferences:outputs && Object.values(outputs).reduce((n,c)=>n+c.sameCandles.differences,0)})))
  if (!report.complete) process.exitCode=1
}

if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={matchInputs}
