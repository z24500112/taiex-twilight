// Usage: node --experimental-strip-types scripts/pine-taiwan-oscillators.cjs <preview> <report> [--baseline | earlier report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {marketOf,record,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs}=require('./pine-taiwan-replay.cjs')

const fixtureName='pine-tv-taiwan-oscillators-20261125.json'
const clockFixture='pine-tv-taiwan-trend-events-20261125.json'
const siteArchive='pine-site-taiwan-trend-events-20261124.json.gz'
const priorDay='pine-site-taiwan-plot-offset-20261124.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(path.join(replayInputs,name))
const inputs=['time','closeTime','high','low','close']

async function loadRows(spec,names){
  const bytes=gunzipSync(await read(spec.file))
  assert.equal(sha(bytes),spec.csv_sha256,spec.file)
  const rows=parseChartExport(bytes,names,{allowExtra:true})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return rows
}

async function loadSource(program){
  const bytes=await read(program.file)
  assert.equal(sha(bytes),program.sha256,program.file)
  return bytes.toString('utf8')
}

async function loadClocks(bytes,frames=['1D','1M']){
  const {captures}=JSON.parse(bytes)
  return new Map(await Promise.all(frames.map(async timeframe=>{
    const spec=captures.find(c=>c.timeframe===timeframe&&c.version===6)
    const rows=await loadRows(spec,['TTE_TIME_CLOSE'])
    return [timeframe,rows.map(({bar,values})=>({...bar,closeTime:values[0]}))]
  })))
}

async function loadSample(spec,fixture,clocks){
  const [rows,source]=await Promise.all([loadRows(spec,spec.names),loadSource(fixture.sources[spec.program])])
  const clock=clocks.get(spec.timeframe)
  const first=clock.findIndex(bar=>bar.time===spec.first)
  assert.notEqual(first,-1,spec.id)
  for(const [i,{bar}] of rows.entries()){
    const reference=clock[first+i]
    assert.ok(reference?.closeTime>bar.time,spec.id+' '+bar.time)
    for(const key of ['time','open','high','low','close','volume'])assert.equal(bar[key],reference[key],spec.id+' '+key+' '+bar.time)
    bar.closeTime=reference.closeTime
  }
  return {spec,source,rows,prefix:clock.slice(0,first),market:marketOf({...fixture,...spec})}
}

function compare(run,sample,eligible){
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={},excluded={}
  for(const [j,name] of sample.spec.names.entries()){
    const points=new Map(run.plots?.[name]?.map(point=>[point.time,point.value]))
    for(const [i,{bar,values}] of sample.rows.entries()){
      const reason=eligible(i,name)
      if(reason){
        excluded[name]??={}
        excluded[name][reason]=(excluded[name][reason]??0)+1
        continue
      }
      record(checks,name,bar.time,values[j],points.get(bar.time))
    }
  }
  return {status:'model',totals:totals(Object.values(checks)),checks,excluded}
}

