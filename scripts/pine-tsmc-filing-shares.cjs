// node --experimental-strip-types scripts/pine-tsmc-filing-shares.cjs <preview> <--captured|Go test log|--previous> <report>
const assert = require('node:assert/strict')
const {readFile, writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs} = require('./pine-taiwan-replay.cjs')
const {readCapture, replayComponents} = require('./pine-taiwan-ttm.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')
const path = require('node:path')

async function checked(ref) {
  const bytes = await input(ref.file)
  assert.equal(sha(bytes), ref.sha256, ref.file)
  return bytes
}

const series = [
  ['BASIC_SHARES_OUTSTANDING','FQ','shares','basicShares'],
  ['DILUTED_SHARES_OUTSTANDING','FQ','shares','dilutedShares'],
  ['EARNINGS_PER_SHARE_DILUTED','FQ','TWD/share','tDFQ'],
  ['DILUTED_SHARES_OUTSTANDING','FY','shares','dilutedSharesFY'],
  ['NET_INCOME','FQ','TWD','income'],
]
const manifest = 'pine-tv-tsmc-filing-shares-20261127.json'

async function nativeRows(ref,columns) {
  const csv=gunzipSync(await checked(ref))
  assert.equal(sha(csv),ref.csv_sha256)
  const rows=parseChartExport(csv,columns,{includeVolume:false,allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
  return rows
}

async function loadMarket(spec) {
  const warmup=spec.warmup
  const snapshot=JSON.parse(gunzipSync(await checked(warmup.site)))
  const siteDay=snapshot.prices.find(row=>row.date===warmup.date)
  assert.ok(siteDay && siteDay.volume_basis==='twse_non_block')
  assert.equal(siteDay.non_block_volume,siteDay.source_volume-siteDay.block_shares)
  const [market]=await siteMarkets(spec,spec.site,{chart:spec.symbols[0],warmup:[siteDay]})
  const earlier=parseChartExport(gunzipSync(await checked(warmup.native)),[],{allowExtra:true})
  const index=earlier.findIndex(row=>row.bar.time===market.bars[0].time)
  assert.ok(index>=0)
  for (const [field,value] of Object.entries(earlier[index].bar)) assert.equal(market.bars[0][field],value,field)
  assert.equal(earlier[index+1].bar.time,market.bars[1].time)
  return market
}

function plotChecks(run,rows,names) {
  return Object.fromEntries(names.map((name,i)=>{
    const points=run.plots[name].filter(p=>p.time>=rows[0].bar.time)
    assert.equal(points.length,rows.length,name)
    return [name,compareChartSeries(points,rows,i,(a,b)=>a===b)]
  }))
}

async function compareHistory(page,ref,market,events) {
  const names=ref.columns
  assert.equal(names.at(-1),'history index')
  const source=(await checked(ref.source)).toString('utf8')
  const rows=await nativeRows(ref,names)
  const run=await executeChart(page,source,market.bars,market,false,names,[market],events)
  assert.equal(run.status,'model',run.message)
  const checks=plotChecks(run,rows,names)
  const firstIndex=rows[0].values.at(-1)
  const siteIndex=run.plots[names.at(-1)].find(p=>p.time===ref.first).value
  // The default TradingView chart starts years before the site's matched
  // window. Record the absolute index and compare only within-window changes.
  const relativeIndex=compareChartSeries(run.plots[names.at(-1)].filter(p=>p.time>=ref.first),
    rows,names.length-1,(a,b)=>a-siteIndex===b-firstIndex)
  const indexScope=ref.id==='history'?'relative only: earlier TradingView price history exceeds the matched site window':'absolute'
  return {id:ref.id,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,rows:rows.length,
    firstIndex,siteIndex,indexScope,checks,relativeIndex,first:rows[0].values}
}

async function replayPriorCharts(page,spec,points,inputDates) {
  const fixture=JSON.parse(await checked(spec.previousNative))
  const chartInputs=JSON.parse(gunzipSync(await checked(spec.previousChartInputs)))
  const {createPineFeed}=await import('../web/src/pine-feed.ts')
  const cases=[]
  for (const ref of fixture.captures) {
    const sample=await readCapture(ref,fixture.columns)
    const {feed,calendars}=await siteFeedFromInputs(async name=>{
      assert.equal(typeof chartInputs.files[name],'string',name)
      return chartInputs.files[name]
    },ref,createPineFeed,chartInputs.cutoff)
    try {
      const bars=await feed.loadRange({symbol:ref.symbol,timeframe:ref.timeframe},{})
      cases.push(await replayComponents(page,sample,bars.filter(b=>b.time<=ref.last),fixture,points,calendars))
    } finally {feed.destroy()}
  }
  return {priceCutoff:chartInputs.cutoff,financialInputs:inputDates,cases,
    matched:totals(cases.flatMap(c=>Object.values(c.matched))),
    differentInputs:totals(cases.flatMap(c=>Object.values(c.differentInputs)))}
}

async function main() {
  const [preview, receipt, output] = process.argv.slice(2)
  assert.ok(preview && receipt && output)
  const bytes = await input(manifest), spec = JSON.parse(bytes)
  const previous = JSON.parse(await checked(spec.previousInputs))
  const market = await loadMarket(spec)
  const report = {manifest, manifest_sha256:sha(bytes), through:spec.through, cases:[], diagnostics:[]}
  report.financialCutoff=receipt==='--previous'?previous.as_of:spec.through
  const points = new Map()
  const api=JSON.parse(await checked(spec.api))
  await checked(spec.statementInputs)
  assert.equal(sha(await readFile(path.join(__dirname,'../internal/httpapi',spec.basis.file))),spec.basis.sha256)
  assert.deepEqual(api.statement,spec.statementInputs)
  assert.deepEqual(api.basis,spec.basis)
  assert.equal(api.cutoff,spec.through)
  assert.equal(api.symbol,market.symbol)
  assert.deepEqual(api.series.map(({field,period,unit})=>[field,period,unit]),series.map(s=>s.slice(0,3)))
  if (receipt === '--previous') {
    for (const [field,period,,key] of series) points.set(field+'/'+period,previous.points[key])
    report.source = spec.previousInputs
  } else {
    if (receipt!=='--captured') {
      const bytes=await readFile(receipt)
      const log=bytes.toString(bytes[0]===0xff&&bytes[1]===0xfe?'utf16le':'utf8')
      assert.match(log,/--- PASS: TestPineTSMCFiscalPeriods\/DilutedShareBasis \(/)
      assert.ok(log.includes('PINE_TSMC_SHARE_INPUT '+spec.statementInputs.sha256))
      assert.ok(log.includes('PINE_TSMC_SHARE_BASIS '+spec.basis.sha256))
      const actual=Array.from(log.matchAll(/PINE_TSMC_SHARE_API (\w+) (\w+) ([\w/]+) (\[[^\r\n]*\])/g),
        ([,field,period,unit,raw])=>({field,period,unit,items:JSON.parse(raw)}))
      assert.deepEqual(actual,api.series)
    }
    for(const {field,period,items} of api.series)points.set(field+'/'+period,items)
    report.source = spec.api
  }
  const events = series.map(([field,period,unit]) => {
    const items = points.get(field+'/'+period)
    assert.ok(items.length && items.every((p,i)=>Number.isFinite(p.value) && p.time>(items[i-1]?.time??0)))
    return {kind:'financial',ticker:market.symbol,field,period,dataset:{unit,items}}
  })
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    for (const ref of spec.diagnostics) {
      const source = (await checked(ref.source)).toString('utf8')
      const run = await executeChart(page,source,market.bars,market,false,[],[market],events,'static',{},[],{fullDiagnostic:true})
      const expected = '第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
      report.diagnostics.push({version:ref.version,expected,actual:run.message,status:run.status,prepared:run.prepared,
        matched:run.status==='diagnostic' && !run.prepared && run.message===expected})
    }
    for (const ref of spec.captures) {
      const source = (await checked(ref.source)).toString('utf8')
      const rows = await nativeRows(ref,spec.columns)
      assert.equal(rows.length+1,market.bars.length)
      for (const [i,{bar,values}] of rows.entries()) {
        const expected={...bar,volume:values.at(-2),closeTime:values.at(-1)}
        for (const [key,value] of Object.entries(expected)) assert.equal(market.bars[i+1][key],value,key+' at '+bar.time)
      }
      const run = await executeChart(page,source,market.bars,market,false,spec.columns,[market],events)
      if (run.status!=='model') {
        report.cases.push({version:ref.version,status:run.status,message:run.message})
        continue
      }
      const checks = plotChecks(run,rows,spec.columns)
      report.cases.push({version:ref.version,matchedInputBars:rows.length,warmup:market.bars[0].time,csv_sha256:ref.csv_sha256,checks,
        totals:totals(Object.values(checks)),last:rows.at(-1).values})
    }
    report.historyControls=[]
    for(const ref of spec.historyControls)report.historyControls.push(await compareHistory(page,ref,market,events))
    const historical={...previous.points}
    for (const [field,period,,key] of series)historical[key]=points.get(field+'/'+period)
    report.archivedCharts=await replayPriorCharts(page,spec,historical,{
      checkedFields:{asOf:report.financialCutoff,fields:series.map(([field,period])=>field+'/'+period)},
      otherFields:{asOf:previous.as_of,source:spec.previousInputs},
    })
  })
  report.passed = report.cases.length===3 && report.diagnostics.length===3 && report.diagnostics.every(d=>d.matched) &&
    report.cases.every(r => r.totals?.compared===3000 && r.totals.differences===0) &&
    report.historyControls.every(c=>c.relativeIndex.differences===0&&Object.entries(c.checks)
      .every(([name,check])=>(c.id==='history'&&name==='history index')||check.differences===0)) &&
    report.archivedCharts.cases.every(c=>c.status==='model')&&report.archivedCharts.matched.compared===1196&&
    report.archivedCharts.matched.differences===0&&report.archivedCharts.differentInputs.compared===0
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({cases:report.cases.map(c=>[c.version,c.totals??c.message]),diagnostics:report.diagnostics}))
  if (!report.passed) process.exitCode=1
}
main().catch(error=>{console.error(error); process.exitCode=1})
