// Replay the original Taiwan strategy sources and check both bar series and trade lists.
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {tradeLedger,compareLedger} = require('./pine-taiwan-trade-values.cjs')
const {plottedTradeAmounts,comparePlottedTradeAmounts} = require('../web/scripts/pine-trade-ledger.mjs')
const {compareChartSeries,executeChart,parseChartExport,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

// Track the tolerance comparison alongside strict equality of the exported
// numbers. A small residual still prevents exact bar-for-bar certification.
function sameChartValue(a,b) {
  return a===b || Number.isFinite(a)&&Number.isFinite(b) &&
    !(Number.isSafeInteger(a)&&Number.isSafeInteger(b)) && Math.abs(a-b)<=1e-10
}
async function checked(ref) {
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  if(!ref.csv_sha256)return bytes
  const csv=gunzipSync(bytes)
  assert.equal(sha(csv),ref.csv_sha256,ref.file)
  return csv
}

async function main() {
  const [preview,destination,fixture='pine-tv-taiwan-equity-extremes-20261128.json']=process.argv.slice(2)
  assert.ok(preview && destination)
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const [market]=await siteMarkets(spec,spec.site)
  const bars=market.bars
  const volume=spec.columns.indexOf(spec.volumeColumn??'Chart volume')
  const ordinal=spec.columns.indexOf(spec.indexColumn??'Chart index')
  assert.ok(volume>=0 && ordinal>=0)
  const report={fixture,fixture_sha256:sha(bytes),through:spec.through,site_sha256:spec.site.sha256,
    candles_sha256:sha(JSON.stringify(bars.map(b=>[b.time,b.closeTime,b.open,b.high,b.low,b.close,b.volume]))),cases:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of spec.captures){
      const columns=[...spec.columns,...(ref.additionalColumns??[])]
      const source=await checked(ref.source),rows=parseChartExport(await checked(ref.chart),columns,{allowExtra:true,includeVolume:false})
      const nativeTrades=tradeLedger(await checked(ref.trades))
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.chart.rows,ref.chart.first,ref.chart.last])
      assert.equal(nativeTrades.length,ref.trades.trades)
      assert.equal(bars.length,rows.length)
      for(const [i,{bar,values}] of rows.entries()){
        const site=bars[i]
        assert.ok(!site.forming)
        assert.deepEqual([site.time,site.closeTime,site.open,site.high,site.low,site.close,site.volume],
          [bar.time,values[0],bar.open,bar.high,bar.low,bar.close,values[volume]])
        assert.equal(values[ordinal],i)
      }
      const run=await executeChart(page,source.toString('utf8'),bars,market,true,columns,[],[],'static',{},[],
        {seriesTitles:true,fullDiagnostic:true})
      const c={kind:ref.kind,status:run.status,bars:bars.length,source_sha256:ref.source.sha256,
        csv_sha256:ref.chart.csv_sha256,trades_sha256:ref.trades.csv_sha256}
      report.cases.push(c)
      if(run.status!=='model'){c.diagnostic=run.message;continue}
      assert.deepEqual(run.seriesTitles,columns)
      c.outputs={}
      for(const [i,name] of columns.entries()){
        const points=run.plots[name]
        assert.equal(points.length,rows.length)
        const exact=compareChartSeries(points,rows,i,(actual,expected)=>actual===expected)
        c.outputs[name]={...compareChartSeries(points,rows,i,sameChartValue),exactDifferences:exact.differences,
          ...(exact.first && {firstExactDifference:exact.first}),
          replay_sha256:sha(JSON.stringify(points.map(p=>[p.time,p.value]))),values:points.map(p=>p.value)}
      }
      c.totals=totals(Object.values(c.outputs))
      c.exactPlotDifferences=Object.values(c.outputs).reduce((count,s)=>count+s.exactDifferences,0)
      c.ledger=compareLedger(run.fills,nativeTrades,bars,ref.trades.moneyFormat)
      if(columns.includes('Previous profit')){
        const expected=plottedTradeAmounts(columns,rows.map(row=>row.values))
        c.tradeAmounts=comparePlottedTradeAmounts(run.fills,expected)
      }
      c.fills=run.fills
    }
  })
  report.withinTolerance=report.cases.every(c=>c.status==='model' && c.totals.differences===0 && c.ledger.totals.differences===0)
  if(report.cases.every(c=>c.status==='model'))
    report.exactPlotDifferences=report.cases.reduce((count,c)=>count+c.exactPlotDifferences,0)
  report.complete=report.withinTolerance && report.exactPlotDifferences===0 && report.cases.every(c=>!c.tradeAmounts?.differences)
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
  for(const c of report.cases)console.log(c.kind,c.diagnostic??{
    chart:c.totals,exactPlotDifferences:c.exactPlotDifferences,ledger:c.ledger.totals,...c.tradeAmounts && {tradeAmounts:c.tradeAmounts}
  })
  if(!report.complete)process.exitCode=1
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