function siteScope(sample,local,fixture,cutoff){
  const {spec,rows,prefix}=sample
  const localIndex=new Map(local.map((bar,i)=>[bar.time,i]))
  const start=spec.kind==='ratio'?fixture.ratioStart:fixture.oscillatorStart[spec.timeframe]
  const native=[...prefix,...rows.map(({bar})=>bar)]
  const firstLocal=local.findIndex(bar=>bar.time>=start)
  const firstNative=native.findIndex(bar=>bar.time>=start)
  const knownStart=firstLocal>=0 && firstNative>=0 && local[0].time<start && native[0].time<start
  let closePrefix=knownStart, rangePrefix=knownStart
  let sharedQuotes=0, sharedSparseQuotes=0
  const siteRows=new Map()
  const same=(a,b,keys)=>a&&b&&keys.every(key=>sameNumericValue(a[key],b[key]))
  const equivalentQuote=(a,b)=>same(a,b,inputs)
  for(const [i,bar] of native.entries()){
    const li=localIndex.get(bar.time), onSite=local[li]
    const aligned=onSite?.closeTime===bar.closeTime && !onSite.forming && bar.closeTime<=cutoff
    const matching=aligned&&equivalentQuote(bar,onSite)
    const previous=localIndex.get(native[i-1]?.time)
    if(i>=firstNative){
      const continuous=li!==undefined && li-firstLocal===i-firstNative
      closePrefix=closePrefix&&aligned&&continuous&&same(bar,onSite,['close'])
      rangePrefix=rangePrefix&&matching&&continuous
    }
    const joined=matching && (sharedQuotes===0 || previous===li-1)
    if(!joined)sharedQuotes=sharedSparseQuotes=0
    if(matching){
      sharedQuotes++
      const localDate=new Date(bar.time+8*3600000)
      if((localDate.getUTCDate()+localDate.getUTCHours()+localDate.getUTCMinutes())%7!==2)sharedSparseQuotes++
    }
    siteRows.set(bar.time,{li,aligned,matching,previous,closePrefix,rangePrefix,sharedQuotes,sharedSparseQuotes})
  }
  return (index,name)=>{
    const bar=rows[index].bar, state=siteRows.get(bar.time)
    if(bar.closeTime>cutoff)return 'open-bar'
    if(state.li===undefined)return 'missing-site-bar'
    if(!state.aligned)return 'different-session'
    const code=name.slice(4)
    if(code.startsWith('RATIO_') || code==='STOCH_FLAT')return
    if(code==='RSI_FLAT'){
      if(bar.time<start || state.li-firstLocal>=4 || knownStart)return
      return 'missing-initial-history'
    }
    if(code==='ATR7')return 'missing-initial-history'
    if(code==='ATR1'){
      const prior=native[prefix.length+index-1]
      if(state.li>0 && state.previous===state.li-1 && same(prior,local[state.li-1],['close']) &&
        same(bar,local[state.li],['high','low']))return
      return 'different-price-input'
    }
    if(bar.time<start)return
    if(code==='RSI_INPUT')return knownStart && state.li-firstLocal===prefix.length+index-firstNative ? undefined : 'missing-initial-history'
    if(code==='RSI1'){
      const prior=native[prefix.length+index-1]
      if(prior?.time<start && local[state.li-1]?.time<start)return
      if(state.li>0 && state.previous===state.li-1 && same(prior,local[state.li-1],['close']) &&
        same(bar,local[state.li],['close']))return
      return 'different-price-input'
    }
    if(code==='STOCH7' || code==='STOCH_SPARSE'){
      if(state.rangePrefix || (code==='STOCH7'?state.sharedQuotes>=7:state.sharedSparseQuotes>=5))return
      return 'different-price-history'
    }
    return state.closePrefix ? undefined : knownStart ? 'different-price-history' : 'missing-initial-history'
  }
}

function nativeScope(sample,cutoff){
  const {spec,rows}=sample
  return (i,name)=>{
    if(rows[i].bar.closeTime>cutoff)return 'open-bar'
    if(spec.timeframe==='1D' && (name==='TRS_ATR7'||name==='TRS_RSI_INPUT'))return 'missing-initial-history'
  }
}

function runSource(page,sample,bars,calendars){
  return executeChart(page,sample.source,bars,sample.market,false,sample.spec.names,[],[],'static',{},[],{calendars})
}

async function checkDiagnostics(page,fixture,sample){
  const diagnostics=[]
  for(const expected of fixture.diagnostics){
    const source=await loadSource(fixture.sources[expected.program])
    const result=await executeChart(page,source,sample.rows.slice(-8).map(r=>r.bar),sample.market)
    const message=result.message??''
    const site={status:result.status,phase:result.prepared?'runtime':'compile',message}
    const detail=expected.version===4?/Unknown argument 'source'/.test(message):/ta\.rsi.+length.+badLength.+series int.+simple int/.test(message)
    const matched=site.status==='diagnostic'&&site.phase==='compile'&&detail
    const normalized=message.replace(/Pine Script v4 Error at @L\d+:C\d+: /,'')
    const exact=matched&&normalized===`第 ${expected.line} 行，第 ${expected.column} 欄：${expected.message}`
    diagnostics.push({expected,site,matched,exact})
    console.log(JSON.stringify({program:expected.program,site,matched,exact}))
  }
  return diagnostics
}

