const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName='pine-tv-legacy-semantics-20261123.json'
const fixtureHash='5ff9c685d539d0181e96d8fdb6d1a289428beff3562587f3e47b3cba61f16782'
const inputHash='67406f49cfa278253af49e2c666cea3965708ce6e115fbc1067281bb1b68f60b'
const absoluteTolerance=1e-8
const relativeTolerance=64*Number.EPSILON
const sha=value=>createHash('sha256').update(value).digest('hex')
const equal=(a,b)=>a===b || (Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a-b)<=absoluteTolerance+relativeTolerance*Math.abs(b))

async function replayNativeLegacy(page) {
  const text=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),fixtureHash)
  const fixture=JSON.parse(text)
  const {symbol,timeframe,timezone,session,currency}=fixture.chart
  const market={symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker:'2330',prefix:'TWSE',
    type:'stock',timezone,currency,session:'0900-1330:23456',mintick:5,pointvalue:1}}
  const captures=[],references=new Map()
  for(const sample of fixture.captures){
    const {id,version,explicitVersion,source_sha256,chart_sha256,chartFile,plots}=sample
    const source=sample.sourceLines.join('\n')
    const raw=await readFile(path.join(replayInputs,chartFile))
    assert.equal(sha(source),source_sha256)
    assert.equal(sha(raw),chart_sha256)
    assert.equal(sha(JSON.stringify(raw.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(row=>row.split(',').slice(0,6)))),inputHash)
    const rows=parseChartExport(raw,plots)
    assert.equal(rows.length,fixture.bars)
    references.set(id,{rows,plots})
    const bars=rows.map(({bar})=>({...bar,closeTime:bar.time+16200000}))
    const run=await executeChart(page,source,bars,market,false,plots)
    const plotsExact=Object.keys(run.plots??{}).length===plots.length &&
      plots.every(name=>run.plots[name]?.length===rows.length)
    const checks=Object.fromEntries(plots.map((name,i)=>[name,compareChartSeries(run.plots?.[name],rows,i,equal)]))
    captures.push({id,version,explicitVersion,source_sha256,chart_sha256,chartFile:'testdata/'+chartFile,
      status:run.status,bars:rows.length,plotsExact,checks,...(run.message&&{message:run.message})})
  }
  const changedTernaries={}
  const early=references.get('v3'),later=references.get('v4')
  for(const name of ['sma_ternary','ema_ternary','sma_iff','ema_iff']){
    const before=early.plots.indexOf(name),after=later.plots.indexOf(name)
    changedTernaries[name]=later.rows.filter((row,i)=>!equal(row.values[after],early.rows[i].values[before])).length
  }
  const fields=captures.flatMap(c=>Object.values(c.checks))
  const sum=key=>fields.reduce((n,c)=>n+c[key],0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,inputs_sha256:inputHash,
    chart:fixture.chart,bars:fixture.bars,firstSession:fixture.firstSession,lastSession:fixture.lastSession,
    absoluteTolerance,relativeTolerance,comparisons:sum('compared'),differences:sum('differences'),missing:sum('missing'),
    changedTernaries,captures}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeLegacy(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    for(const run of result.captures){
      const differences=Object.entries(run.checks).filter(([,c])=>c.differences).map(([name,c])=>[name,c.differences,c.first])
      console.log(JSON.stringify({id:run.id,status:run.status,message:run.message,differences}))
    }
    console.log(JSON.stringify({comparisons:result.comparisons,differences:result.differences,changedTernaries:result.changedTernaries}))
    if(result.differences || result.captures.some(c=>c.status!=='model'||!c.plotsExact))process.exitCode=1
  })
}

module.exports={replayNativeLegacy}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
