const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {reportFeed,warmupBars}=require('./pine-taiwan-hour-data.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')

const manifest='pine-tv-taiwan-missing-series-20261125.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const day='TWSE_DLY:00981A', hour='TWSE_DLY:2330'
const clocks=['time','closeTime'], quotes=['open','high','low','close','volume']
const same=(a,b,fields)=>Boolean(a&&b&&fields.every(key=>a[key]===b[key]))
const indexed=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const nativeState={forming:false,session:'regular',missing:false,gapBefore:false}

async function checked({file,sha256}) {
  const bytes=await read(file)
  assert.equal(sha(bytes),sha256,file)
  return bytes
}

async function capture(spec) {
  const [source,packed]=await Promise.all([checked({file:spec.source,sha256:spec.source_sha256}),checked(spec)])
  const csv=gunzipSync(packed), text=source.toString()
  assert.equal(sha(csv),spec.csv_sha256,spec.file)
  assert.equal(text.split('\n')[0],'//@version='+spec.version,spec.id)
  const rows=parseChartExport(csv,spec.columns)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return {spec,source:text,rows}
}

function nativeLanes(samples,dailyWarmup,hourlyWarmup) {
  const lanes=new Map()
  for(const [symbol,warmup] of [[day,dailyWarmup],[hour,hourlyWarmup]]){
    const ref=samples.find(({spec})=>spec.kind==='fix'&&spec.symbol===symbol&&spec.version===6)
    const end=ref.spec.columns.indexOf('TWF_end')
    const candles=ref.rows.map(({bar,values})=>({...bar,...nativeState,closeTime:values[end]}))
    const first=candles[0].time, warmIndex=indexed(warmup), byTime=indexed(candles)
    assert.ok(candles.every(bar=>bar.closeTime>bar.time),symbol)
    const overlap=candles.filter(bar=>bar.time<=warmup.at(-1).time)
    assert.ok(overlap.length&&overlap.every(bar=>same(bar,warmIndex.get(bar.time),[...clocks,...quotes.slice(0,-1)])),symbol)
    const prefix=warmup.filter(bar=>bar.time<first)
    assert.ok(prefix.length,symbol+' needs a prior candle')
    lanes.set(symbol,[...prefix,...candles])
    for(const sample of samples.filter(({spec})=>spec.symbol===symbol)){
      for(const {bar} of sample.rows)assert.ok(same(bar,byTime.get(bar.time),quotes),sample.spec.id+' '+bar.time)
    }
  }
  return lanes
}

// A recursive series can depend on all executions since the anchor. Keep a
// separate prefix for prices and for the bar calendar, even when prices match.
function inputHistory(native,site,anchor) {
  const local=indexed(site), diffs=[], state=new Map()
  const last=site.at(-1).closeTime
  const eligible=site.filter(bar=>bar.time>=anchor)
  let steps=0, timeline=true, open=true, close=true
  for(const bar of native){
    const other=local.get(bar.time)
    const current=Object.fromEntries([...clocks,...quotes].map(key=>[key,same(bar,other,[key])]))
    if(bar.time>=anchor && bar.closeTime<=last){
      timeline&&=same(bar,eligible[steps++],clocks)
      open&&=current.open
      close&&=current.close
      const fields=[...clocks,...quotes].filter(key=>!current[key])
      if(fields.length)diffs.push({time:bar.time,fields})
    }
    state.set(bar.time,{bar,other,current,timeline,open,close})
  }
  return {state,diffs,last}
}

function siteScope(sample,host,secondary,anchor) {
  const columns=sample.spec.columns
  return ({bar,values},name)=>{
    if(bar.time<anchor)return 'before-site-comparison-window'
    const input=host.state.get(bar.time)
    if(!input?.other)return 'missing-site-chart-bar'
    if(!input.current.closeTime)return 'different-chart-bar-close'
    const key=name.slice(4)
    if(key==='end')return
    if(sample.spec.kind==='cross'){
      if(input.bar.closeTime>secondary.last)return 'after-site-secondary-cutoff'
      const [side,field]=key.split('_')
      const expectedTime=values[columns.indexOf('TWX_'+side+'_t')]
      if(expectedTime===null)return
      const source=secondary.state.get(expectedTime)
      if(!source?.other)return 'missing-site-secondary-bar'
      if(!source.current.closeTime||!source.timeline)return 'different-secondary-history-times'
      if(field==='op'&&!source.current.open)return 'different-secondary-open'
      if(field==='cl'&&!source.current.close)return 'different-secondary-close'
      if(!['t','e','op','cl','phase'].includes(field)&&!source.close)return 'different-secondary-close-history'
      return
    }
    if(!input.timeline)return 'different-chart-history-times'
    if(key==='p')return
    if(key.startsWith('second'))return input.open?undefined:'different-chart-open-history'
    if(!input.close)return 'different-chart-close-history'
  }
}

