const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-monthly-start-20261123.json'
const fixtureHash = '1d0dd2fe0e1d3ccda066efdba29e396d477adbc37a11c3df5146426eb30f8166'
const absoluteTolerance = 1e-9
const relativeTolerance = 64 * Number.EPSILON
const sha = value => createHash('sha256').update(value).digest('hex')
const equal = (a,b) => a === b || (Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a-b) <= absoluteTolerance + relativeTolerance*Math.abs(b))

async function replayNativeMonthly(page) {
  const fixtureText = (await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(fixtureText),fixtureHash)
  const fixture = JSON.parse(fixtureText)
  const {symbol,timeframe,timezone,session,currency} = fixture.chart
  const market = {symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker:'2330',prefix:'TWSE_DLY',
    type:'stock',timezone,currency,session:'0900-1330:23456',mintick:5,pointvalue:1}}
  const captures = []
  let bars
  for (const sample of fixture.captures) {
    const {version,source_sha256,chart_sha256,chartFile,plots} = sample
    const source = sample.sourceLines.join('\n')
    const raw = await readFile(path.join(replayInputs,chartFile))
    assert.equal(sha(source),source_sha256)
    assert.equal(sha(raw),chart_sha256)
    const rows = parseChartExport(raw,plots)
    assert.equal(rows.length,fixture.bars)
    const inputs = raw.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(row=>row.split(',').slice(0,6))
    assert.equal(sha(JSON.stringify(inputs)),fixture.inputs_sha256)
    assert.equal(rows[0].bar.time,fixture.firstBar)
    assert.equal(rows.at(-1).bar.time,fixture.lastBar)
    assert.ok(rows.every(({bar,values},i)=>values[0]===i+1 && values[1]===bar.time))
    bars ??= rows.map(({bar})=>bar)
    const run = await executeChart(page,source,bars,market,false,plots)
    const plotsExact = Object.keys(run.plots??{}).length === plots.length &&
      plots.every(name=>run.plots[name]?.length===rows.length)
    const checks = Object.fromEntries(plots.map((name,i)=>[name,compareChartSeries(run.plots?.[name],rows,i,equal)]))
    captures.push({version,source_sha256,chart_sha256,chartFile:'testdata/'+chartFile,status:run.status,
      bars:rows.length,plotsExact,checks,...(run.message&&{message:run.message})})
  }
  const diagnostics = []
  for (const sample of fixture.diagnostics) {
    const {id,version,source_sha256,stage,message:nativeMessage} = sample
    const source = sample.sourceLines.join('\n')
    assert.equal(sha(source),source_sha256)
    const {status,prepared,rendered,message} = await executeChart(page,source,bars,market)
    const phaseMatches = status==='diagnostic' && !rendered && prepared===(stage==='runtime')
    const rule = id.startsWith('series-highest-') ? /highest\(\) requires a simple int length/
      : stage==='compile' ? /offset\(\) requires a simple int offset/
      : /offset\(\) requires a positive integer at bar 0 \(received 0\)/
    const ruleMatches = rule.test(message??'')
    diagnostics.push({id,version,source_sha256,stage,nativeMessage,status,prepared,rendered,message,
      matched:phaseMatches&&ruleMatches})
  }
  const checks = captures.flatMap(c=>Object.values(c.checks))
  const total = key => checks.reduce((n,c)=>n+c[key],0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    inputs_sha256:fixture.inputs_sha256,chart:fixture.chart,bars:fixture.bars,firstBar:fixture.firstBar,lastBar:fixture.lastBar,
    absoluteTolerance,relativeTolerance,comparisons:total('compared'),missing:total('missing'),
    differences:total('differences'),captures,diagnostics}
}

async function main() {
  const [dist,output] = process.argv.slice(2)
  if (!output) throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeMonthly(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    for (const run of result.captures) {
      const differences=Object.entries(run.checks).filter(([,c])=>c.differences).map(([name,c])=>[name,c.differences,c.first])
      console.log(JSON.stringify({version:run.version,status:run.status,message:run.message,differences}))
    }
    for (const d of result.diagnostics) console.log(JSON.stringify(d))
    console.log(JSON.stringify({comparisons:result.comparisons,differences:result.differences,missing:result.missing}))
    if(result.differences || result.captures.some(c=>c.status!=='model'||!c.plotsExact) ||
       result.diagnostics.some(d=>!d.matched))process.exitCode=1
  })
}

module.exports = {replayNativeMonthly}
if (require.main === module) main().catch(error=>{console.error(error);process.exitCode=1})
