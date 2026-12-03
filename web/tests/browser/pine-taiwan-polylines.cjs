// node --experimental-strip-types web/tests/browser/pine-taiwan-polylines.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,verified,sha,siteMarkets} = require('./pine-taiwan-market.cjs')
const {parseChartExport,withPineBrowser,executeChart} = require('./pine-test-browser.cjs')
const {sameBar,byTime,compare} = require('./pine-taiwan-financial-precision.cjs')
const {requestedCandles} = require('./pine-taiwan-equity-ticker-options.cjs')

const fixture = 'pine-tv-taiwan-polylines-20261128.json'
const fields = ['time','closeTime','open','high','low','close','volume']

async function readCapture(c,titles,control) {
  const raw = gunzipSync(await verified({file:c.file,sha256:c.packed_sha256}))
  assert.equal(sha(raw),c.csv_sha256)
  const all = parseChartExport(raw,titles,{allowExtra:true,includeVolume:false,studyBlock:true})
  assert.equal(all.length,c.exported)
  const rows = all.slice(-c.calculatedBars)
  assert.ok(all.slice(0,-c.calculatedBars).every(r=>r.values.every(v=>v===null)))
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[c.activeRows,c.first,c.last])
  for (const [i,{bar,values}] of rows.entries()) {
    if(c.source==='clear-control') {
      const ref = control[i].bar
      assert.ok(['time','open','high','low','close'].every(key=>bar[key]===ref[key]))
      Object.assign(bar,{closeTime:ref.closeTime,volume:ref.volume})
    } else {
      assert.equal(values[0],i)
      assert.equal(values[1],bar.time)
      assert.ok(Number.isSafeInteger(values[2]) && values[2]>bar.time && Number.isFinite(values[3]))
      Object.assign(bar,{closeTime:values[2],volume:values[3]})
    }
    bar.forming = bar.closeTime > Date.parse(c.downloaded_at)
  }
  return rows
}

function checkVertices(lines,rows) {
  const v=rows.at(-1).values
  const times=[v[5],v[7],v[10],v[13]]
  const prices=[[v[6],v[8],v[11],v[14]],[v[6],v[9],v[12],v[14]]]
  const compared = lines.map((line,i)=>{
    const mode=i===0?'bar_time':'bar_index'
    const anchors=line.points.map(pt=>[pt.xloc==='bar_index'?rows[pt.x]?.bar.time:pt.x,pt.price])
    const expected=times.map((t,j)=>[t,prices[i]?.[j]])
    return {anchors,expected,curved:line.curved,closed:line.closed,style:line.lineStyle,width:line.lineWidth,
      matched:line.points.every(pt=>pt.xloc===mode)&&line.curved===(i===1)&&line.closed===(i===1)&&line.lineStyle===(i===0?'dashed':'solid')&&
        line.lineWidth===(i===0?4:2)&&JSON.stringify(anchors)===JSON.stringify(expected)}
  })
  return {lines:compared,matched:compared.length===2 && compared.every(l=>l.matched)}
}

