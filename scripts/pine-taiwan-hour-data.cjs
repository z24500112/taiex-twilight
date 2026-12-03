// node --experimental-strip-types scripts/pine-taiwan-hour-data.cjs <preview> <API receipt> <report> [--baseline | earlier report]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')

const fixtureName='pine-tv-taiwan-hour-data-20261125.json'
const prices=['open','high','low','close'], quotes=[...prices,'volume']
const clocks=['time','closeTime'], inputFields=[...clocks,...quotes]
const firstFields=['minutes','first_minute','last_minute_end']
const children={minute_open:'open',minute_high:'high',minute_low:'low',minute_close:'close',minute_volume:'volume'}
const childFields=[...firstFields,...Object.keys(children)]
const sha=value=>createHash('sha256').update(value).digest('hex')
const read=name=>readFile(join(replayInputs,name))
const byTime=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const ticker=symbol=>symbol.split(':')[1]
const aligned=(a,b)=>!!a&&!!b&&clocks.every(key=>a[key]===b[key])
const same=(a,b,fields)=>aligned(a,b)&&fields.every(key=>a[key]===b[key])
const nativeState={forming:false,session:'regular',missing:false,gapBefore:false}
const parseNumber=text=>text==='NaN'?null:Number(text)

function minuteLogs(logs){
  const bars=[], metadata=[]
  for(const line of logs){
    if(line.startsWith('TWHMETA|')){metadata.push(line);continue}
    if(!line.startsWith('TWHMIN|'))continue
    const fields=line.slice(7).split(',').map(parseNumber)
    assert.equal(fields.length,8,line)
    assert.ok(fields.every(n=>n===null||Number.isFinite(n)),line)
    const [time,closeTime,open,high,low,close,volume,regular]=fields
    assert.ok(time>(bars.at(-1)?.time??0)&&closeTime>time,line)
    bars.push({...nativeState,time,closeTime,open,high,low,close,volume,regular})
  }
  return {bars,metadata}
}

async function capture(fixture,spec){
  const program=fixture.sources[spec.program]
  const [source,packed]=await Promise.all([read(program.file),read(spec.file)])
  const csv=gunzipSync(packed)
  assert.equal(sha(source),program.sha256,program.file)
  assert.equal(sha(packed),spec.sha256,spec.file)
  assert.equal(sha(csv),spec.csv_sha256,spec.file)
  const text=source.toString('utf8')
  assert.equal(text.split('\n')[0],'//@version='+spec.version,spec.id)
  if(spec.kind==='logs'){
    const {bars,metadata}=minuteLogs(messagesFromCSV(csv.toString('utf8')))
    assert.deepEqual(metadata,[spec.metadata],spec.id)
    assert.deepEqual([bars.length,bars[0].time,bars.at(-1).time],[spec.rows,spec.first,spec.last],spec.id)
    return {spec,program,source:text,bars,metadata}
  }
  const rows=parseChartExport(csv,program.columns)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  return {spec,program,source:text,rows}
}

async function warmupBars(proof){
  const manifest=await read(proof.file)
  assert.equal(sha(manifest),proof.sha256,proof.file)
  const index=JSON.parse(manifest), spec=(index.atrCaptures??index.captures).find(item=>item.id===proof.id)
  const packed=await read(spec.file), csv=gunzipSync(packed)
  assert.equal(sha(csv),spec.csv_sha256,spec.file)
  if(proof.kind==='chart')return parseChartExport(csv,['TTE_TIME_CLOSE'],{allowExtra:true}).map(({bar,values})=>({...bar,closeTime:values[0],...nativeState}))
  assert.equal(sha(packed),spec.sha256,spec.file)
  return messagesFromCSV(csv.toString()).filter(line=>line.startsWith('AWIN|')).map(line=>{
    const [time,closeTime,open,high,low,close,volume]=line.split('|')[1].split(',').map(Number)
    return {time,closeTime,open,high,low,close,volume,...nativeState}
  })
}

