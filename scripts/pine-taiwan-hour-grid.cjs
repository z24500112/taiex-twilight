// node --experimental-strip-types scripts/pine-taiwan-hour-grid.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,sha,capture}=require('./pine-taiwan-price-sources.cjs')
const {parseGrid,nativeSeries,nativeSymbolInfo,feedsFor}=require('./pine-taiwan-price-grid.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {executeChart,withPineBrowser,parseChartExport}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages}=require('../web/tests/browser/pine-logs.cjs')

const keys=['time','closeTime','open','high','low','close','volume']
const venueDay=time=>new Date(time+8*3600_000).toISOString().slice(0,10)
const index=bars=>new Map(bars.map(b=>[b.time,b]))
const paired=(a,b)=>a&&b&&!b.forming&&keys.every(k=>Number.isFinite(a[k])&&a[k]===b[k])
const count=checks=>totals(Object.values(checks))
async function pinned(ref) {
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes
}

function logSample(messages,source,program,spec) {
  const meta=messages.filter(m=>m.startsWith('TWGRMETA|'))
  const frame=spec.timeframe==='1D'&&spec.version===5?'D':spec.timeframe
  assert.deepEqual(meta,['TWGRMETA|'+spec.symbol+'|'+frame+'|Asia/Taipei|regular|TWD'])
  const rows=parseGrid(messages,program.columns)
  const chart=[...rows.values()].filter(r=>r.slot==='self').map(r=>r.bar)
  assert.equal(rows.size,chart.length*(1+program.symbols.length))
  return {program,source,spec,meta:meta[0],rows,chart}
}

async function siteMarket(snapshot,cutoff,program) {
  const {createPineFeed}=await import('../web/src/pine-feed.ts')
  const rows=snapshot.dates[cutoff]
  const feed=createPineFeed(cutoff,async path=>{
    const {pathname,searchParams:q}=new URL(path,'http://localhost')
    const [,kind,key,sub]=pathname.split('/')
    if(kind==='instruments'&&q.get('date')===cutoff)return rows[key].instrument
    if(kind==='prices'&&q.get('end')===cutoff&&q.get('volume_basis')==='twse_non_block')return {items:rows[key].prices}
    if(kind==='realtime'&&key==='candles'&&q.get('date')===cutoff&&q.get('interval')==='60'&&q.get('include_closing_auction')==='false')
      return {items:rows[sub].hours??[]}
    if(kind==='pine-adjustments'&&q.get('end')===cutoff&&q.get('mode')==='default'){
      assert.ok(q.get('from')>='2026-08-01')
      return {items:rows[decodeURIComponent(key).split(':').pop()].adjustments.filter(e=>e.date>q.get('from'))}
    }
    throw Error('Missing or unexpected site input '+path)
  })
  try {
    const meta=new Map(),hour=new Map(),daily=new Map()
    for(const symbol of program.symbols){
      meta.set(symbol,await feed.lookupSymbolInfo(symbol))
      hour.set(symbol,await feed.loadRange({symbol,timeframe:'60'},{}))
      if(['TWSE_DLY:0050','TPEX:6488'].includes(symbol))daily.set(symbol,await feed.loadRange({symbol,timeframe:'1D'},{}))
    }
    return {meta,hour,daily}
  }finally{feed.destroy()}
}

function difference(a,b){
  if(!b)return ['unavailable']
  if(b.forming)return ['forming']
  return keys.filter(k=>a[k]!==b[k])
}

async function modernRun(page,sample,series,meta,independent) {
  const {spec,program,source,rows}=sample, symbol=spec.symbol
  const chart=series.get(symbol),lookup=new Map([...series].map(([s,bars])=>[s,index(bars)]))
  const run=await executeChart(page,source,chart,{symbol,timeframe:'60',symbolInfo:meta.get(symbol),session:'regular'},
    false,[],feedsFor('60',series,meta),[],'static',{},[],{logs:true,reads:true})
  const messages=pineMessages(run.logs,/^TWGR/)
  const actual=parseGrid(messages,program.columns),checks={},bySlot={},excluded={}
  function skip(reason,key,fields) {
    const row=excluded[reason]??={count:0,fields:{},examples:[]}
    row.count++
    for(const field of fields)row.fields[field]=(row.fields[field]??0)+1
    if(row.examples.length<4)row.examples.push({key,fields})
  }
  const chartIndex=lookup.get(symbol)
  for(const [key,expected] of rows) {
    const self=rows.get(expected.time+'/self')
    const slot=bySlot[expected.slot]??={symbol:expected.slot==='self'?symbol:program.symbols[Number(expected.slot.slice(1))],paired:0,checks:{}}
    if(independent){
      if(!paired(self.bar,chartIndex.get(self.time))){skip('chart input',key,difference(self.bar,chartIndex.get(self.time)));continue}
      if(!expected.symbol){skip('no native secondary payload',key,[]);continue}
      const site=lookup.get(expected.symbol).get(expected.bar.time)
      if(!paired(expected.bar,site)){skip('secondary input',key,difference(expected.bar,site));continue}
    }
    slot.paired++
    const result=actual.get(key)
    const compare=(name,value,got)=>{
      record(checks,name,key,value,got,(a,b)=>a===b)
      record(slot.checks,name,key,value,got,(a,b)=>a===b)
    }
    compare('symbol',expected.symbol,result?.symbol)
    if(!expected.symbol)continue
    for(const [k,v] of Object.entries(expected.bar))compare(k,v,result?.bar?.[k])
    for(const [k,v] of Object.entries(expected.values))compare(k,v,result?.values?.[k])
  }
  record(checks,'metadata',chart.at(-1).time,sample.meta,messages.find(m=>m.startsWith('TWGRMETA|')))
  for(const slot of Object.values(bySlot)){slot.totals=count(slot.checks);delete slot.checks}
  return {status:run.status,message:run.message,chartBars:chart.length,bySlot,excluded,checks,totals:count(checks)}
}

async function legacyRun(page,sample,chart,series,meta,dailyInputs,nativeDaily) {
  const {source,program,rows,spec}=sample
  const secondaries=feedsFor('1D',series,meta)
  const run=await executeChart(page,source,chart,{symbol:spec.symbol,timeframe:'60',symbolInfo:meta.get(spec.symbol),session:'regular'},
    false,program.columns,secondaries,[],'static',{},[],{reads:true})
  const outputs=program.columns.map(c=>new Map(run.plots?.[c]?.map(p=>[p.time,p.value])))
  const chartIndex=index(chart), checks={},excluded={},pairedCounts={chart:0,etf:0,tpex:0}
  const pools=new Map(program.symbols.map(s=>[s,new Map(series.get(s).map((b,i)=>[venueDay(b.time),i]))]))
  for(const {bar,values} of rows){
    if(!paired(bar,chartIndex.get(bar.time))){excluded.chart=(excluded.chart??0)+1;continue}
    pairedCounts.chart++
    // Both possible daily inputs must match. Legacy security() can read the
    // current or preceding daily result on an hourly bar depending on version.
    const matched=program.symbols.map((symbol,j)=>{
      const day=venueDay(bar.time), n=dailyInputs.get(symbol).get(day),i=pools.get(symbol).get(day)
      // The original daily logger emits the dataset's first bar, then the
      // last 60. Only two adjacent bars inside that tail are a known pair.
      if(n==null||i==null||i<1||n<2)return false
      const expected=nativeDaily.get(symbol),site=series.get(symbol)
      const equal=paired(expected[n],site[i])&&paired(expected[n-1],site[i-1])
      if(equal)pairedCounts[j?'tpex':'etf']++
      return equal
    })
    for(const [i,name] of program.columns.entries()){
      const field=name.split('_').at(-1)
      if((field==='ETF'||field==='ETFR')&&!matched[0]||field==='TP'&&!matched[1]){
        excluded[field]=(excluded[field]??0)+1;continue
      }
      record(checks,name,bar.time,values[i],outputs[i].get(bar.time),(a,b)=>a===b)
    }
  }
  return {status:run.status,message:run.message,reads:run.reads,paired:pairedCounts,excluded,checks,totals:count(checks)}
}

function compareExports(previous,current){
  const observations={overlap:0,identical:0,changed:[]}
  for(const [key,before] of previous.rows){
    const after=current.rows.get(key)
    if(!after)continue
    observations.overlap++
    if(JSON.stringify(before)===JSON.stringify(after)){observations.identical++;continue}
    const fields=(a,b)=>Object.fromEntries(Object.keys({...a,...b}).filter(k=>a?.[k]!==b?.[k]).map(k=>[k,[a?.[k]??null,b?.[k]??null]]))
    observations.changed.push({key,symbol:[before.symbol,after.symbol],inputs:fields(before.bar,after.bar),outputs:fields(before.values,after.values)})
  }
  return observations
}

async function residualReplays(page,fixture,local,meta,clockBars){
  const symbol='TWSE_DLY:0050', samples=[]
  for(const ref of fixture.residuals){
    const raw=gunzipSync(await pinned(ref)), source=(await input(ref.program)).toString('utf8')
    assert.equal(sha(raw),ref.csv_sha256)
    assert.equal(sha(source),ref.source_sha256)
    const rows=parseChartExport(raw,ref.columns,{includeVolume:false})
    assert.equal(rows.length,ref.rows)
    samples.push({ref,source,rows})
  }
  const detail=samples[1], daily=new Map(),remoteByTime=new Map()
  const simple=samples[0], shared=simple.ref.columns.length
  assert.deepEqual(detail.ref.columns.slice(0,shared),simple.ref.columns)
  for(const sample of samples.slice(2)){
    assert.deepEqual(sample.ref.columns,detail.ref.columns)
    assert.deepEqual(sample.rows,detail.rows)
  }
  for(const [i,{bar,values}] of detail.rows.entries()){
    assert.deepEqual(simple.rows[i],{bar,values:values.slice(0,shared)})
    const [time,volume,close,tick,price,product,quotient,start,end,open,high,low,quantity]=values
    assert.equal(time,bar.time)
    assert.equal(tick,meta.get(symbol).mintick)
    assert.ok([price,product,quotient].every(Number.isFinite))
    const clock=clockBars.get(time)
    assert.ok(clock&&clock.volume===volume&&['open','high','low','close'].every(k=>clock[k]===bar[k]))
    const remote={time:start,closeTime:end,open,high,low,close,volume:quantity}
    if(daily.has(start))assert.deepEqual(daily.get(start),remote)
    daily.set(start,remote)
    remoteByTime.set(time,remote)
  }
  const result=[]
  for(const {ref,source,rows} of samples){
    const item={program:ref.program}
    for(const lane of ['native','independent']){
      const native=lane==='native',chart=native?rows.map(r=>clockBars.get(r.bar.time)):local.hour.get(fixture.chart)
      const bars=native?[...daily.values()].sort((a,b)=>a.time-b.time):local.daily.get(symbol)
      const info=native?meta:local.meta
      const run=await executeChart(page,source,chart,{symbol:fixture.chart,timeframe:'60',symbolInfo:info.get(fixture.chart),
        session:'regular'},false,ref.columns,feedsFor('1D',new Map([[symbol,bars]]),info))
      const output=ref.columns.map(name=>new Map(run.plots?.[name]?.map(p=>[p.time,p.value])))
      const hourly=index(chart),secondary=index(bars),checks={},excluded={chart:0,secondary:0}
      let matched=0,nonzeroProduct=0,nonzeroQuotient=0
      for(const {bar,values} of rows){
        const remote=remoteByTime.get(bar.time)
        if(!paired(clockBars.get(bar.time),hourly.get(bar.time))){excluded.chart++;continue}
        if(!paired(remote,secondary.get(remote.time))){excluded.secondary++;continue}
        matched++
        if(values[ref.columns.indexOf('RES_PRODUCT')]!==0)nonzeroProduct++
        if(values[ref.columns.indexOf('RES_QUOTIENT')]!==0)nonzeroQuotient++
        ref.columns.forEach((name,i)=>record(checks,name,bar.time,values[i],output[i].get(bar.time),(a,b)=>a===b))
      }
      item[lane]={status:run.status,message:run.message,matched,nonzeroProduct,nonzeroQuotient,excluded,checks,totals:count(checks)}
    }
    result.push(item)
  }
  return result
}

async function main(){
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out)
  const file='pine-tv-taiwan-hour-grid-20261127.json', bytes=await input(file), f=JSON.parse(bytes)
  const base=JSON.parse(await pinned(f.programs)), site=JSON.parse(gunzipSync(await pinned(f.site)))
  const clocks=JSON.parse(await pinned(f.clock)), clockRef=clocks.captures.find(c=>c.version===6&&c.kind==='chart'&&c.timeframe==='60')
  const clockBars=index((await capture(clockRef)).map(r=>({...r.bar,closeTime:r.values[0],volume:r.values[1]})))
  const samples=[],repeats=[]
  for(const item of f.captures){
    const raw=gunzipSync(await pinned(item)),full=(await input(item.program)).toString('utf8'), program=base.sources['v'+item.version]
    assert.equal(sha(raw),item.csv_sha256)
    assert.equal(program.file,item.program)
    if(item.source_bytes==='no-terminal-LF'){
      assert.equal(sha(full.slice(0,-1)),item.source_sha256)
      const repeat=f.captures.find(c=>c.source_bytes==='archive-bytes'&&c.version===item.version&&c.timeframe===item.timeframe)
      repeats.push({version:item.version,timeframe:item.timeframe,identicalExport:item.csv_sha256===repeat.csv_sha256})
      continue
    }
    assert.equal(sha(full),item.source_sha256)
    const spec={...item,symbol:f.chart,kind:'grid',format:item.version<=4?'chart-csv':'pine-logs'}
    if(item.version<=4){
      const rows=parseChartExport(raw,program.columns,{includeVolume:false})
      assert.equal(rows.length,300)
      for(const {bar,values} of rows){
        const clock=clockBars.get(bar.time)
        assert.ok(clock&&['open','high','low','close'].every(k=>clock[k]===bar[k])&&values[0]===bar.time&&values[1]===clock.volume)
        Object.assign(bar,{volume:values[1],closeTime:clock.closeTime})
      }
      samples.push({spec,source:full,program,rows,chart:rows.map(r=>r.bar)})
    } else samples.push(logSample(messagesFromCSV(raw.toString('utf8')),full,program,spec))
  }
  const prior=base.captures.find(r=>r.id==='grid-2330-60-v6'),oldBytes=gunzipSync(await input(prior.file))
  assert.equal(sha(oldBytes),prior.csv_sha256)
  const oldSource=(await input(base.sources.v6.file)).toString('utf8').trimEnd()
  assert.equal(sha(oldSource),base.sources.v6.sha256)
  const old=logSample(messagesFromCSV(oldBytes.toString()),oldSource,base.sources.v6,prior)
  const daily=samples.find(r=>r.spec.timeframe==='1D'),dailySeries=nativeSeries(daily)
  const dailyIndices=new Map([...dailySeries].map(([s,b])=>[s,new Map(b.map((r,i)=>[venueDay(r.time),i]))]))
  const current=await siteMarket(site,f.cutoff,base.sources.v6),previous=await siteMarket(site,base.cutoff,base.sources.v6)
  const availability=JSON.parse(await pinned(f.siteCoverage))
  assert.equal(availability.through,f.cutoff)
  assert.deepEqual(availability.days.map(row=>row.symbol).sort(),base.sources.v6.symbols.map(s=>s.split(':').at(-1)).sort())
  const report={fixture:file,fixture_sha256:sha(bytes),site:f.site,siteCoverage:f.siteCoverage,clock:f.clock,original:f.programs,repeats,cases:[]}
  report.exportChanges=compareExports(old,samples.find(s=>s.spec.version===6&&s.spec.timeframe==='60'))
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256=hash
    report.residuals=await residualReplays(page,f,current,nativeSymbolInfo([daily],base),clockBars)
    for(const sample of [old,...samples.filter(r=>r!==daily)]){
      const {spec}=sample, cutoff=sample===old?base.cutoff:f.cutoff,local=sample===old?previous:current
      let native,independent
      if(spec.version>=5){
        const series=nativeSeries(sample);series.set(f.chart,sample.chart)
        const meta=nativeSymbolInfo([sample],base)
        native=await modernRun(page,sample,series,meta,false)
        independent=await modernRun(page,sample,local.hour,local.meta,true)
      }else{
        const sources=new Map(sample.program.symbols.map(s=>[s,dailySeries.get(s)]))
        const meta=nativeSymbolInfo([daily],base)
        native=await legacyRun(page,sample,sample.chart,sources,meta,dailyIndices,dailySeries)
        independent=await legacyRun(page,sample,local.hour.get(f.chart),local.daily,local.meta,dailyIndices,dailySeries)
      }
      report.cases.push({version:spec.version,cutoff,native,independent})
      console.log(spec.version,cutoff,native.status,native.totals,independent.status,independent.totals)
    }
  })
  const runs=[...report.cases,...report.residuals]
  report.totals=Object.fromEntries(['native','independent'].map(k=>[k,totals(runs.map(c=>c[k].totals))]))
  report.passed=report.repeats.every(r=>r.identicalExport)&&report.exportChanges.changed.every(r=>Object.keys(r.inputs).length>0)&&
    runs.every(c=>[c.native,c.independent].every(r=>r.status==='model'&&r.totals.compared>0&&!r.totals.differences))
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  if(!report.passed)process.exitCode=1
}
main().catch(err=>{console.error(err);process.exitCode=1})
