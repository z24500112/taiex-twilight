const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,verified,sha,siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser,executeChart} = require('./pine-test-browser.cjs')
const {readCapture} = require('./pine-taiwan-polylines.cjs')
const {sameBar,byTime,compare} = require('./pine-taiwan-financial-precision.cjs')
const {requestedCandles} = require('./pine-taiwan-equity-ticker-options.cjs')

const fixture = 'pine-tv-taiwan-display-20261128.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const format = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})
const formatValue = value => value == null ? '∅' : format.format(value).replace('-','−')

function compareReadouts(run,capture,pointTime) {
  if(run.status!=='model')return {matched:false}
  const values = new Map(run.seriesTitles.map(title=>[title,byTime(run.plots[title]??[]).get(pointTime)?.value]))
  const rows = surface => run.seriesTitles.filter(title=>run.rendering.styles[title]?.display?.[surface]!==false)
  const legend = rows('legend').map(title=>formatValue(values.get(title)))
  const list = rows('dataWindow').map(title=>title+' '+formatValue(values.get(title))).join(' ')
  const window = `TW v6 display ${capture.source} (${capture.calculatedBars}) `+list
  const expected = capture.ui.dataWindow
  const dataWindowMatched = expected===window || (capture.ui.dataWindowTruncated && window.startsWith(expected+' '))
  return {legend,dataWindow:window,dataWindowMatched,legendMatched:JSON.stringify(legend)===JSON.stringify(capture.ui.legend),
    matched:dataWindowMatched&&JSON.stringify(legend)===JSON.stringify(capture.ui.legend)}
}

function compareExport(run,capture,rows) {
  if(run.status!=='model')return {status:run.status,diagnostic:run.message}
  // TradingView omits display.none columns from chart CSV while the worker
  // retains them as model series. Match exported columns by their original titles.
  const visible=run.seriesTitles.filter(title=>capture.titles.includes(title))
  const missing=capture.titles.filter(title=>!visible.includes(title))
  const result=compare({...run,seriesTitles:capture.titles,plots:Object.fromEntries(capture.titles.map(t=>[t,run.plots[t]??[]]))},
    capture.titles,rows,true)
  return {...result,exportedTitlesMatch:JSON.stringify(visible)===JSON.stringify(capture.titles),...(missing.length&&{missing})}
}

async function main() {
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const raw=await input(fixture),spec=JSON.parse(raw)
  const programs={}
  for(const [name,ref] of Object.entries(spec.sources))programs[name]=(await verified(ref)).toString('utf8')
  const minuteRaw=gunzipSync(await verified(spec.minuteAPI)),minutes=JSON.parse(minuteRaw)
  assert.equal(sha(minuteRaw),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const charts=await siteMarkets(spec,spec.sites['2330'],null,frames.map(timeframe=>({symbol:spec.chart,timeframe})),options)
  const [peer]=await siteMarkets(spec,spec.sites['2317'],null,[{symbol:'TWSE:2317',timeframe:'1W'}],options)
  const peerBars=(await requestedCandles(spec.peerControls.find(c=>c.timeframe==='1W'))).slice(-41)
  const peerNative=byTime(peerBars),peerSite=byTime(peer.bars)
  const depth=13
  const peerAxis=peerBars.slice(-depth).every((b,i)=>{
    const s=peer.bars.at(i-depth)
    return s?.time===b.time&&s.closeTime===b.closeTime
  })
  const report={fixture,fixture_sha256:sha(raw),cases:[],diagnostics:[],nativeFailure:spec.nativeFailure}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    for(const c of spec.captures){
      if(c.image)await verified(c.image)
      if(c.repeatOf)assert.equal(c.csv_sha256===spec.captures.find(r=>r.id===c.repeatOf).csv_sha256,c.byteIdentical)
      const rows=await readCapture(c,c.titles),native=rows.map(r=>r.bar)
      const chart=charts.find(m=>m.timeframe===c.timeframe),site=chart.bars.slice(-c.calculatedBars)
      const cross=c.source==='peer'
      const firstDifference=rows.findIndex(({bar,values},i)=>{
        let matched=sameBar(bar,site[i])&&bar.forming===!!site[i]?.forming
        if(cross){
          const tuple=values.slice(5,12),t=tuple[0]
          if(t==null)assert.ok(tuple.every(v=>v===null),c.id)
          else assert.ok(sameBar(Object.fromEntries(fields.map((f,j)=>[f,tuple[j]])),peerNative.get(t)),c.id)
          matched&&=peerAxis&&(t===null||sameBar(peerNative.get(t),peerSite.get(t)))
        }
        return !matched
      })
      const eligible=firstDifference<0?rows:rows.slice(0,firstDifference)
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        inputs:{eligible:eligible.map(r=>r.bar.time),firstDifference:firstDifference<0?null:{
          ordinal:firstDifference,native:native[firstDifference],site:site[firstDifference]??null},...(cross&&{peerAxis})}}
      report.cases.push(entry)
      const allTitles=[...programs[c.source].matchAll(/\bplot\([^\n]*?, "(DS [^"]+)"/g)].map(m=>m[1])
      assert.ok(c.titles.every(title=>allTitles.includes(title)),c.id)
      for(const lane of ['native','site']){
        const bars=lane==='site'?chart.bars:native
        const feeds=[{...chart,bars},...(cross?[lane==='site'?peer:{...peer,bars:peerBars}]:[])]
        const run=await executeChart(page,programs[c.source],bars,chart,false,allTitles,feeds,[],'static',{},[],
          {seriesTitles:true,rendering:true,fullDiagnostic:true})
        entry[lane]=compareExport(run,c,rows)
        entry[lane].readouts=compareReadouts(run,c,c.last)
        if(lane==='site')entry.sameInputs=compareExport(run,c,eligible)
      }
    }
    const daily=charts.find(m=>m.timeframe==='1D')
    for(const d of spec.diagnostics){
      const run=await executeChart(page,programs[d.source],daily.bars,daily,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const message=run.message??''
      report.diagnostics.push({source:d.source,source_sha256:spec.sources[d.source].sha256,status:run.status,message,
        matched:run.status==='diagnostic'&&!run.prepared&&message.includes('第 '+d.line+' 行，第 '+d.column+' 欄')&&message.includes(d.code)&&message.includes(d.message)})
    }
  })
  report.totals={}
  for(const lane of ['native','site','sameInputs']){
    const runs=report.cases.map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,compared:runs.reduce((n,r)=>n+(r.compared??0),0),
      differences:runs.reduce((n,r)=>n+(r.differences??0),0),...(lane!=='sameInputs'&&{matchedReadouts:runs.filter(r=>r.readouts.matched).length})}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>c.native.status!=='model'||c.sameInputs.status!=='model'||c.native.differences||c.sameInputs.differences||
    !c.native.exportedTitlesMatch||!c.native.readouts.matched)||report.diagnostics.some(d=>!d.matched))process.exitCode=1
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