function chartBars(samples,warmup){
  const clocksByTicker=new Map(samples.filter(sample=>sample.spec.kind==='chart'&&sample.spec.version===6).map(sample=>{
    const column=sample.program.columns.indexOf('TWH_end')
    return [sample.spec.symbol,new Map(sample.rows.map(row=>[row.bar.time,{...row.bar,closeTime:row.values[column]}]))]
  }))
  for(const sample of samples.filter(item=>item.spec.kind!=='logs')){
    const source=clocksByTicker.get(sample.spec.symbol)
    sample.bars=sample.rows.map(({bar})=>{
      const mapped=source.get(bar.time)
      assert.ok(mapped?.closeTime>bar.time&&quotes.every(key=>bar[key]===mapped[key]),sample.spec.id+' '+bar.time)
      return Object.assign(bar,nativeState,{closeTime:mapped.closeTime})
    })
    const older=warmup.get(ticker(sample.spec.symbol)), first=sample.bars[0]
    const offset=older.findIndex(bar=>bar.time===first.time)
    const length=sample.spec.kind==='correlation'?6:2
    assert.ok(offset>=length&&same(first,older[offset],quotes),sample.spec.id+' warmup boundary')
    sample.prefix=older.slice(offset-length,offset)
  }
}

function reportFeed(snapshot,fixture,receipt,createPineFeed){
  assert.match(receipt,/--- PASS: TestPineTaiwanHourInputs\b/)
  assert.equal(receipt.match(/PINE_HOUR_INPUT ([a-f0-9]{64})/)?.[1],fixture.site.sha256)
  const endpoints=new Map()
  for(const match of receipt.matchAll(/PINE_HOUR_API (\w+) (1|60) (\[[^\r\n]+\])/g)){
    const id=match[1]+'/'+match[2]
    assert.ok(!endpoints.has(id),id)
    endpoints.set(id,JSON.parse(match[3]))
  }
  assert.equal(endpoints.size,4)
  return createPineFeed(fixture.cutoff,async raw=>{
    const url=new URL(raw,'https://local.invalid'), q=url.searchParams
    const [,,symbol]=url.pathname.split('/')
    assert.equal(q.get('date'),fixture.cutoff,raw)
    if(url.pathname.startsWith('/instruments/')){
      const reference=snapshot.references.find(item=>item.symbol===symbol)
      assert.ok(reference,raw)
      return reference
    }
    if(url.pathname.startsWith('/realtime/candles/')){
      const code=url.pathname.split('/')[3]
      const items=endpoints.get(code+'/'+q.get('interval'))
      assert.ok(items&&q.get('include_closing_auction')==='false',raw)
      return {items}
    }
    throw Error('Missing captured API response '+raw)
  })
}

function scopeBySource(expected,local){
  const localMap=byTime(local), expectedMap=byTime(expected), columns={}
  const sourceOnly=local.filter(bar=>!expectedMap.has(bar.time)).map(bar=>bar.time)
  const nativeOnly=expected.filter(bar=>!localMap.has(bar.time)).map(bar=>bar.time)
  const fieldDifferences=[]
  let sameQuotes=0
  for(const bar of expected){
    const other=localMap.get(bar.time)
    if(!other)continue
    const differences={}
    for(const field of inputFields){
      const value=Number.isNaN(other[field])?null:other[field]??null
      record(columns,field,bar.time,bar[field],value)
      if(bar[field]!==value)differences[field]=[bar[field],value]
    }
    if(Object.keys(differences).length)fieldDifferences.push({time:bar.time,fields:differences,missing:other.missing})
    else sameQuotes++
  }
  return {native:expected.length,site:local.length,sameQuotes,sourceOnly,nativeOnly,columns,fieldDifferences}
}

function childGroups(parents,bars){
  const groups=new Map()
  let i=0
  for(const parent of parents){
    while(i<bars.length&&bars[i].closeTime<=parent.time)i++
    const first=i
    while(i<bars.length&&bars[i].closeTime<=parent.closeTime)i++
    groups.set(parent.time,bars.slice(first,i))
  }
  return groups
}