async function main() {
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const bytes=await input(fixture), spec=JSON.parse(bytes)
  const programs={}
  for(const [name,ref] of Object.entries(spec.sources))programs[name]=(await verified(ref)).toString('utf8')
  await verified(spec.image)
  await verified(spec.controlProgram)
  const minuteBytes=gunzipSync(await verified(spec.minuteAPI)),minutes=JSON.parse(minuteBytes)
  assert.equal(sha(minuteBytes),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const charts=await siteMarkets(spec,spec.sites['2330'],null,frames.map(timeframe=>({symbol:spec.chart,timeframe})),options)
  const [peer]=await siteMarkets(spec,spec.sites['2317'],null,[{symbol:'TWSE:2317',timeframe:'1W'}],options)
  const nativePeer=(await requestedCandles(spec.peerControls.find(c=>c.timeframe==='1W'))).slice(-41)
  const weekly=byTime(nativePeer),siteWeekly=byTime(peer.bars),tail=peer.bars.slice(-nativePeer.length)
  const peerAxis=tail.length===nativePeer.length&&tail.every((b,i)=>b.time===nativePeer[i].time&&b.closeTime===nativePeer[i].closeTime)
  const controlRef=spec.captures.find(c=>c.source==='snapshots')
  const control=await readCapture(controlRef,spec.columns.snapshots)
  const report={fixture,fixture_sha256:sha(bytes),cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    for(const c of spec.captures) {
      const titles=spec.columns[c.source],rows=await readCapture(c,titles,control)
      if(c.repeatOf){
        assert.equal(c.csv_sha256===spec.captures.find(x=>x.id===c.repeatOf).csv_sha256,c.byteIdentical)
      }
      const chart=charts.find(m=>m.timeframe===c.timeframe),history=rows.map(r=>r.bar),site=chart.bars.slice(-c.calculatedBars)
      const isPeer=c.source==='peer5'
      // Drawings and ID arrays persist across bars. A different earlier input
      // prevents certifying even a later bar whose own prices happen to match.
      const firstDifference=rows.findIndex(({bar,values},i)=>{
        let matched=sameBar(bar,site[i]) && bar.forming===!!site[i]?.forming
        if(isPeer){
          const vals=values.slice(4,11),t=vals[0]
          if(t===null)assert.ok(vals.every(v=>v===null))
          else assert.ok(sameBar(Object.fromEntries(fields.map((field,j)=>[field,vals[j]])),weekly.get(t)),c.id)
          matched&&=peerAxis && (t===null || sameBar(weekly.get(t),siteWeekly.get(t)))
        }
        return !matched
      })
      const eligible=rows.slice(0,firstDifference<0?rows.length:firstDifference)
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        inputs:{eligible:eligible.map(r=>r.bar.time),firstDifference:firstDifference<0?null:{
          ordinal:firstDifference,native:history[firstDifference],site:site[firstDifference]??null},...(isPeer&&{peerAxis})}}
      report.cases.push(entry)
      for(const lane of ['native','site']){
        const bars=lane==='native'?history:chart.bars
        const remote=lane==='native'?{...peer,bars:nativePeer}:peer
        const run=await executeChart(page,programs[c.source],bars,chart,false,titles,
          [{...chart,bars},...(isPeer?[remote]:[])],[],'static',{},[],
          {seriesTitles:true,polylines:c.source==='vertices',fullDiagnostic:true})
        entry[lane]=compare(run,titles,rows,true)
        if(lane==='site')entry.sameInputs=compare(run,titles,eligible,true)
        if(c.source==='vertices'&&run.status==='model'){
          entry[lane].geometry=checkVertices(run.polylines,rows)
          if(lane==='site'&&eligible.length===rows.length)entry.sameInputs.geometry=entry.site.geometry
        }
      }
    }
    const daily=charts.find(m=>m.timeframe==='1D')
    for(const d of spec.diagnostics){
      const run=await executeChart(page,programs[d.source],daily.bars,daily,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const msg=run.message??'',phase=d.phase==='compile'?!run.prepared:run.prepared
      const location=d.phase==='compile'?msg.includes('第 '+d.line+' 行，第 '+d.column+' 欄'):
        msg.includes('Error on bar '+d.bar+':')&&msg.includes('第 '+d.line+' 行')
      report.diagnostics.push({source:d.source,source_sha256:spec.sources[d.source].sha256,expected:d,status:run.status,
        message:msg,phaseMatches:phase,locationMatches:location,matched:run.status==='diagnostic'&&phase&&location&&msg.includes(d.code)&&msg.includes(d.message)})
    }
  })
  report.totals={}
  for(const lane of ['native','site','sameInputs']){
    const runs=report.cases.map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,compared:runs.reduce((n,r)=>n+(r.compared??0),0),
      differences:runs.reduce((n,r)=>n+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  const mismatch=r=>r.status!=='model'||r.differences||r.geometry&&!r.geometry.matched
  if(report.cases.some(c=>mismatch(c.native)||mismatch(c.sameInputs))||report.diagnostics.some(d=>!d.matched))process.exitCode=1
}
module.exports={readCapture}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
