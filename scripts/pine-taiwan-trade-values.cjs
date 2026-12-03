// node --experimental-strip-types scripts/pine-taiwan-trade-values.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {record, totals} = require('./pine-taiwan-earnings.cjs')
const {tradeLedger,tradeFields,sameTradeField} = require('../web/scripts/pine-trade-ledger.mjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')

const manifest='pine-tv-taiwan-trade-values-20261128.json'
async function verified(ref) {
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes
}
async function nativeCSV(ref) {
  const csv=gunzipSync(await verified(ref))
  assert.equal(sha(csv),ref.csv_sha256)
  return csv
}

function compareLedger(fills,expected,bars,moneyFormat) {
  const checks={},indexes=new Map(bars.map((bar,i)=>[bar.time,i]))
  record(checks,'count',bars.at(-1).time,expected.length,fills.length)
  for(const [i,ref] of expected.entries()) {
    const fill=fills[i]
    const row=tradeFields(fill,indexes,bars.at(-1).time)
    for(const [field,value] of Object.entries(ref)) {
      record(checks,field,i+1,value,row[field],(actual,native)=>sameTradeField(field,native,actual,moneyFormat))
    }
  }
  return {checks,totals:totals(Object.values(checks))}
}

async function main() {
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const bytes=await input(manifest),spec=JSON.parse(bytes)
  const [market]=await siteMarkets(spec,spec.site)
  const report={manifest,manifest_sha256:sha(bytes),through:spec.through,site:spec.site,cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of spec.captures) {
      const source=(await verified(ref.source)).toString('utf8')
      const columns=ref.kind==='precision'?[...spec.columns,...spec.precisionColumns]:spec.columns
      const rows=parseChartExport(await nativeCSV(ref),columns,{allowExtra:true,includeVolume:false})
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
      assert.equal(market.bars.length,rows.length)
      for(const [i,{bar,values}] of rows.entries()) {
        const actual=market.bars[i]
        assert.ok(!actual.forming)
        for(const [key,value] of Object.entries({...bar,closeTime:values[0],volume:values[1]}))
          assert.equal(actual[key],value,key+' at '+bar.time)
        assert.equal(values[2],i)
      }
      const expected=tradeLedger(await nativeCSV(ref.trades))
      const result=await executeChart(page,source,market.bars,market,true,columns,[],[],'static',{},[],{fullDiagnostic:true})
      const sample={version:ref.version,kind:ref.kind,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,
        trades_sha256:ref.trades.csv_sha256,matchedInputBars:rows.length,status:result.status}
      if(result.status==='model') {
        const checks=Object.fromEntries(columns.map((name,i)=>{
          const points=result.plots[name]
          assert.equal(points?.length,rows.length,name+' plot length')
          return [name,compareChartSeries(points,rows,i,sameNumericValue)]
        }))
        Object.assign(sample,{checks,totals:totals(Object.values(checks)),ledger:compareLedger(result.fills,expected,market.bars),
          first:rows[0].values,last:rows.at(-1).values,fills:result.fills})
      }else sample.message=result.message
      report.cases.push(sample)
    }
    for(const ref of spec.diagnostics) {
      const source=(await verified(ref.source)).toString('utf8')
      const result=await executeChart(page,source,market.bars,market,true,[],[],[],'static',{},[],{fullDiagnostic:true})
      const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
      report.diagnostics.push({version:ref.version,field:ref.field,source_sha256:ref.source.sha256,expected,actual:result.message,
        status:result.status,prepared:result.prepared,matched:result.status==='diagnostic'&&result.prepared===false&&result.message===expected})
    }
  })
  const cases=new Set(report.cases.map(r=>r.kind+'/'+r.version))
  const diagnosticKeys=new Set(report.diagnostics.map(r=>r.version+'/'+r.field))
  report.passed=report.cases.length===8&&['gross','percent','fixed','precision'].every(kind=>
    [5,6].every(version=>cases.has(kind+'/'+version)))&&report.cases.every(r=>
    r.status==='model'&&r.matchedInputBars===300&&r.totals.compared===(r.kind==='precision'?18900:16500)&&
    r.totals.differences===0&&r.totals.missing===3428&&Object.values(r.checks).every(c=>c.maxError<=1e-12)&&
    r.ledger.totals.compared===82&&r.ledger.totals.differences===0)&&
    [1,2,3,4].every(version=>['strategy.opentrades.entry_price','strategy.opentrades.entry_time','strategy.closedtrades.exit_price']
      .every(field=>diagnosticKeys.has(version+'/'+field)))&&report.diagnostics.every(r=>r.matched)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({cases:report.cases.map(r=>[r.version,r.kind,r.totals,r.ledger?.totals,r.message]),diagnostics:report.diagnostics.filter(r=>!r.matched).map(r=>[r.version,r.field,r.actual])}))
  if(!report.passed)process.exitCode=1
}
module.exports={tradeLedger,compareLedger}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
