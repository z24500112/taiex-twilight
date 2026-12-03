// Usage: node --experimental-strip-types scripts/pine-taiwan-bands.cjs <preview> <report> [--baseline | earlier report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {marketOf,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs}=require('./pine-taiwan-replay.cjs')
const {loadSource,loadClocks,loadSample,compare}=require('./pine-taiwan-oscillators.cjs')

const fixtureName='pine-tv-taiwan-bands-20261125.json'
const clockFixture='pine-tv-taiwan-trend-events-20261125.json'
const siteArchive='pine-site-taiwan-trend-events-20261124.json.gz'
const priorDay='pine-site-taiwan-plot-offset-20261124.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(path.join(replayInputs,name))
const same=(left,right,...fields)=>!!left&&!!right&&fields.every(field=>sameNumericValue(left[field],right[field]))
const gated=bar=>{const local=new Date(bar.time+8*3600000);return (local.getUTCDate()+local.getUTCHours()+local.getUTCMinutes())%7!==2}

function histories(native,local,start){
  const localAt=new Map(local.map((bar,i)=>[bar.time,i]))
  const firstNative=native.findIndex(bar=>bar.time>=start),firstLocal=local.findIndex(bar=>bar.time>=start)
  const knownStart=firstNative>0&&firstLocal>0
  let closeChain=knownStart
  let rangeChain=knownStart&&same(native[firstNative-1],local[firstLocal-1],'time','closeTime','close')
  let shared=0,sharedSparse=0
  return new Map(native.map((bar,i)=>{
    const j=localAt.get(bar.time),site=local[j]
    const aligned=same(bar,site,'time','closeTime')&&!site.forming
    const close=aligned&&same(bar,site,'close')
    const range=close&&same(bar,site,'high','low')
    const prior=localAt.get(native[i-1]?.time)
    if(!close||j!==prior+1)shared=sharedSparse=0
    if(i>=firstNative&&bar.time>=start){
      const continuous=j!==undefined&&j-firstLocal===i-firstNative
      closeChain=closeChain&&close&&continuous
      rangeChain=rangeChain&&range&&continuous
      if(close){
        shared++
        if(gated(bar))sharedSparse++
      }
    }
    return [bar.time,{aligned,site,close,range,closeChain,rangeChain,shared,sharedSparse}]
  }))
}

function chartScope(sample,local,fixture,cutoff){
  const {spec,prefix,rows}=sample
  const start=fixture.start[spec.timeframe]
  const match=histories([...prefix,...rows.map(r=>r.bar)],local,start)
  return (i,name)=>{
    const bar=rows[i].bar,state=match.get(bar.time)
    if(bar.closeTime>cutoff)return 'open-bar'
    if(!state.site)return 'missing-site-bar'
    if(!state.aligned)return 'different-session'
    const id=name.slice(4)
    if(id.startsWith('KC_FULL_'))return 'missing-initial-history'
    if(bar.time<start)return
    if(id.startsWith('KC'))return state.rangeChain?undefined:'different-range-history'
    if(state.closeChain)return
    if(id==='CCI_ZERO'||id==='BBW_ZERO')return 'missing-initial-history'
    if(id==='BB_TIGHT'&&state.shared>=5)return
    if((id==='CCI'||id.startsWith('BB'))&&state.sharedSparse>=(id.startsWith('BB_DYNAMIC_')?6:5))return
    return 'different-price-history'
  }
}

function tupleScope(sample,local,cutoff){
  const byTime=new Map(local.map((bar,i)=>[bar.time,i]))
  const matched=new Map()
  let previous=-1
  const calls=[0,0]
  for(const bar of [...sample.prefix,...sample.rows.map(row=>row.bar)]){
    const index=byTime.get(bar.time),site=local[index]
    const physical=same(bar,site,'time','closeTime','open','high','low','close')
    if(index!==previous+1||!physical)calls.fill(0)
    previous=index
    if(!physical){matched.set(bar.time,'different-bar');continue}
    const condition=bar.close>bar.open
    const slot=condition?0:1
    calls[slot]++
    const sufficient=sample.spec.kind==='tuple-literal'||calls[slot]>=(condition?5:7)
    if(!sufficient)matched.set(bar.time,'missing-branch-history')
  }
  return (i)=>sample.rows[i].bar.closeTime>cutoff?'open-bar':matched.get(sample.rows[i].bar.time)
}

function closedWeeks(weekly,cutoff){
  return weekly.filter(bar=>bar.closeTime<=cutoff&&!bar.forming)
}

function requestScope(sample,local,weekly,localWeekly,fixture,cutoff){
  const toDay=new Map(local.map(bar=>[bar.time,bar])),start=fixture.start['1W']
  const nativeWeeks=closedWeeks(weekly,cutoff),siteWeeks=closedWeeks(localWeekly,cutoff)
  const match=histories(nativeWeeks,siteWeeks,start)
  const forming=weekly.find(bar=>bar.closeTime>cutoff)
  return (i,name)=>{
    const {bar}=sample.rows[i],site=toDay.get(bar.time)
    if(bar.closeTime>cutoff||forming&&bar.time>=forming.time)return 'open-request-bar'
    if(!site)return 'missing-site-bar'
    if(!same(bar,site,'time','closeTime'))return 'different-session'
    const request=nativeWeeks.findLast(week=>week.closeTime<=bar.closeTime)
    const siteRequest=siteWeeks.findLast(week=>week.closeTime<=site.closeTime)
    if(!same(request,siteRequest,'time','closeTime','close'))return 'different-request-bar'
    if(/_(WOPEN|WCLOSE)$/.test(name)||request.time<start||match.get(request.time).closeChain)return
    return 'different-request-history'
  }
}