function compare(run,sample,scope) {
  if(run.status!=='model')return {status:run.status,message:run.message,reads:run.reads}
  const checks={}, excluded={}
  for(const [i,name] of sample.spec.columns.entries()){
    const actual=new Map(run.plots[name]?.map(({time,value})=>[time,value]))
    for(const row of sample.rows){
      const reason=scope?.(row,name)
      if(reason){
        const count=excluded[name]??={}
        count[reason]=(count[reason]??0)+1
      }else record(checks,name,row.bar.time,row.values[i],actual.get(row.bar.time))
    }
  }
  return {status:run.status,checks,excluded,reads:run.reads,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,receiptFile,reportFile,previous]=process.argv.slice(2)
  assert.ok(dist&&receiptFile&&reportFile,'Pass a preview, hourly site API receipt and report destination')
  const bytes=await read(manifest), fixture=JSON.parse(bytes), {anchor,session}=fixture
  const [daily,hourly,calendar,samples,dailyWarmup,hourlyWarmup,receipt,{createPineFeed}]=await Promise.all([
    checked(fixture.daily),checked(fixture.hourly),checked(fixture.calendar),Promise.all(fixture.captures.map(capture)),
    warmupBars({...fixture.dailyWarmup,kind:'logs'}),warmupBars({...fixture.hourlyWarmup,kind:'chart'}),
    readFile(receiptFile,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  const receiptDigest=sha(receipt.split(/\r?\n/).map(line=>line.match(/PINE_HOUR_(?:API|INPUT) .*$/)?.[0]).filter(Boolean).join('\n'))
  assert.equal(receiptDigest,fixture.hourly.receipt_sha256,'Hourly API receipt')
  const days=JSON.parse(gunzipSync(daily)), hours=JSON.parse(gunzipSync(hourly))
  const hashes={native:sha(bytes),daily:fixture.daily.sha256,calendar:fixture.calendar.sha256,hourly:fixture.hourly.sha256,receipt:receiptDigest}
  const earlier=previous&&previous!=='--baseline'?JSON.parse(await readFile(previous,'utf8')):undefined
  if(earlier)assert.deepEqual(earlier.hashes,hashes,'Baseline inputs')
  const dailyFeed=siteFeed(days,JSON.parse(calendar),createPineFeed)
  const hourlyFeed=reportFeed(hours,{cutoff:hours.cutoff,site:fixture.hourly},receipt,createPineFeed)
  const native=nativeLanes(samples,dailyWarmup,hourlyWarmup)
  const sites=new Map()
  try{
    await Promise.all([[day,'1D',dailyFeed],[hour,'60',hourlyFeed]].map(async ([symbol,timeframe,feed])=>{
      const symbolInfo=await feed.lookupSymbolInfo(symbol)
      const market={symbol,timeframe,session,symbolInfo}
      const bars=await feed.loadRange(market,{})
      assert.ok(bars.length&&bars.every(bar=>!bar.forming),symbol)
      sites.set(symbol,{market,bars,...inputHistory(native.get(symbol),bars,anchor)})
    }))
    const secondary=sites.get(day)
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec,source}=sample, host=sites.get(spec.symbol)
        const cross=spec.kind==='cross'
        const run=(chart,requested)=>executeChart(page,source,chart,host.market,false,spec.columns,
          cross?[{symbol:day,timeframe:'1D',bars:requested,symbolInfo:secondary.market.symbolInfo}]:[],[],'static',{},[],
          {replayStartAt:Date.parse(spec.captured),reads:cross})
        const saved=await run(native.get(spec.symbol),native.get(day))
        const local=await run(host.bars,secondary.bars)
        const result={id:spec.id,kind:spec.kind,version:spec.version,symbol:spec.symbol,rows:spec.rows,
          native:compare(saved,sample),site:compare(local,sample,siteScope(sample,host,secondary,anchor))}
        cases.push(result)
        console.log(JSON.stringify({id:spec.id,...Object.fromEntries(['native','site'].map(side=>{
          const lane=result[side]
          return [side,lane.totals?{...lane.totals,first:Object.entries(lane.checks).filter(([,c])=>c.differences)
            .map(([key,c])=>[key,c.differences,c.examples[0]])}:lane]
        }))}))
      }
      const summary=Object.fromEntries(['native','site'].map(side=>[side,totals(cases.flatMap(row=>row[side].totals?[row[side].totals]:[]))]))
      const sourceInputs=[day,hour].map(symbol=>({symbol,bars:sites.get(symbol).bars.length,last:sites.get(symbol).last,
        differences:sites.get(symbol).diffs}))
      const passed=cases.every(row=>['native','site'].every(side=>row[side].status==='model'&&
        row[side].totals.compared>0&&row[side].totals.differences===0))
      const baseline=earlier&&{runtime_sha256:earlier.runtime_sha256,summary:earlier.summary}
      await writeFile(reportFile,JSON.stringify({runtime_sha256,fixture:manifest,hashes,siteCutoffs:{daily:days.cutoff,hourly:hours.cutoff},
        baseline,sourceInputs,cases,summary,passed},null,2)+'\n')
      console.log(JSON.stringify({summary,passed}))
      if(!passed&&previous!=='--baseline')process.exitCode=1
    })
  }finally{
    dailyFeed.destroy()
    hourlyFeed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
