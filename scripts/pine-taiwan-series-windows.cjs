// Usage: node --experimental-strip-types scripts/pine-taiwan-series-windows.cjs <preview> <report> [earlier report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV}=require('../web/tests/browser/pine-logs.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')

const fixtureName='pine-tv-taiwan-series-windows-20261125.json'
const anchor=1748307600000
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(join(replayInputs,name))
const priceFields=['open','high','low','close']
const quoteFields=[...priceFields,'volume']
const same=(left,right,fields)=>!!left&&!!right&&fields.every(key=>left[key]===right[key])
const barState={session:'regular',missing:false,gapBefore:false}
const requestTicker='TWSE_DLY:00981A'
const quoteId=(symbol,timeframe)=>'windows-'+symbol.split(':')[1].toLowerCase()+'-'+(timeframe==='1D'?'d':timeframe)

async function csv(spec){
  const packed=await read(spec.file), raw=gunzipSync(packed)
  assert.equal(sha(packed),spec.sha256,spec.file)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  return raw
}

async function warmupSeries(bytes){
  const {atrCaptures}=JSON.parse(bytes)
  return new Map(await Promise.all(atrCaptures.filter(spec=>spec.id.startsWith('windows-')).map(async spec=>{
    const logs=messagesFromCSV((await csv(spec)).toString('utf8'))
    assert.equal(logs.length,spec.records,spec.id)
    const bars=logs.filter(line=>line.startsWith('AWIN|')).map(line=>{
      const [time,closeTime,open,high,low,close,volume]=line.split('|')[1].split(',').map(Number)
      assert.ok(closeTime>time&&[open,high,low,close,volume].every(Number.isFinite),spec.id)
      return {...barState,time,closeTime,open,high,low,close,volume,forming:false}
    })
    assert.deepEqual([bars.length,bars[0]?.time,bars.at(-1)?.time],[spec.bars,spec.first,spec.last],spec.id)
    return [spec.id,bars]
  })))
}

async function loadSample(spec,program,warmup){
  const [raw,sourceBytes]=await Promise.all([csv(spec),read(program.file)])
  const source=sourceBytes.toString('utf8'), rows=parseChartExport(raw,program.columns)
  assert.equal(sha(sourceBytes),program.source_sha256,program.file)
  assert.equal(source.split('\n')[0],'//@version='+program.version,program.file)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const history=warmup.get(quoteId(spec.symbol,spec.timeframe))??[]
  const clock=new Map(history.map(bar=>[bar.time,bar]))
  const endColumn=program.columns.indexOf('TWS_end')
  const quoteChanges=[]
  for(const [i,{bar,values}] of rows.entries()){
    const prior=clock.get(bar.time)
    bar.closeTime=endColumn>=0?values[endColumn]:prior?.closeTime
    assert.ok(bar.closeTime>bar.time,spec.id+' '+bar.time)
    Object.assign(bar,barState,{forming:!spec.closedLast&&i===rows.length-1})
    if(prior){
      const fields=Object.fromEntries(quoteFields.filter(key=>prior[key]!==bar[key]).map(key=>[key,[prior[key],bar[key]]]))
      if(Object.keys(fields).length)quoteChanges.push({time:bar.time,fields})
    }
  }
  const prefix=history.filter(bar=>bar.time<spec.first)
  return {spec,program,source,rows,prefix,bars:[...prefix,...rows.map(row=>row.bar)],quoteChanges}
}

function compare(run,sample,scope=()=>undefined){
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={},excluded={}
  for(const [i,name] of sample.program.columns.entries()){
    const points=new Map(run.plots?.[name]?.map(row=>[row.time,row.value]))
    for(const {bar,values} of sample.rows){
      const reason=scope(bar,name,values)
      if(reason){
        const column=excluded[name]??={}
        column[reason]=(column[reason]??0)+1
        continue
      }
      record(checks,name,bar.time,values[i],points.get(bar.time))
      if(Number.isFinite(points.get(bar.time))&&Number.isFinite(values[i]))
        checks[name].maxError=Math.max(checks[name].maxError??0,Math.abs(points.get(bar.time)-values[i]))
    }
  }
  return {status:'model',totals:totals(Object.values(checks)),checks,excluded}
}

function matchedHistory(native,local){
  const localIndex=new Map(local.map((bar,i)=>[bar.time,i]))
  const start=native.findIndex(bar=>bar.time>=anchor)
  const localStart=local.findIndex(bar=>bar.time>=anchor)
  let contiguous=start>=0&&localStart>=0&&native[start].time===local[localStart].time
  let quotes=0,volumeSamples=0
  return new Map(native.map((bar,i)=>{
    const index=localIndex.get(bar.time),site=local[index]
    const aligned=same(bar,site,['time','closeTime','forming'])
    const prices=aligned&&same(bar,site,priceFields)
    if(i>=start)contiguous=contiguous&&prices&&index-localStart===i-start
    if(!prices||index!==localIndex.get(native[i-1]?.time)+1)quotes=volumeSamples=0
    if(prices)quotes++
    if(!prices||bar.volume!==site.volume)volumeSamples=0
    else if(i>=start&&(i-start)%7!==1&&(i-start)%7!==2)volumeSamples++
    return [bar.time,{site,aligned,prices,contiguous,quotes,volumeSamples}]
  }))
}