function summarizeChildren(rows){
  const first=rows[0],last=rows.at(-1)
  return {minutes:rows.length,first_minute:first?.time??null,last_minute_end:last?.closeTime??null,
    minute_open:first?.open??null,minute_high:first?Math.max(...rows.map(row=>row.high)):null,
    minute_low:first?Math.min(...rows.map(row=>row.low)):null,minute_close:last?.close??null,
    minute_volume:rows.reduce((sum,row)=>sum+(row.volume??0),0)}
}

function compareChildExport(sample,groups,anchor){
  const checks={}
  for(const {bar,values} of sample.rows.filter(row=>row.bar.time>=anchor)){
    const summary=summarizeChildren(groups.get(bar.time))
    for(const field of childFields)record(checks,field,bar.time,values[sample.program.columns.indexOf('TWH_'+field)],summary[field])
  }
  return {checks,totals:totals(Object.values(checks))}
}

function eligibleSite(sample,local,nativeGroups,localGroups,anchor){
  const localIndex=new Map(local.map((bar,i)=>[bar.time,i]))
  const nativeOrigin=sample.bars.findIndex(bar=>bar.time>=anchor)
  const localOrigin=local.findIndex(bar=>bar.time>=anchor)
  return (i,name)=>{
    const native=sample.bars[i],j=localIndex.get(native.time),site=local[j]
    if(native.time<anchor)return 'before-independent-source-window'
    if(!site)return 'no-site-parent'
    if(!aligned(native,site))return 'different-parent-times'
    const field=name.slice(4)
    const sameHistory=(length,fields)=>{
      for(let lag=0;lag<length;lag++)if(!same(sample.bars[i-lag],local[j-lag],fields))return false
      return true
    }
    const anchored=i-nativeOrigin===j-localOrigin&&sample.bars[nativeOrigin].time===local[localOrigin].time
    if(quotes.includes(field))return same(native,site,[field])?undefined:'different-parent-'+field
    if(field==='idx')return anchored?undefined:'different-chart-bar-count'
    if(clocks.includes(field)||['end','session_clock','session_end'].includes(field))return
    if(childFields.includes(field)){
      const requested=nativeGroups.get(native.time), captured=localGroups.get(site.time)
      if(!requested||!captured||requested.length!==captured.length||requested.some((bar,k)=>!aligned(bar,captured[k])))return 'different-minute-membership'
      const key=children[field]
      if(!key)return
      const indices=field==='minute_open'?[0]:field==='minute_close'?[requested.length-1]:requested.map((_,k)=>k)
      if(requested.length&&indices.some(k=>requested[k][key]!==captured[k][key]))return 'different-minute-'+key
      return
    }
    if(field==='delta')return sameHistory(1,['open','close'])?undefined:'different-price-history'
    if(field==='previous')return sameHistory(2,['close'])?undefined:'different-price-history'
    if(field==='volume_prev')return sameHistory(2,['volume'])?undefined:'different-volume-history'
    if(field==='corr')return sameHistory(3,['open','close'])?undefined:'different-price-history'
    if(field==='close_sma')return sameHistory(3,['close'])?undefined:'different-price-history'
    if(field==='last_highest')return sameHistory(3,['high'])?undefined:'different-price-history'
    if(field==='last_lowest')return sameHistory(3,['low'])?undefined:'different-price-history'
    assert.ok(['masked_wma','masked_sum','scaled_vwma','lin'].includes(field),field)
    if(!anchored)return 'different-chart-bar-count'
    if(!sameHistory(field==='lin'?3:5,['close']))return 'different-price-history'
    if(field==='scaled_vwma'&&!sameHistory(5,['volume']))return 'different-volume-history'
  }
}

function eligibleCorrelation(sample,local,anchor){
  const start=sample.bars.findIndex(bar=>bar.time===anchor)
  const localStart=local.findIndex(bar=>bar.time===anchor)
  assert.ok(start>=0&&localStart>=0,sample.spec.id)
  const holds=new Map()
  let shared=true
  for(const [i,bar] of sample.bars.entries()){
    const offset=i-start
    shared=shared&&(offset<0||aligned(bar,local[localStart+offset]))
    if(offset<6)holds.set(i,'before-matching-warmup')
    else if(!shared)holds.set(i,'different-chart-bar-count')
  }
  return i=>holds.get(i)
}

