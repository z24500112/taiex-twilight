// node --experimental-strip-types scripts/pine-taiwan-trade-records.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,sha}=require('./pine-taiwan-price-sources.cjs')
const {siteMarkets}=require('./pine-taiwan-exchange-volume.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {parseTrades,localTradeTime}=require('./pine-taiwan-legacy-stop-limit.cjs')
const {withPineBrowser,executeChart,parseChartExport,compareChartSeries}=require('../web/tests/browser/pine-test-browser.cjs')

const manifest='pine-tv-taiwan-trade-records-20261127.json'
async function read(ref){
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes
}
async function csv(ref){
  const raw=gunzipSync(await read(ref))
  assert.equal(sha(raw),ref.csv_sha256)
  return raw
}

function compareTrades(actual,expected,bars){
  const indexes=new Map(bars.map((b,i)=>[b.time,i]))
  const checks={}
  record(checks,'count',bars.at(-1).time,expected.length,actual.length)
  for(const [i,ref] of expected.entries()){
    const trade=actual[i]
    // TradingView calls these two CSV fields Signal. A script can read the
    // underlying order ids independently, which we compare in the chart plots.
    const {entryId:entrySignal,exitId:exitSignal,...native}=ref
    const expectedFields={...native,entrySignal,...(!ref.open&&{exitSignal})}
    const item={side:trade?.side,open:trade?.open,qty:trade?.qty,pnl:trade?.pnl,commission:trade?.commission,
      entrySignal:trade?.entry?.comment||trade?.entry?.id,exitSignal:trade?.exit?.comment||trade?.exit?.id,
      entryDate:localTradeTime(trade?.entry?.time),exitDate:localTradeTime(trade?.exit?.time),
      entryPrice:trade?.entry?.price,exitPrice:trade?.exit?.price,
      duration:indexes.get(trade?.open?bars.at(-1).time:trade?.exit?.time)-indexes.get(trade?.entry?.time)}
    for(const [field,value] of Object.entries(expectedFields))
      record(checks,field,i+1,value,item[field],(a,b)=>a===b)
  }
  return {checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const bytes=await input(manifest),spec=JSON.parse(bytes)
  assert.deepEqual(spec.diagnostics.map(ref=>[ref.version,ref.field]),[1,2,3,4].map(v=>[v,'strategy.closedtrades.exit_comment']))
  const [market]=await siteMarkets(spec,spec.site)
  const report={manifest,manifest_sha256:sha(bytes),site:spec.site,through:spec.through,cases:[],diagnostics:[]}
  await withPineBrowser(preview,async (page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of spec.captures){
      const source=(await read(ref.source)).toString('utf8')
      const rows=parseChartExport(await csv(ref),spec.columns,{includeVolume:false,allowExtra:true})
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
      assert.equal(market.bars.length,rows.length)
      for(const [i,{bar,values}] of rows.entries()){
        assert.ok(!market.bars[i].forming,'Expected a closed bar at '+bar.time)
        for(const [key,v] of Object.entries({...bar,closeTime:values[0],volume:values[1]}))assert.equal(market.bars[i][key],v,key+' at '+bar.time)
        assert.equal(values[2],i)
        for(const [j,title] of spec.columns.entries())if(/_(?:id|comment)$| note$/.test(title))
          assert.ok(Number.isInteger(values[j])&&values[j]>=-1&&values[j]<spec.tagNames.length,'Unknown native tag: '+title)
      }
      const expected=parseTrades(await csv(ref.trades),'day',true)
      const run=await executeChart(page,source,market.bars,market,true,spec.columns,[],[],'static',{},[],{fullDiagnostic:true})
      const sample={kind:ref.kind,version:ref.version,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,tradeCsv_sha256:ref.trades.csv_sha256,
        matchedInputBars:rows.length,status:run.status}
      if(run.status==='model'){
        const checks=Object.fromEntries(spec.columns.map((title,i)=>[title,compareChartSeries(run.plots[title],rows,i,(a,b)=>a===b)]))
        Object.assign(sample,{checks,totals:totals(Object.values(checks)),ledger:compareTrades(run.fills,expected,market.bars),
          fills:run.fills,first:rows[0].values,last:rows.at(-1).values})
      }else sample.message=run.message
      report.cases.push(sample)
    }
    for(const ref of spec.diagnostics){
      const source=(await read(ref.source)).toString('utf8')
      const run=await executeChart(page,source,market.bars,market,true,[],[],[],'static',{},[],{fullDiagnostic:true})
      const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
      report.diagnostics.push({version:ref.version,field:ref.field,source_sha256:ref.source.sha256,expected,
        actual:run.message,status:run.status,prepared:run.prepared,matched:run.status==='diagnostic'&&!run.prepared&&run.message===expected})
    }
  })
  assert.deepEqual(report.cases.map(c=>[c.kind,c.version]),
    ['standard','empty','trailing'].flatMap(kind=>[5,6].map(version=>[kind,version])))
  report.passed=report.cases.every(c=>c.status==='model'&&c.totals.compared===8400&&c.totals.differences===0&&
    c.ledger.totals.compared===70&&c.ledger.totals.differences===0)&&
    report.diagnostics.length===4&&report.diagnostics.every(c=>c.matched)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({cases:report.cases.map(c=>[c.kind,c.version,c.totals,c.ledger?.totals,c.message]),diagnostics:report.diagnostics.map(c=>[c.version,c.field,c.matched])}))
  if(!report.passed)process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
