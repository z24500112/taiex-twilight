// node --experimental-strip-types web/tests/browser/pine-taiwan-account-currency.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,verified,sha,siteMarkets}=require('./pine-taiwan-market.cjs')
const {withPineBrowser,executeChart,parseChartExport,compareChartSeries}=require('./pine-test-browser.cjs')
const {tradeLedger,tradeFields}=require('../../scripts/pine-trade-ledger.mjs')

const manifest='pine-tv-taiwan-account-currency-20261128.json'
async function csv(ref){
  const packed=await input(ref.file)
  assert.equal(sha(packed),ref.packed_sha256)
  const raw=gunzipSync(packed)
  assert.equal(sha(raw),ref.csv_sha256)
  return raw
}

function checkTrades(actual,expected,bars){
  assert.ok(Array.isArray(actual))
  const index=new Map(bars.map((b,i)=>[b.time,i]))
  const fields=new Set(expected.flatMap(Object.keys))
  const checks=Object.fromEntries([...fields].map(key=>[key,{compared:0,differences:0}]))
  const money=['pnl','commission','maxRunup','maxDrawdown']
  for(const [i,ref] of expected.entries()){
    const observed=tradeFields(actual[i],index,bars.at(-1).time)
    for(const field of money)if(Number.isFinite(observed[field]))observed[field]=Number(observed[field].toFixed(2))
    for(const [field,value] of Object.entries(ref)){
      const c=checks[field]
      c.compared++
      if(value===observed[field])continue
      c.differences++
      c.first??={trade:i+1,expected:value,actual:observed[field]??null}
    }
  }
  return {expected:expected.length,actual:actual.length,checks}
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview && out)
  const bytes=await input(manifest),spec=JSON.parse(bytes)
  const [market]=await siteMarkets(spec,spec.site,undefined,[{symbol:spec.chart,timeframe:spec.timeframe}])
  const siteRates=JSON.parse(await verified(spec.siteRates))
  assert.equal(siteRates.through,spec.through)
  const unavailable=siteRates.pairs.map(({base,quote,registered})=>{
    assert.equal(registered,0)
    return {kind:'currency_rate',ticker:base,field:quote,error:{status:422,message:'本站尚無對應的總經或匯率資料集'}}
  })
  const invalid=['TWD','NONE'].map(ticker=>({kind:'currency_rate',ticker,field:ticker==='TWD'?'NONE':'TWD',
    error:{status:404,message:'無效的 Pine 幣別代碼'}}))
  const captured=new Map()
  for(const c of spec.captures){
    const rows=parseChartExport(await csv(c.data),['Plot',...c.columns],{includeVolume:false})
      .map(({bar,values})=>{assert.equal(values[0],null);return {bar,values:values.slice(1)}})
    const bars=market.bars.slice(-rows.length)
    assert.equal(rows.length,c.data.rows)
    assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[c.first,c.last])
    assert.ok(rows.every(({bar,values},i)=>values[2]===i && Object.entries({...bar,closeTime:values[0],volume:values[1]}).every(([k,v])=>bars[i][k]===v)))
    const trades=c.trades && tradeLedger(await csv(c.trades),c.currency)
    if(c.previousTradeExport){
      const stale=c.id==='twd-close'?'usd-open':'usd-close'
      assert.deepEqual(await csv(c.previousTradeExport),await csv(spec.captures.find(v=>v.id===stale).trades))
    }
    captured.set(c.id,{rows,bars,trades})
  }
  const ref=spec.captures.find(c=>c.id==='fx-reference'),fx=captured.get(ref.id)
  const history=spec.extendedRates
  await verified(history.source)
  const historicalRows=parseChartExport(await csv(history.data),['Plot',...ref.columns],{includeVolume:false})
    .map(({bar,values},i)=>{
      const short=fx.rows[i]
      assert.deepEqual(bar,short.bar)
      assert.deepEqual(values.slice(1,3),short.values.slice(0,2))
      assert.equal(values[3],history.firstExportedIndex+i)
      for(const [j,value] of short.values.slice(3).entries())if(value!==null)assert.equal(values[4+j],value)
      return {bar,values:values.slice(1)}
    })
  function rateInputs(rows){
    return [['TWD','USD','TWD to USD'],['USD','TWD','USD to TWD']].map(([ticker,field,title])=>{
      const column=ref.columns.indexOf(title)
      const items=rows.flatMap(({bar,values})=>values[column]===null?[]:[{time:bar.time,value:values[column]}])
      return {kind:'currency_rate',ticker,field,dataset:{unit:field+'/'+ticker,items}}
    })
  }
  const rates=rateInputs(fx.rows), extendedRates=rateInputs(historicalRows)
  const report={fixture:manifest,fixture_sha256:sha(bytes),site:spec.site,siteRates:spec.siteRates,
    rateReference:ref.data.csv_sha256,extendedRateReference:history.data.csv_sha256,cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of spec.captures){
      const {rows,bars,trades}=captured.get(c.id),source=(await verified(c.source)).toString('utf8')
      const brokerOnly=c.id==='usd-contract'||c.id==='usd-percent'
      const usesFX=c.currency==='USD'||c===ref
      const lanes=usesFX?(brokerOnly?['native-rates','site']:['native-rates','common-history','site']):['site']
      for(const lane of lanes){
        // Replay the independently captured effective rates and also give the
        // explicit requests the same long history used by fee-only strategies.
        const longHistory=brokerOnly||lane==='common-history'
        const events=[...(lane==='site'?unavailable:longHistory?extendedRates:rates),...invalid]
        const run=await executeChart(page,source,bars,market,!!trades,c.columns,[],events,'static',{},[],{fullDiagnostic:true,seriesTitles:true,reads:true})
        const result={id:c.id,lane,source_sha256:c.source.sha256,csv_sha256:c.data.csv_sha256,status:run.status}
        if(lane!=='site')result.rate_sha256=longHistory?history.data.csv_sha256:ref.data.csv_sha256
        if(run.status==='model'){
          assert.deepEqual(run.seriesTitles,c.columns)
          result.outputs=Object.fromEntries(c.columns.map((key,i)=>{
            const points=run.plots[key]
            assert.equal(points.length,rows.length)
            return [key,{...compareChartSeries(points,rows,i,(a,b)=>a===b),replay_sha256:sha(JSON.stringify(points.map(p=>[p.time,p.value])))}]
          }))
          if(trades)result.trades=checkTrades(run.fills,trades,bars)
        } else result.diagnostic=run.message
        result.reads=run.reads
        report.cases.push(result)
      }
    }
    for(const d of spec.diagnostics){
      const source=(await verified(d.source)).toString('utf8')
      const events=[...rates,...invalid]
      const run=await executeChart(page,source,fx.bars,market,false,[],[],events,'static',{},[],{fullDiagnostic:true,reads:true})
      report.diagnostics.push({id:d.id,source_sha256:d.source.sha256,expected:d.message,status:run.status,actual:run.message??null,
        matched:run.status==='diagnostic' && run.message.includes(d.message)})
    }
  })
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  for(const c of report.cases)console.log(c.id,c.lane,c.status,c.diagnostic??Object.entries(c.outputs).filter(([,o])=>o.differences).map(([k,v])=>[k,v.differences]))
  console.log(report.diagnostics.map(d=>[d.id,d.actual,d.matched]))
  if(report.cases.some(c=>c.status!=='model'||Object.values(c.outputs).some(o=>o.differences)||
    c.trades && (c.trades.actual!==c.trades.expected||Object.values(c.trades.checks).some(t=>t.differences)))||
    report.diagnostics.some(d=>!d.matched))process.exitCode=1
}
main().catch(err=>{console.error(err);process.exitCode=1})
