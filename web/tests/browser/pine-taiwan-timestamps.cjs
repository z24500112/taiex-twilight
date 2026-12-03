// node --experimental-strip-types web/tests/browser/pine-taiwan-timestamps.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,verified,sha,siteMarkets}=require('./pine-taiwan-market.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {readRows,sameBar,byTime,compare}=require('./pine-taiwan-financial-precision.cjs')
const {requestedCandles}=require('./pine-taiwan-equity-ticker-options.cjs')
const {tradeLedger,tradeFields,sameTradeField}=require('../../scripts/pine-trade-ledger.mjs')

const fixture='pine-tv-taiwan-timestamps-20261128.json'
const fields=['time','closeTime','open','high','low','close','volume']

async function ledger(ref) {
  const raw=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(raw),ref.csv_sha256)
  return tradeLedger(raw,'TWD')
}

function compareLedger(expected,actual,bars){
  const index=new Map(bars.map((bar,i)=>[bar.time,i]))
  const fills=actual.map(fill=>tradeFields(fill,index,bars.at(-1).time))
  const checks={}
  for(const [i,ref] of expected.entries()){
    const observed=fills[i]??{}
    for(const [key,value] of Object.entries(ref)){
      const col=checks[key]??={compared:0,differences:0}
      col.compared++
      if(sameTradeField(key,value,observed[key]))continue
      col.differences++
      col.first??={trade:i+1,expected:value,actual:observed[key]??null}
    }
  }
  return {expected:expected.length,actual:fills.length,checks,fills}
}

async function main(){
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview&&output)
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const sources={},captures=new Map()
  for(const [id,ref] of Object.entries(spec.sources))sources[id]=(await verified(ref)).toString('utf8')
  for(const c of spec.captures){
    const rows=await readRows({...c,firstOrdinal:0,firstChartOpen:c.first},spec.columns[c.source],{studyBlock:true})
    if(c.repeatOf){
      const original=spec.captures.find(v=>v.id===c.repeatOf)
      assert.equal(original.csv_sha256===c.csv_sha256,c.byteIdentical)
      assert.deepEqual(rows,captures.get(original.id).rows)
    }
    captures.set(c.id,{rows,trades:c.trades&&await ledger(c.trades)})
  }
  const minuteBytes=gunzipSync(await verified(spec.minuteAPI)),minutes=JSON.parse(minuteBytes)
  assert.equal(sha(minuteBytes),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const charts=await siteMarkets(spec,spec.sites['2330'],null,frames.map(timeframe=>({symbol:spec.chart,timeframe})),options)
  const [peer]=await siteMarkets(spec,spec.sites['2317'],null,[{symbol:'TWSE:2317',timeframe:'1W'}],options)
  await verified(spec.controlProgram)
  const peerHistory=(await requestedCandles(spec.peerControls.find(c=>c.timeframe==='1W'))).slice(-41)
  const nativePeer=byTime(peerHistory),sitePeer=byTime(peer.bars),siteTail=peer.bars.slice(-peerHistory.length)
  const sameAxis=peerHistory.every((bar,i)=>bar.time===siteTail[i]?.time&&bar.closeTime===siteTail[i]?.closeTime)
  const report={fixture,fixture_sha256:sha(bytes),cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of spec.captures){
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256}
      report.cases.push(entry)
      const {rows,trades}=captures.get(c.id)
      if(trades)entry.trade_csv_sha256=c.trades.csv_sha256
      if(c.unconfirmedInput){entry.pending=c.unconfirmedInput;continue}
      const columns=spec.columns[c.source],chart=charts.find(m=>m.timeframe===c.timeframe)
      const cutoff=Date.parse(c.downloaded_at),start=chart.bars.slice(-c.calculatedBars)
      const history=rows.map(({bar})=>({...bar,forming:bar.closeTime>cutoff}))
      const chartAxis=start.length===rows.length&&start.every((b,i)=>b.time===history[i].time&&b.closeTime===history[i].closeTime)
      const firstMismatch=history.findIndex((bar,i)=>!sameBar(bar,start[i]) || bar.forming!==!!start[i]?.forming)
      const peerScript=['peer','peer5','peer24'].includes(c.source)
      if(peerScript)for(const {values} of rows){
        const [time,...rest]=values.slice(4,11)
        if(time===null){assert.ok(rest.every(value=>value===null));continue}
        assert.ok(sameBar(Object.fromEntries(fields.map((key,i)=>[key,values[4+i]])),nativePeer.get(time)),c.id)
      }
      // This peer expression reads the selected weekly candle's fields only.
      // The time axis still has to match for weeks merged into a host candle.
      const peerMatches=({values})=>!peerScript || (sameAxis &&
        (values[4]===null || sameBar(nativePeer.get(values[4]),sitePeer.get(values[4]))))
      const eligible=rows.filter((r,i)=>chartAxis&&sameBar(r.bar,start[i])&&history[i].forming===!!start[i].forming&&
        (!trades || firstMismatch<0 || firstMismatch>i)&&peerMatches(r))
      entry.inputs={chartAxis,eligible:eligible.map(r=>r.bar.time),
        firstDifference:firstMismatch<0?null:{native:history[firstMismatch],site:start[firstMismatch]??null},...(peerScript&&{peerAxis:sameAxis})}
      const props={'@pine/calc_bars_count':c.calculatedBars,...c.inputs}
      for(const lane of ['native','site']){
        const bars=lane==='native'?history:chart.bars
        const remote=lane==='native'?{...peer,bars:peerHistory}:peer
        const run=await executeChart(page,sources[c.source],bars,chart,!!trades,columns,[{...chart,bars},...(peerScript?[remote]:[])],
          [],'static',{},[],{initialInputs:props,seriesTitles:true,fullDiagnostic:true})
        entry[lane]=compare(run,columns,rows)
        if(lane==='site')entry.sameInputs=compare(run,columns,eligible)
        if(run.status==='model'&&trades){
          const checked=compareLedger(trades,run.fills,bars)
          entry[lane].trades=checked
          if(lane==='site'&&eligible.length===rows.length)entry.sameInputs.trades=checked
        }
      }
    }
    const daily=charts.find(m=>m.timeframe==='1D')
    for(const d of spec.diagnostics){
      const run=await executeChart(page,sources[d.source],daily.bars,daily,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const message=run.message??'',phaseMatches=d.phase==='runtime'?run.prepared:!run.prepared
      const locationMatches=d.phase==='compile'?message.includes('第 '+d.line+' 行，第 '+d.column+' 欄'):message.includes('Error on bar '+d.bar+':')
      report.diagnostics.push({source:d.source,source_sha256:spec.sources[d.source].sha256,phase:d.phase,
        expected:d.message,expectedCode:d.code??null,status:run.status,message:run.message??null,phaseMatches,locationMatches,
        matched:run.status==='diagnostic'&&phaseMatches&&locationMatches&&message.includes(d.message)&&(!d.code||message.includes(d.code))})
    }
  })
  report.totals={}
  for(const lane of ['site','sameInputs','native']){
    const runs=report.cases.filter(c=>!c.pending).map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,compared:runs.reduce((n,r)=>n+(r.compared??0),0),
      differences:runs.reduce((n,r)=>n+(r.differences??0),0)}
  }
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  const mismatch=run=>run?.status!=='model' || run.differences || (run.trades&&
    (run.trades.actual!==run.trades.expected || Object.values(run.trades.checks).some(r=>r.differences)))
  if(report.cases.some(c=>!c.pending&&(mismatch(c.native)||mismatch(c.sameInputs)))||report.diagnostics.some(d=>!d.matched))process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