function nativeScope(sample,weekly,cutoff){
  const {spec,rows}=sample
  const forming=weekly.find(bar=>bar.closeTime>cutoff)
  return (i,name)=>{
    const bar=rows[i].bar
    if(bar.closeTime>cutoff||spec.kind==='cross'&&forming&&bar.time>=forming.time)return 'open-bar'
    if(spec.timeframe!=='1M'&&name.startsWith('TCB_KC_FULL_'))return 'missing-initial-history'
  }
}

const marked=(bars,cutoff)=>bars.map(bar=>bar.closeTime>cutoff?{...bar,forming:true}:bar)

function runSource(page,sample,bars,calendars,weekly=[]){
  const feeds=weekly.length?['W','1W'].map(timeframe=>({symbol:sample.market.symbol,timeframe,bars:weekly})):[]
  return executeChart(page,sample.source,bars,sample.market,false,sample.spec.names,feeds,[],'static',{},[],{calendars,reads:weekly.length>0})
}

async function diagnose(page,fixture,sample){
  const rows=[]
  for(const expected of fixture.diagnostics){
    const source=await loadSource(fixture.sources[expected.program])
    const result=await executeChart(page,source,sample.rows.slice(-24).map(row=>row.bar),sample.market)
    const message=result.message??''
    const actual={status:result.status,phase:result.prepared?'runtime':'compile',message}
    const normalized=message.replace(/Pine Script v4 Error at @L\d+:C\d+: /,'')
    const matched=actual.status==='diagnostic'&&actual.phase==='compile'&&
      normalized===`第 ${expected.line} 行，第 ${expected.column} 欄：${expected.message}`
    rows.push({expected,actual,matched})
    console.log(JSON.stringify({program:expected.program,actual,matched}))
  }
  return rows
}

async function main(){
  const [dist,out,prior]=process.argv.slice(2)
  assert.ok(dist&&out,'Pass a preview and a report path')
  const [manifest,clockBytes,siteBytes,extraBytes,{createPineFeed}]=await Promise.all([
    read(fixtureName),read(clockFixture),read(siteArchive),read(priorDay),import('../web/src/pine-feed.ts'),
  ])
  const fixture=JSON.parse(manifest),snapshot=JSON.parse(gunzipSync(siteBytes)),extra=JSON.parse(extraBytes)
  const cutoff=Date.parse(extra.date+'T23:59:59.999+08:00')
  const clocks=await loadClocks(clockBytes,[...new Set(fixture.captures.map(spec=>spec.timeframe))])
  const weekly=clocks.get('1W')
  const samples=await Promise.all(fixture.captures.map(spec=>loadSample(spec,fixture,clocks)))
  const hashes={native:sha(manifest),clocks:sha(clockBytes),site:sha(siteBytes),daily:sha(extraBytes)}
  snapshot.files['2330-days.csv']=snapshot.files['2330-days.csv'].trimEnd()+'\n'+
    ['2330',extra.date,extra.open,extra.high,extra.low,extra.close,extra.non_block_volume,extra.market].join(',')+'\n'
  const {feed,calendars}=await siteFeedFromInputs(async name=>snapshot.files[name],fixture,createPineFeed,extra.date)
  try{
    const local=new Map(await Promise.all([...clocks.keys()].map(async tf=>[tf,await feed.loadRange({symbol:fixture.symbol,timeframe:tf},{})])))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {spec,rows,prefix}=sample
        const siteBars=local.get(spec.timeframe).filter(bar=>bar.time<=spec.last)
        const cross=spec.kind==='cross'
        const eligible=cross?requestScope(sample,siteBars,weekly,local.get('1W'),fixture,cutoff):
          spec.kind.startsWith('tuple-')?tupleScope(sample,siteBars,cutoff):chartScope(sample,siteBars,fixture,cutoff)
        const bars=marked([...prefix,...rows.map(r=>r.bar)],cutoff)
        const nativeRun=await runSource(page,sample,bars,calendars,cross?marked(weekly,cutoff):[])
        const siteRun=await runSource(page,sample,siteBars,calendars,cross?local.get('1W'):[])
        const native=compare(nativeRun,sample,nativeScope(sample,weekly,cutoff))
        const site=compare(siteRun,sample,eligible)
        cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,kind:spec.kind,rows:rows.length,prefix:prefix.length,native,site})
        if(cross)cases.at(-1).reads={native:nativeRun.reads,site:siteRun.reads}
        const differences=Object.fromEntries(Object.entries(native.checks??{}).filter(([,x])=>x.differences).map(([key,x])=>[key,[x.differences,x.examples[0]]]))
        console.log(JSON.stringify({id:spec.id,native:native.totals??native,site:site.totals??site,differences,...(cross&&{reads:nativeRun.reads})}))
      }
      const diagnostics=await diagnose(page,fixture,samples[0])
      const summary={
        native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
        site:totals(cases.flatMap(row=>row.site.totals?[row.site.totals]:[])),
        diagnosticsMatched:diagnostics.filter(row=>row.matched).length,
      }
      const before=prior&&prior!=='--baseline'?JSON.parse(await readFile(prior,'utf8')):null
      if(before)assert.deepEqual(before.hashes,hashes)
      const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,diagnostics:before.diagnostics,
        cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site.totals??row.site}))}
      await writeFile(out,JSON.stringify({runtime_sha256,hashes,fixture:fixtureName,cutoff:extra.date,cases,diagnostics,summary,baseline},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(prior!=='--baseline'&&(summary.native.differences||summary.site.differences||summary.diagnosticsMatched!==fixture.diagnostics.length||
        cases.some(row=>!row.native.totals?.compared||!row.site.totals?.compared)))process.exitCode=1
    })
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