function siteScope(sample,local,weekly,siteWeekly,cutoff){
  if(sample.spec.timeframe==='60')return ()=> 'no-site-hourly-capture'
  const histories=matchedHistory(sample.bars,local)
  const requestHistory=matchedHistory(weekly,siteWeekly)
  const closedWeeks=weekly.filter(bar=>!bar.forming&&bar.closeTime<=cutoff)
  const closedSiteWeeks=siteWeekly.filter(bar=>!bar.forming&&bar.closeTime<=cutoff)
  return (bar,name)=>{
    const state=histories.get(bar.time)
    if(bar.closeTime>cutoff||bar.forming)return 'forming-or-after-cutoff'
    if(!state.site)return 'missing-site-bar'
    if(!state.aligned)return 'different-session'
    if(sample.program.kind==='cross'){
      const wanted=closedWeeks.findLast(week=>week.closeTime<=bar.closeTime)
      const actual=closedSiteWeeks.findLast(week=>week.closeTime<=bar.closeTime)
      if(!same(wanted,actual,['time','closeTime']))return 'different-source-boundary'
      const match=requestHistory.get(wanted.time)
      if(name.endsWith('_qvol'))return wanted.volume===actual.volume?undefined:'different-source-volume'
      if(/_(?:time|end)$/.test(name))return
      if(/_(?:open|high|low|close)$/.test(name))return match.prices?undefined:'different-source-prices'
      return match.contiguous?undefined:'different-source-history'
    }
    if(!state.contiguous||state.quotes<7)return 'different-price-history'
    if(name.endsWith('_vwma_x')&&state.volumeSamples<5)return 'different-volume-history'
  }
}

async function main(){
  const [dist,output,prior]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report destination')
  const manifest=await read(fixtureName), fixture=JSON.parse(manifest)
  const [warmBytes,siteBytes,calendarBytes,{createPineFeed}]=await Promise.all([
    read(fixture.warmup),read(fixture.siteArchive),read(fixture.calendar),import('../web/src/pine-feed.ts'),
  ])
  const warmup=await warmupSeries(warmBytes)
  const samples=await Promise.all(fixture.captures.map(spec=>loadSample(spec,fixture.programs[spec.program],warmup)))
  const weekly=samples.find(sample=>sample.program.kind==='source').bars
  const archive=JSON.parse(gunzipSync(siteBytes))
  const calendar=JSON.parse(calendarBytes)
  const cutoff=Date.parse(archive.cutoff+'T23:59:59.999+08:00')
  assert.ok(Number.isFinite(cutoff))
  const site=siteFeed(archive,calendar,createPineFeed)
  const hashes={native:sha(manifest),warmup:sha(warmBytes),site:sha(siteBytes),calendar:sha(calendarBytes)}
  const before=prior&&prior!=='--baseline'?JSON.parse(await readFile(prior,'utf8')):undefined
  if(before)assert.deepEqual(before.hashes,hashes,'Baseline inputs')
  try{
    const symbols=[...new Set(samples.map(sample=>sample.spec.symbol))]
    const metadata=new Map(await Promise.all(symbols.map(async symbol=>[symbol,await site.lookupSymbolInfo(symbol)])))
    const local=new Map(await Promise.all([...new Set(samples.filter(sample=>sample.spec.timeframe!=='60')
      .map(({spec})=>spec.symbol+'/'+spec.timeframe))].map(async key=>{
      const [symbol,timeframe]=key.split('/')
      return [key,await site.loadRange({symbol,timeframe,session:'regular',symbolInfo:metadata.get(symbol)},{})]
    })))
    const siteWeekly=local.get(requestTicker+'/1W')
    const feeds=bars=>['W','1W'].map(timeframe=>({symbol:requestTicker,timeframe,symbolInfo:metadata.get(requestTicker),bars}))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec,program,bars,source,prefix,quoteChanges}=sample
        const market={symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:metadata.get(spec.symbol)}
        const cross=program.kind==='cross'
        const localBars=local.get(spec.symbol+'/'+spec.timeframe)??[]
        const run=(inputs,secondary,mode,clock)=>executeChart(page,source,inputs,market,false,program.columns,
          cross?feeds(secondary):[],[],mode,{},[],{reads:cross,replayStartAt:clock})
        const replay=await run(bars,weekly,spec.closedLast?'static':'live',Date.parse(spec.captured))
        const native=compare(replay,sample)
        const siteRun=localBars.length?await run(localBars,siteWeekly,'static'):undefined
        const onSite=siteRun?compare(siteRun,sample,siteScope(sample,localBars,weekly,siteWeekly,cutoff)):
          {status:'not-captured',excluded:{'no-site-hourly-capture':spec.rows*program.columns.length}}
        cases.push({id:spec.id,version:program.version,timeframe:spec.timeframe,kind:program.kind,rows:spec.rows,
          prefix:prefix.length,quoteChanges,reads:replay.reads,native,site:onSite})
        const discrepancies=Object.fromEntries(Object.entries(native.checks??{}).filter(([,row])=>row.differences)
          .map(([name,row])=>[name,[row.differences,row.examples[0]]]))
        console.log(JSON.stringify({id:spec.id,native:native.totals??native,site:onSite.totals??onSite,discrepancies}))
      }
      const summary={native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
        site:totals(cases.flatMap(row=>row.site.totals?[row.site.totals]:[])),
        nativeModels:cases.filter(row=>row.native.status==='model').length,siteModels:cases.filter(row=>row.site.status==='model').length}
      const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,
        cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site.totals??row.site}))}
      await writeFile(output,JSON.stringify({runtime_sha256,fixture:fixtureName,hashes,cutoff:archive.cutoff,cases,summary,baseline},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(prior!=='--baseline'&&(summary.native.differences||summary.site.differences||summary.nativeModels!==samples.length||
        cases.some(row=>row.timeframe!=='60'&&!row.site.totals?.compared)))process.exitCode=1
    })
  }finally{site.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
