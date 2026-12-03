// node --experimental-strip-types web/tests/browser/pine-taiwan-calculation-modes.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')
const {tradeLedger, tradeFields} = require('../../scripts/pine-trade-ledger.mjs')

const manifest = 'pine-tv-taiwan-calculation-modes-20261128.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const key = (symbol, timeframe) => symbol+'/'+timeframe
const equalBar = (a,b) => a && b && fields.every(k=>a[k]===b[k])
const index = bars => new Map(bars.map(b=>[b.time,b]))

async function csv(ref) {
  const data=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(data),ref.csv_sha256)
  return data
}

function compareOutputs(run,columns,selected) {
  const outputs={}
  for(const [i,title] of columns.entries()){
    const byTime=index(run.plots[title]??[])
    const paired=selected.map(r=>byTime.get(r.bar.time))
    outputs[title]={...compareChartSeries(paired,selected,i,(a,b)=>a===b),
      compared_sha256:sha(JSON.stringify(paired.map(p=>p?[p.time,p.value]:null)))}
  }
  const stats=Object.values(outputs)
  return {outputs,compared:stats.reduce((n,s)=>n+s.compared,0),differences:stats.reduce((n,s)=>n+s.differences,0)}
}

function compareTrades(fills,expected,bars) {
  const positions=new Map(bars.map((b,i)=>[b.time,i]))
  let differences=0,first
  for(const [i,ref] of expected.entries()){
    const actual=tradeFields(fills[i],positions,bars.at(-1).time)
    for(const [field,value] of Object.entries(ref))if(actual[field]!==value){
      differences++
      first??={number:i+1,field,native:value,site:actual[field]??null}
    }
  }
  return {expected:expected.length,actual:fills.length,differences,first}
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const bytes=await input(manifest), spec=JSON.parse(bytes)
  const programs=Object.fromEntries(await Promise.all(Object.entries(spec.sources).map(async([id,ref])=>
    [id,(await verified(ref)).toString('utf8')])))
  const api=gunzipSync(await verified(spec.minuteAPI)), minutes=JSON.parse(api)
  assert.equal(sha(api),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  const calendar=JSON.parse(await verified(spec.calendar))
  const markets=new Map(),captures=new Map()
  for(const [ticker,ref] of Object.entries(spec.sites)){
    const symbol='TWSE_DLY:'+ticker
    const frames=new Set(spec.captures.filter(c=>c.chart===symbol).map(c=>c.timeframe))
    for(const m of await siteMarkets(spec,ref,undefined,[...frames].map(timeframe=>({symbol,timeframe})),
      {calendar,minutes:{2330:minutes.minutes},allowForming:true}))markets.set(key(symbol,m.timeframe),m)
  }
  for(const c of spec.captures){
    const cols=spec[c.source+'Columns'], raw=await csv(c.chartExport)
    const exported=parseChartExport(raw,['Plot',...cols],{includeVolume:false}).map(({bar,values})=>{
      assert.equal(values.shift(),null)
      return {bar,values}
    })
    const rows=exported.slice(-c.calculatedBars)
    assert.ok(exported.slice(0,-c.calculatedBars).every(r=>r.values.every(v=>v===null)))
    for(const [i,{bar,values}] of rows.entries()){
      assert.equal(values[0],i)
      assert.ok(Number.isSafeInteger(values[1])&&values[1]>bar.time&&Number.isFinite(values[2]))
      bar.closeTime=values[1];bar.volume=values[2]
    }
    assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[c.first,c.last])
    const trades=c.trades&&tradeLedger(await csv(c.trades))
    if(trades)assert.equal(trades.length,c.tradeCount)
    captures.set(c.id,{rows,trades,cols})
  }
  const nativeWeeks=captures.get('2317-1W-300').rows.map(r=>r.bar)
  const peer=markets.get(key('TWSE_DLY:2317','1W'))
  const localWeeks=index(peer.bars)
  const repeat=spec.captures.find(c=>c.id==='2330-1D-repeat')
  assert.equal(repeat.chartExport.csv_sha256,spec.captures.find(c=>c.id==='2330-1D').chartExport.csv_sha256)
  const report={fixture:manifest,fixture_sha256:sha(bytes),cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of spec.captures){
      const {rows,trades,cols}=captures.get(c.id), market=markets.get(key(c.chart,c.timeframe))
      const result={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.chartExport.csv_sha256}
      if(trades)result.trades_sha256=c.trades.csv_sha256
      const local=market.bars.slice(-c.calculatedBars), locally=index(local)
      let prefix=true
      const eligible=[], firstInput={}
      for(const [i,r] of rows.entries()){
        const current=locally.get(r.bar.time)
        if(!equalBar(r.bar,current)||current!==local[i]){
          prefix=false
          firstInput.primary??={time:r.bar.time,native:r.bar,site:current??null}
        }
        let peerOK=true
        if(!trades){
          // Check the last confirmed week and every week intersecting the host bar.
          // A missing merged output is evidence too when both sources have the same inputs.
          const previous=nativeWeeks.findLast(w=>w.closeTime<=r.bar.time)
          const start=Math.min(previous?.time??r.bar.time,r.values[6]??r.bar.time)
          const within=w=>w.time>=start&&w.time<r.bar.closeTime
          const needed=nativeWeeks.filter(within), available=peer.bars.filter(within)
          const changed=needed.find(w=>!equalBar(w,localWeeks.get(w.time)))
          peerOK=needed.length>0&&needed.length===available.length&&!changed
          if(!peerOK)firstInput.peer??={time:r.bar.time,from:start,nativeWeeks:needed.length,siteWeeks:available.length,
            native:changed??null,site:changed?localWeeks.get(changed.time)??null:null}
        }
        if(prefix&&peerOK)eligible.push(r)
      }
      result.inputs={bars:rows.length,siteBars:local.length,eligibleTimes:eligible.map(r=>r.bar.time),firstDifference:firstInput}
      for(const lane of ['native','site']){
        const bars=lane==='native'?rows.map(r=>r.bar):market.bars
        const feed={...peer,symbol:spec.requestedSymbol,bars:lane==='native'?nativeWeeks:peer.bars}
        const run=await executeChart(page,programs[c.source],bars,market,!!trades,cols,[feed],[],'static',{},[],{
          fullDiagnostic:true,reads:true,seriesTitles:true,initialInputs:{'@pine/calc_bars_count':c.calculatedBars}})
        const value={status:run.status,reads:run.reads}
        if(run.status==='model'){
          value.titles=run.seriesTitles
          value.all=compareOutputs(run,cols,rows)
          if(lane==='site')value.matching=compareOutputs(run,cols,eligible)
          if(trades)value.trades=compareTrades(run.fills,trades,bars.slice(-c.calculatedBars))
        }else value.diagnostic=run.message
        result[lane]=value
      }
      report.cases.push(result)
    }
    const market=markets.get(key('TWSE_DLY:2330','1D'))
    for(const d of spec.diagnostics){
      const expected='第 '+d.line+' 行，第 '+d.column+' 欄：'+d.message+' ('+d.code+')'
      const run=await executeChart(page,programs[d.source],market.bars,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      report.diagnostics.push({source:d.source,expected,actual:run.message??null,status:run.status,matched:run.status==='diagnostic'&&run.message===expected})
    }
  })
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  const failed=report.cases.some(c=>['native','site'].some(lane=>{
    const run=c[lane],ref=spec.captures.find(ref=>ref.id===c.id)
    return run.status!=='model'||JSON.stringify(run.titles)!==JSON.stringify(spec[ref.source+'Columns'])||run.all.differences||
      (run.trades&&(run.trades.expected!==run.trades.actual||run.trades.differences))||
      (lane==='site'&&c.inputs.eligibleTimes.length!==c.inputs.bars)
  }))||report.diagnostics.some(d=>!d.matched)
  console.log(JSON.stringify({cases:report.cases.map(c=>[c.id,c.native.status,c.native.all?.differences??c.native.diagnostic,c.site.matching?.compared,c.site.matching?.differences]),diagnostics:report.diagnostics}))
  if(failed)process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
