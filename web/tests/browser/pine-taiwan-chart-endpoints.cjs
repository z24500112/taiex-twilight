// node --experimental-strip-types web/tests/browser/pine-taiwan-chart-endpoints.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {input,verified,sha,siteMarkets}=require('./pine-taiwan-market.cjs')
const {readRows,sameBar,byTime,compare}=require('./pine-taiwan-financial-precision.cjs')
const {requestedCandles}=require('./pine-taiwan-equity-ticker-options.cjs')

const fixture='pine-tv-taiwan-chart-endpoints-20261128.json'
const marketFields=['time','closeTime','open','high','low','close','volume']

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const sources={},captured=new Map(),requested=new Map()
  for(const [key,ref] of Object.entries(spec.sources))sources[key]=(await verified(ref)).toString('utf8')
  await verified(spec.controlProgram)
  for(const ref of spec.peerControls)requested.set(ref.timeframe,await requestedCandles(ref))
  for(const c of spec.captures){
    const rows=await readRows({...c,firstChartOpen:c.first,firstOrdinal:0,calculatedBars:c.activeRows},spec.columns[c.source])
    if(c.repeatOf)assert.equal(spec.captures.find(p=>p.id===c.repeatOf).csv_sha256===c.csv_sha256,c.byteIdentical)
    captured.set(c.id,rows)
  }
  // On the one-minute chart each exported array is a singleton. Recover the
  // independent minute inputs, including their closing timestamps and volume.
  const minuteControl=captured.get('lower-1-60').map(({bar,values})=>{
    const [, , , , count, start, last, closeTime, open, high, low, close, volume]=values
    assert.equal(count,1)
    assert.equal(start,last)
    const minute={time:start,closeTime,open,high,low,close,volume}
    assert.ok(sameBar(minute,bar))
    return minute
  })
  const minuteBytes=gunzipSync(await verified(spec.minuteAPI)),minutes=JSON.parse(minuteBytes)
  assert.equal(sha(minuteBytes),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const marketRequests=(symbol,tfs)=>tfs.map(timeframe=>({symbol,timeframe}))
  const chartFeeds=await siteMarkets(spec,spec.sites['2330'],null,marketRequests(spec.chart,frames),options)
  const peerFeeds=await siteMarkets(spec,spec.sites['2317'],null,marketRequests('TWSE:2317',['1D','1W']),options)
  const report={fixture,fixture_sha256:sha(bytes),cases:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of spec.captures){
      const rows=captured.get(c.id),columns=spec.columns[c.source],chart=chartFeeds.find(m=>m.timeframe===c.timeframe)
      const visible=chart.bars.slice(-c.activeRows)
      const remote=peerFeeds.find(m=>m.timeframe===c.period)
      // A limited intrabar lookahead may need the preceding candle's closing
      // timestamp to tell whether the requested history starts mid-period.
      const nativeRemote=c.source==='peer'?requested.get(c.period).slice(-(c.requestedBars+1)):
        c.source==='lower'?minuteControl.slice(-Math.max(c.requestedBars,c.timeframe==='1'?c.activeRows:0)):[]
      const localRemote=c.source==='peer'?remote.bars:c.source==='lower'?chartFeeds.find(m=>m.timeframe==='1').bars:[]
      const endOfWindow=localRemote.slice(-nativeRemote.length)
      const mismatch=nativeRemote.findIndex((b,i)=>!sameBar(b,endOfWindow[i]))
      const sameEdges=nativeRemote.every((b,i)=>b.time===endOfWindow[i]?.time&&b.closeTime===endOfWindow[i]?.closeTime)
      // Ordinals and endpoints use the full minute time axis. This script
      // reads minute prices and volume only inside the current host candle.
      const matchingRequest=bar=>c.source==='lower' ? sameEdges&&nativeRemote.every((b,i)=>
        b.closeTime<=bar.time||b.closeTime>bar.closeTime||sameBar(b,endOfWindow[i])) : mismatch===-1
      if(c.source==='peer'){
        const source=byTime(nativeRemote)
        for(const r of rows){
          const raw=r.values.slice(4,11)
          if(raw[0]===null){assert.ok(raw.every(v=>v===null));continue}
          const bar=Object.fromEntries(marketFields.map((key,i)=>[key,raw[i]]))
          assert.ok(sameBar(bar,source.get(bar.time)),c.id+' independent requested candle')
        }
      }
      if(c.source==='shared')for(const {bar,values} of rows){
        const source=Object.fromEntries(marketFields.map((key,i)=>[key,values[5+i]]))
        assert.ok(sameBar(bar,source),c.id+' shared chart candle')
      }
      const asOf=Date.parse(c.downloaded_at)
      assert.ok(Number.isFinite(asOf))
      const forming=bar=>bar.closeTime>asOf
      const eligible=rows.filter((r,i)=>visible.length===rows.length&&visible[0]?.time===c.first&&
        visible.at(-1)?.time===c.last&&sameBar(r.bar,visible[i])&&!!visible[i].forming===forming(r.bar)&&matchingRequest(r.bar))
      const params={'@pine/calc_bars_count':c.calculatedBars}
      if(c.source==='peer')Object.assign(params,{issuer:c.ticker,period:c.period})
      const run=(bars,feeds)=>executeChart(page,sources[c.source],bars,chart,false,columns,feeds,[],'static',{},[],
        {initialInputs:params,seriesTitles:true,fullDiagnostic:true})
      const site=await run(chart.bars,[...chartFeeds,...peerFeeds])
      const chartIndex=rows.findIndex((r,i)=>!sameBar(r.bar,visible[i]))
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        inputs:{siteStart:visible[0]?.time??null,siteEnd:visible.at(-1)?.time??null,eligible:eligible.map(r=>r.bar.time),
          firstChartDifference:chartIndex<0?null:{native:rows[chartIndex].bar,site:visible[chartIndex]??null},
          comparedRequestedBars:nativeRemote.length,requestedTimeAxisMatches:sameEdges,
          firstRequestedDifference:mismatch<0?null:{native:nativeRemote[mismatch],site:endOfWindow[mismatch]??null}},
        site:compare(site,columns,rows),sameInputs:compare(site,columns,eligible)}
      const primary=rows.map(({bar})=>({...bar,forming:forming(bar)}))
      const nativeFeeds=[{...chart,bars:primary}]
      if(c.source==='peer')nativeFeeds.push({...remote,bars:nativeRemote})
      else if(c.source==='lower'&&c.timeframe!=='1')nativeFeeds.push({...chart,timeframe:'1',bars:nativeRemote})
      entry.native=compare(await run(primary,nativeFeeds),columns,rows)
      report.cases.push(entry)
    }
  })
  report.totals={}
  for(const lane of ['site','sameInputs','native']){
    const runs=report.cases.map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,
      compared:runs.reduce((n,r)=>n+(r.compared??0),0),differences:runs.reduce((n,r)=>n+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>c.site.status!=='model'||c.native.status!=='model'||c.sameInputs.differences||c.native.differences))process.exitCode=1
}
main().catch(e=>{console.error(e);process.exitCode=1})