function comparePlots(run,sample,scope){
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={},excluded={}
  for(const [j,name] of sample.program.columns.entries()){
    const points=new Map(run.plots?.[name]?.map(point=>[point.time,point.value]))
    for(const [i,{bar,values}] of sample.rows.entries()){
      const reason=scope(i,name)
      if(reason){
        const counts=excluded[name]??={}
        counts[reason]=(counts[reason]??0)+1
      }else record(checks,name,bar.time,values[j],points.get(bar.time))
    }
  }
  return {status:run.status,checks,excluded,totals:totals(Object.values(checks)),reads:run.reads}
}

async function compareMinutes(page,sample,market,site){
  const clock=Number(sample.metadata[0].split('|').at(-1))
  const options={logs:true,replayStartAt:clock}
  const nativeRun=await executeChart(page,sample.source,sample.bars,market,false,[],[],[],'static',{},[],options)
  const siteRun=await executeChart(page,sample.source,site,market,false,[],[],[],'static',{},[],options)
  const siteByTime=byTime(site)
  function compare(run,isNative){
    if(run.status!=='model')return {status:run.status,message:run.message}
    const output=minuteLogs(pineMessages(run.logs,/^TWH(?:MIN|META)\|/)), checks={}, withheld={}
    const observed=byTime(output.bars)
    if(isNative){
      record(checks,'count',sample.spec.last,sample.spec.rows,output.bars.length)
      record(checks,'metadata',sample.spec.last,sample.metadata[0].split('|').slice(0,-1).join('|'),
        output.metadata[0]?.split('|').slice(0,-1).join('|'))
    }
    for(const wanted of sample.bars){
      const input=siteByTime.get(wanted.time),got=observed.get(wanted.time)
      for(const field of sample.program.columns){
        const equal=field==='regular'?!!input:sameNumericValue(wanted[field],input?.[field]??null)
        if(!isNative&&(!aligned(wanted,input)||!equal))withheld[field]=(withheld[field]??0)+1
        else record(checks,field,wanted.time,wanted[field],got?.[field])
      }
    }
    return {status:run.status,checks,withheld,totals:totals(Object.values(checks))}
  }
  return {id:sample.spec.id,native:compare(nativeRun,true),site:compare(siteRun,false)}
}

