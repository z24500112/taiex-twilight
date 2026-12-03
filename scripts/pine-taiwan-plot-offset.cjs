// Usage: node --experimental-strip-types scripts/pine-taiwan-plot-offset.cjs <preview> <report> [--baseline | earlier report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {marketOf,record,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs}=require('./pine-taiwan-replay.cjs')

const fixtureName='pine-tv-taiwan-plot-offset-20261125.json'
const clockFixture='pine-tv-taiwan-trend-events-20261125.json'
const siteArchive='pine-site-taiwan-trend-events-20261124.json.gz'
const fields=['time','open','high','low','close','volume','closeTime']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(path.join(replayInputs,name))
const end=Date.parse('2026-11-24T23:59:59.999+08:00')

async function barsFrom(spec,names){
  const bytes=gunzipSync(await read(spec.file))
  assert.equal(sha(bytes),spec.csv_sha256,spec.file)
  const rows=parseChartExport(bytes,names,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return rows
}

async function sourceFrom(program){
  const bytes=await read(program.file)
  assert.equal(sha(bytes),program.sha256,program.file)
  return bytes.toString('utf8')
}

async function loadClocks(hashes){
  const bytes=await read(clockFixture), fixture=JSON.parse(bytes)
  hashes.clocks=sha(bytes)
  return new Map(await Promise.all(fixture.captures.filter(c=>c.version===6).map(async spec=>[
    spec.timeframe,(await barsFrom(spec,['TTE_TIME_CLOSE'])).map(({bar,values})=>({...bar,closeTime:values[0]})),
  ])))
}

async function sampleFrom(spec,fixture,clocks){
  const rows=await barsFrom(spec,spec.names), quote=clocks.get(spec.timeframe)
  const byTime=new Map(quote.map(bar=>[bar.time,bar]))
  for(const {bar} of rows){
    const source=byTime.get(bar.time)
    assert.ok(source?.closeTime>bar.time,spec.id+' '+bar.time)
    bar.closeTime=source.closeTime
    if(bar.closeTime>end)bar.forming=true
  }
  // TradingView's CSV shifts within the emitted range, with empty leading
  // cells for positive offsets even when a separate export has older bars.
  const bars=rows.map(row=>row.bar)
  const market=marketOf({...fixture,...spec})
  const source=await sourceFrom(fixture.sources[spec.program])
  const weeks=spec.kind==='weekly'?clocks.get('1W').filter(bar=>bar.time<=spec.last)
    .map(bar=>bar.closeTime>end?{...bar,forming:true}:bar):[]
  assert.ok(weeks.length||spec.kind!=='weekly')
  return {spec,rows,bars,market,source,weeks}
}

function compare(run,sample,eligible){
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={}
  for(const [j,name] of sample.spec.names.entries()){
    const actual=new Map(run.plots?.[name]?.map(point=>[point.time,point.value]))
    for(const [i,{bar,values}] of sample.rows.entries())if(eligible(i,name))
      record(checks,name,bar.time,values[j],actual.get(bar.time))
  }
  return {status:'model',totals:totals(Object.values(checks)),checks}
}

const displacement={PTO_RAW:0,PTO_FWD:3,PTO_BACK:-2,PTO_EDGE:3,PTO_CHAR:3,PTO_SERIES:1}
const sameBar=(a,b)=>!!a&&!!b&&fields.every(key=>sameNumericValue(a[key],b[key]))
const closedByDay=series=>new Map(series.filter(bar=>!bar.forming).map(bar=>[bar.closeTime,bar]))

function siteEligibility(sample,site,siteWeeks){
  const byTime=new Map(site.map((bar,i)=>[bar.time,i]))
  const nativeWeek=closedByDay(sample.weeks), localWeek=closedByDay(siteWeeks)
  const ignored={differentTarget:0,unavailableSource:0,differentSource:0,differentEnd:0}
  return {ignored,eligible(i,name){
    const target=sample.rows[i].bar, at=byTime.get(target.time), offset=displacement[name]
    if(!sameBar(target,site[at])){ignored.differentTarget++;return false}
    const onNative=sample.bars[i-offset], onSite=site[at-offset]
    if(!onNative || !onSite){
      if(!onNative && !onSite && offset<0 && sample.bars.at(-1).time===site.at(-1).time)return true
      if(!onNative && !onSite && offset>0 && sample.bars[0].time===site[0].time)return true
      ignored.unavailableSource++;return false
    }
    if(!sameBar(onNative,onSite)){ignored.differentSource++;return false}
    if(name==='PTO_SERIES' && !sameBar(sample.bars.at(-1),site.at(-1))){ignored.differentEnd++;return false}
    if(sample.spec.kind==='weekly'){
      const a=nativeWeek.get(onNative.closeTime), b=localWeek.get(onSite.closeTime)
      if((a||b)&&!sameBar(a,b)){ignored.differentSource++;return false}
    }
    return true
  }}
}

function invoke(page,sample,bars,calendars,weeks=[],rendering=false,source=sample.source){
  const {market,spec}=sample
  const feeds=weeks.length?[{symbol:market.symbol,timeframe:'W',bars:weeks}]:[]
  return executeChart(page,source,bars,market,false,spec.names,feeds,[],'static',{},[],{calendars,rendering})
}

async function futureCheck(page,fixture,sample,bars,calendars){
  const source=await sourceFrom(fixture.sources[fixture.future.program])
  const {plots,rendering,status,message}=await invoke(page,sample,bars,calendars,[],true,source)
  if(status!=='model')return {status,message}
  const projected=plots.PTO_FWD.slice(-3)
  const days=projected.map(point=>new Date(point.time+8*3600000).toISOString().slice(0,10))
  const last=projected.at(-1), index=plots.PTO_FWD.length-1
  const character=rendering.labels.find(label=>label.text==='X' && (label.xloc==='bar_index'?label.x===index:label.x===last.time))
  const ids=rendering.ids
  const fill=rendering.fills.find(item=>item.fromSeriesId===ids.PTO_FWD&&item.toSeriesId===ids.PTO_EDGE)
  return {status,days,projected,marker:character&&{xloc:character.xloc,x:character.x,y:character.y},fill:fill?.color,
    matched:sameNumericValue(last.value,fixture.future.lastForward) && days.at(-1)===fixture.future.lastShiftedBar &&
      index===bars.length+2 && sameNumericValue(character?.y,fixture.future.lastCharacter)&&!!fill?.color}
}

async function main(){
  const [dist,out,prior]=process.argv.slice(2)
  assert.ok(dist&&out,'Pass a preview and a report path')
  const bytes=await read(fixtureName), fixture=JSON.parse(bytes), hashes={native:sha(bytes)}
  const nativeImage=path.resolve(replayInputs,'..','.local','pine-evidence',fixture.future.file)
  const [clocks,siteBytes,extraBytes,image,{createPineFeed}]=await Promise.all([
    loadClocks(hashes),read(siteArchive),read(fixture.site),readFile(nativeImage),import('../web/src/pine-feed.ts'),
  ])
  assert.equal(sha(image),fixture.future.sha256)
  const siteSnapshot=JSON.parse(gunzipSync(siteBytes)), extra=JSON.parse(extraBytes)
  Object.assign(hashes,{site:sha(siteBytes),daily:sha(extraBytes),image:sha(image)})
  siteSnapshot.files['2330-days.csv']=siteSnapshot.files['2330-days.csv'].trimEnd()+'\n'+
    ['2330',extra.date,extra.open,extra.high,extra.low,extra.close,extra.non_block_volume,extra.market].join(',')+'\n'
  const samples=await Promise.all(fixture.captures.map(spec=>sampleFrom(spec,fixture,clocks)))
  const {feed,calendars}=await siteFeedFromInputs(async name=>siteSnapshot.files[name],fixture,createPineFeed,extra.date)
  try{
    const site=new Map()
    for(const timeframe of clocks.keys())site.set(timeframe,await feed.loadRange({symbol:fixture.symbol,timeframe},{}))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec,rows,bars,weeks}=sample, local=site.get(spec.timeframe).filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
        const native=compare(await invoke(page,sample,bars,calendars,weeks),sample,()=>true)
        const eligible=siteEligibility(sample,local,weeks.length?site.get('1W'):[])
        const onSite=compare(await invoke(page,sample,local,calendars,weeks.length?site.get('1W'):[]),sample,eligible.eligible)
        cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,kind:spec.kind,rows:rows.length,
          native,site:{...onSite,ignored:eligible.ignored}})
        console.log(JSON.stringify({id:spec.id,native:native.totals??native,site:onSite.totals??onSite,
          differences:Object.fromEntries(Object.entries(native.checks??{}).filter(([,entry])=>entry.differences).map(([k,v])=>[k,v.examples[0]]))}))
      }
      const daily=samples.find(sample=>sample.spec.id==='2330-1D-v6')
      const future={native:await futureCheck(page,fixture,daily,daily.bars,calendars),
        site:await futureCheck(page,fixture,daily,site.get('1D'),calendars)}
      console.log(JSON.stringify({future}))
      const diagnostics=[]
      for(const expected of fixture.diagnostics){
        const source=await sourceFrom(fixture.sources[expected.program]), result=await executeChart(page,source,daily.bars.slice(-8),daily.market)
        const actual={status:result.status,phase:result.prepared?'runtime':'compile',message:result.message??null}
        const matched=actual.status==='diagnostic'&&actual.phase==='compile'&&/offset.+series|plot.+requires a simple int offset/i.test(actual.message??'')
        diagnostics.push({expected,actual,matched})
        console.log(JSON.stringify({program:expected.program,actual,matched}))
      }
      const summary={native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),site:totals(cases.flatMap(row=>row.site.totals?[row.site.totals]:[])),
        diagnostics:diagnostics.filter(row=>row.matched).length}
      const before=prior&&prior!=='--baseline'?JSON.parse(await readFile(prior,'utf8')):undefined
      const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,future:before.future,diagnostics:before.diagnostics,
        cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site.totals??row.site}))}
      await writeFile(out,JSON.stringify({runtime_sha256,hashes,fixture:fixtureName,cases,future,diagnostics,summary,baseline},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(prior!=='--baseline'&&(summary.native.differences||summary.site.differences||summary.diagnostics!==fixture.diagnostics.length||
        cases.some(row=>!row.native.totals?.compared||!row.site.totals?.compared)||!future.native.matched||!future.site.matched))process.exitCode=1
    })
  }finally{feed.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