async function main(){
  const [dist,out,prior]=process.argv.slice(2)
  assert.ok(dist&&out,'Pass a preview and a report path')
  const [manifest,clockBytes,siteBytes,extraBytes,{createPineFeed}]=await Promise.all([
    read(fixtureName),read(clockFixture),read(siteArchive),read(priorDay),import('../web/src/pine-feed.ts'),
  ])
  const fixture=JSON.parse(manifest), snapshots=JSON.parse(gunzipSync(siteBytes)), extra=JSON.parse(extraBytes)
  const cutoff=Date.parse(extra.date+'T23:59:59.999+08:00')
  const clocks=await loadClocks(clockBytes)
  const samples=await Promise.all(fixture.captures.map(spec=>loadSample(spec,fixture,clocks)))
  assert.ok(samples.filter(s=>s.spec.timeframe==='1M').every(s=>s.spec.first===fixture.monthly_origin))
  assert.ok(samples.filter(s=>s.spec.timeframe==='1D').every(s=>s.prefix.length))
  const hashes={native:sha(manifest),clocks:sha(clockBytes),site:sha(siteBytes),daily:sha(extraBytes)}
  snapshots.files['2330-days.csv']=snapshots.files['2330-days.csv'].trimEnd()+'\n'+
    ['2330',extra.date,extra.open,extra.high,extra.low,extra.close,extra.non_block_volume,extra.market].join(',')+'\n'
  const {feed,calendars}=await siteFeedFromInputs(async name=>snapshots.files[name],fixture,createPineFeed,extra.date)
  try{
    const byTimeframe=new Map(await Promise.all([...clocks.keys()].map(async timeframe=>
      [timeframe,await feed.loadRange({symbol:fixture.symbol,timeframe},{})])))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      const nativeErrors=[]
      for(const sample of samples){
        const {spec,prefix,rows}=sample
        const local=byTimeframe.get(spec.timeframe).filter(bar=>bar.time<=spec.last)
        if(spec.native_error){
          assert.ok(rows.every(row=>row.values.every(value=>value===null)),spec.id)
          const result=await runSource(page,sample,local,calendars)
          nativeErrors.push({id:spec.id,expected:spec.native_error,site:{
            status:result.status,phase:result.prepared?'runtime':'compile',message:result.message??null}})
          continue
        }
        const bars=[...prefix,...rows.map(r=>r.bar)].map(bar=>bar.closeTime>cutoff?{...bar,forming:true}:bar)
        const native=compare(await runSource(page,sample,bars,calendars),sample,nativeScope(sample,cutoff))
        const site=compare(await runSource(page,sample,local,calendars),sample,siteScope(sample,local,fixture,cutoff))
        cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,kind:spec.kind,rows:rows.length,prefix:prefix.length,native,site})
        const differences=Object.fromEntries(Object.entries(native.checks??{}).filter(([,x])=>x.differences).map(([key,x])=>[key,x.examples[0]]))
        console.log(JSON.stringify({id:spec.id,native:native.totals??native,site:site.totals??site,differences}))
      }
      const diagnostics=await checkDiagnostics(page,fixture,samples.find(s=>s.spec.timeframe==='1D'))
      const summary={
        native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
        site:totals(cases.flatMap(row=>row.site.totals?[row.site.totals]:[])),
        diagnostics:diagnostics.filter(row=>row.matched).length,exactDiagnostics:diagnostics.filter(row=>row.exact).length,
      }
      const before=prior&&prior!=='--baseline'?JSON.parse(await readFile(prior,'utf8')):null
      if(before)assert.deepEqual(before.hashes,hashes)
      const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,diagnostics:before.diagnostics,
        cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site.totals??row.site}))}
      await writeFile(out,JSON.stringify({runtime_sha256,hashes,fixture:fixtureName,cutoff:extra.date,cases,nativeErrors,diagnostics,summary,baseline},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(prior!=='--baseline'&&(summary.native.differences||summary.site.differences||summary.diagnostics!==diagnostics.length||
        cases.some(row=>!row.native.totals?.compared||!row.site.totals?.compared)))process.exitCode=1
    })
  }finally{feed.destroy()}
}
module.exports={loadRows,loadSource,loadClocks,loadSample,compare}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