async function main(){
  const [dist,receiptPath,out,previous]=process.argv.slice(2)
  assert.ok(dist&&receiptPath&&out,'Pass a preview build, API receipt and report destination')
  const manifest=await read(fixtureName), fixture=JSON.parse(manifest)
  const [siteBytes,receipt,{createPineFeed},samples,warmup]=await Promise.all([
    read(fixture.site.file),readFile(receiptPath,'utf8'),import('../web/src/pine-feed.ts'),
    Promise.all(fixture.captures.map(spec=>capture(fixture,spec))),
    Promise.all(Object.entries(fixture.warmup).map(async ([symbol,proof])=>[symbol,await warmupBars(proof)])).then(entries=>new Map(entries)),
  ])
  assert.equal(sha(siteBytes),fixture.site.sha256)
  const siteRaw=gunzipSync(siteBytes)
  assert.equal(sha(siteRaw),fixture.site.json_sha256)
  const hashes={native:sha(manifest),site:sha(siteBytes)}
  const earlier=previous&&previous!=='--baseline'?JSON.parse(await readFile(previous,'utf8')):undefined
  if(earlier)assert.deepEqual(earlier.hashes,hashes,'Baseline inputs')
  const feed=reportFeed(JSON.parse(siteRaw),fixture,receipt,createPineFeed)
  chartBars(samples,warmup)
  try{
    const minuteSamples=samples.filter(sample=>sample.spec.kind==='logs'), chartSamples=samples.filter(sample=>sample.spec.kind!=='logs')
    const lanes=new Map(await Promise.all(minuteSamples.map(async sample=>{
      const {spec}=sample,symbolInfo=await feed.lookupSymbolInfo(spec.symbol)
      const market={symbol:spec.symbol,timeframe:'1',session:fixture.session,symbolInfo}
      const [minutes,hours]=await Promise.all([feed.loadRange(market,{}),feed.loadRange({...market,timeframe:'60'},{})])
      assert.ok(minutes.every(bar=>!bar.forming)&&hours.every(bar=>!bar.forming),spec.id)
      const nativeHours=chartSamples.find(row=>row.spec.symbol===spec.symbol&&row.spec.version===6&&row.spec.kind==='chart')
        .bars.filter(bar=>bar.time>=fixture.anchor)
      return [spec.symbol,{market,minutes,hours,sample,nativeHours,nativeGroups:childGroups(nativeHours,sample.bars),siteGroups:childGroups(hours,minutes)}]
    })))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const charts=[],minutes=[],source=[]
      for(const [symbol,lane] of lanes){
        source.push({symbol,minute:scopeBySource(lane.sample.bars,lane.minutes),hour:scopeBySource(lane.nativeHours,lane.hours)})
        minutes.push(await compareMinutes(page,lane.sample,lane.market,lane.minutes))
      }
      for(const sample of chartSamples){
        const {spec,program,bars}=sample, lane=lanes.get(spec.symbol)
        const market={...lane.market,timeframe:'60'}, requests=spec.kind==='chart'&&spec.version>=5
        const childBars=children=>requests?[spec.symbol,'TWSE:'+ticker(spec.symbol)].map(symbol=>({symbol,timeframe:'1',
          bars:children,symbolInfo:{...market.symbolInfo,tickerid:symbol}})):[]
        const run=(data,source)=>executeChart(page,sample.source,data,market,false,program.columns,childBars(source),[],'static',{},[],
          {replayStartAt:Date.parse(spec.captured),reads:requests})
        const native=comparePlots(await run([...sample.prefix,...bars],lane.sample.bars),sample,(i,name)=>
          childFields.includes(name.slice(4))&&bars[i].time<fixture.anchor?'before-minute-capture':undefined)
        const site=comparePlots(await run(lane.hours,lane.minutes),sample,
          spec.kind==='correlation'?eligibleCorrelation(sample,lane.hours,fixture.anchor):
            eligibleSite(sample,lane.hours,lane.nativeGroups,lane.siteGroups,fixture.anchor))
        const sourceCheck=requests?compareChildExport(sample,lane.nativeGroups,fixture.anchor):undefined
        charts.push({id:spec.id,kind:spec.kind,version:spec.version,symbol:spec.symbol,rows:spec.rows,prefix:sample.prefix.length,native,site,sourceCheck})
        console.log(JSON.stringify({id:spec.id,native:native.totals??native,site:site.totals??site,sourceCheck:sourceCheck?.totals,
          differences:Object.entries(native.checks??{}).filter(([,c])=>c.differences).map(([k,c])=>[k,c.differences,c.examples?.[0]])}))
      }
      const cases=[...charts,...minutes]
      const keys=['native','site','sourceCheck']
      const summary=Object.fromEntries(keys.map(key=>[key,totals(cases.flatMap(row=>row[key]?.totals?[row[key].totals]:[]))]))
      const passed=cases.every(row=>row.native.status==='model'&&row.site.status==='model')&&
        keys.every(key=>summary[key].compared&&summary[key].differences===0)
      const baseline=earlier&&{runtime_sha256:earlier.runtime_sha256,summary:earlier.summary}
      await writeFile(out,JSON.stringify({runtime_sha256,fixture:fixtureName,hashes,siteCutoff:fixture.cutoff,baseline,source,charts,minutes,summary,passed},null,2)+'\n')
      console.log(JSON.stringify({summary,minutes:minutes.map(row=>[row.id,row.native.totals??row.native,row.site.totals??row.site])}))
      if(!passed&&previous!=='--baseline')process.exitCode=1
    })
  }finally{feed.destroy()}
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={reportFeed,warmupBars}
