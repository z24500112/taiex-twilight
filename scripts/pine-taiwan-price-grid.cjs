// Usage: node --experimental-strip-types scripts/pine-taiwan-price-grid.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,marketOf,record,totals} = require('./pine-taiwan-earnings.cjs')

const manifestName='pine-tv-taiwan-price-grid-20261124.json'
const siteName='pine-site-taiwan-price-grid-20261124.json.gz'
const calendarName='pine-site-calendar-multiples-20261124.json'
const tickerManifestName='pine-tv-taiwan-ticker-context-20261124.json'
const metadataNames=['mintick','minmove','pricescale','pointvalue','mincontract']
const barNames=['time','closeTime','open','high','low','close','volume']
const minute=60_000
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const number=text=>text==='NaN'||text==='na'?null:Number(text)
const symbolCode=ticker=>ticker.split(':').at(-1)
const dateOf=time=>new Date(time+480*minute).toISOString().slice(0,10)
const atOpen=date=>Date.parse(date+'T09:00:00+08:00')
const daily=bar=>({...bar,closeTime:bar.time+265*minute})
const byTime=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const sameBar=(expected,actual)=>!!expected && !!actual && barNames.every(key=>sameNumericValue(
  Number.isNaN(actual[key])?null:actual[key],expected[key]))

function readValues(text,names) {
  const entries=text.split(',').map(number)
  assert.ok(entries.length===names.length && entries.every(n=>n===null||Number.isFinite(n)),text)
  return Object.fromEntries(names.map((name,i)=>[name,entries[i]]))
}

function parseGrid(messages,columns) {
  const rows=new Map()
  for(const message of messages.filter(s=>s.startsWith('TWGR|'))) {
    const [,stamp,slot,symbol,raw,values,formatPlus,formatMinus]=message.split('|')
    const time=Number(stamp), key=time+'/'+slot
    assert.ok(Number.isSafeInteger(time)&&!rows.has(key),message)
    const hasBar=symbol!==''&&symbol!=='NaN'&&symbol!=='na'
    rows.set(key,{time,slot,...(hasBar?{symbol,bar:readValues(raw,barNames),
      values:{...readValues(values,columns),formatPlus,formatMinus}}:{symbol:null})})
  }
  return rows
}

function parseSlippage(messages,columns) {
  const rows=new Map()
  for(const message of messages.filter(s=>s.startsWith('TWTS|'))) {
    const [,raw,values]=message.split('|'), bar=readValues(raw,barNames)
    assert.ok(Number.isSafeInteger(bar.time)&&!rows.has(bar.time),message)
    rows.set(bar.time,{bar,values:readValues(values,columns)})
  }
  return rows
}

async function auditUnadjusted0050(sample,site) {
  const manifest=await readFile(path.join(replayInputs,tickerManifestName)), fixture=JSON.parse(manifest)
  const spec=fixture.captures.find(row=>row.id==='0050-day-v6')
  const {raw}=await captureFiles(spec)
  const original=new Map()
  for(const entry of messagesFromCSV(raw.toString('utf8')).filter(row=>row.startsWith('TWCTX|'))) {
    const values=entry.split('|')
    assert.equal(values.length,fixture.names.length+2)
    const price=readValues(values[2+fixture.names.indexOf('noneID')],barNames)
    const split=readValues(values[2+fixture.names.indexOf('splitID')],barNames)
    original.set(price.time,{price,split})
  }
  const rows=new Map(site.daily['0050'].map(row=>[atOpen(row.date),daily({...row,time:atOpen(row.date),volume:row.non_block_volume})]))
  const checks={}, splitChecks={}, distinctPriceDates=new Set()
  for(const [time,{bar}] of sample.rows) {
    const {price,split}=original.get(time)
    const input=rows.get(time)
    for(const field of barNames) {
      record(checks,field,time,price[field],input?.[field])
      record(splitChecks,field,time,bar[field],split[field])
      if(['open','high','low','close'].includes(field)&&!sameNumericValue(input?.[field],price[field]))distinctPriceDates.add(dateOf(time))
    }
  }
  return {manifest:tickerManifestName,manifest_sha256:sha(manifest),file:spec.file,csv_sha256:spec.csv_sha256,
    distinctPriceDates:[...distinctPriceDates],checks,splitChecks}
}

async function readSamples(fixture) {
  return Promise.all(fixture.captures.map(async spec=>{
    const program=fixture.sources[spec.program], {source,raw}=await captureFiles({...spec,program})
    const {id,format,kind}=spec
    if(format==='chart-csv') {
      const rows=parseChartExport(raw,program.columns,{allowExtra:true}).map(r=>({...r,bar:daily(r.bar)}))
      assert.equal(rows.length,spec.rows,id)
      assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[spec.first,spec.last],id)
      return {spec,program,source,rows,chart:rows.map(row=>row.bar)}
    }
    const logs=messagesFromCSV(raw.toString('utf8'))
    const parse=kind==='grid'?parseGrid:parseSlippage, rows=parse(logs,program.columns)
    const tag=kind==='grid'?'TWGRMETA':'TWTSMETA'
    const meta=logs.filter(s=>s.startsWith(tag+'|'))
    assert.equal(meta.length,1,id)
    const period=spec.version===5&&spec.timeframe==='1D'?'D':spec.timeframe
    assert.equal(meta[0],[tag,spec.symbol,period,fixture.timezone,fixture.session,fixture.currency].join('|'),id)
    assert.equal(rows.size,spec.rows,id)
    const chart=Array.from(rows.values()).filter(row=>kind==='slippage'||row.slot==='self').map(row=>row.bar)
    assert.deepEqual([chart[0].time,chart.at(-1).time],[spec.first,spec.last],id)
    return {spec,program,source,rows,chart,parse,meta:meta[0]}
  }))
}

function nativeSymbolInfo(samples,fixture) {
  const metadata=new Map()
  for(const {spec,rows} of samples.filter(s=>s.spec.kind==='grid'&&s.spec.format==='pine-logs')) {
    for(const {symbol,values} of rows.values()) {
      if(!symbol)continue
      const {symbolInfo}=marketOf({...spec,...fixture,symbol,mintick:values.mintick})
      const grid=Object.fromEntries(metadataNames.map(name=>[name,values[name]??1]))
      const old=metadata.get(symbol)
      if(old)assert.deepEqual(Object.fromEntries(metadataNames.map(name=>[name,old[name]])),grid,symbol)
      else metadata.set(symbol,{...symbolInfo,...grid,type:/^0/.test(symbolCode(symbol))?'fund':'stock'})
    }
  }
  return metadata
}

function feedsFor(timeframe,series,metadata) {
  return Array.from(series,([symbol,bars])=>[timeframe,...(/^[1][DWM]$/.test(timeframe)?[timeframe.slice(1)]:[])]
    .map(period=>({symbol,timeframe:period,bars,symbolInfo:metadata.get(symbol)}))).flat()
}

function nativeSeries(sample) {
  const series=new Map((sample.program.symbols??[]).map(symbol=>[symbol,new Map()]))
  for(const row of sample.rows.values()) {
    if(row.slot==='self'||!row.symbol)continue
    const bars=series.get(row.symbol)
    assert.ok(bars,row.symbol)
    if(bars.has(row.bar.time))assert.deepEqual(bars.get(row.bar.time),row.bar)
    else bars.set(row.bar.time,row.bar)
  }
  return new Map(Array.from(series,([symbol,bars])=>[symbol,
    Array.from(bars.values()).sort((a,b)=>a.time-b.time)]))
}

function siteFeed({cutoff,references,daily,splitNotices},calendar,createPineFeed) {
  const read=async url=>{
    const {pathname,searchParams}=new URL(url,'http://localhost')
    const [,kind,ticker]=pathname.split('/')
    const code=symbolCode(decodeURIComponent(ticker??''))
    const end=searchParams.get('end')
    if(kind==='instruments'){
      const row=references.find(r=>r.symbol===code&&r.date===searchParams.get('date'))
      assert.ok(row,url)
      return {...row,pine_reference_price:row.officialReference??row.priorClose,
        pine_split_history:splitNotices.some(event=>symbolCode(event.symbol)===code&&event.date<=row.date)}
    }
    if(kind==='prices')return {items:daily[code].filter(row=>row.date<=end)}
    if(kind==='pine-calendar')return {items:calendar.filter(row=>
      row.date>=searchParams.get('from')&&row.date<=searchParams.get('to'))}
    if(kind==='pine-adjustments'){
      assert.ok(['default','splits'].includes(searchParams.get('mode')),url)
      return {items:splitNotices.filter(event=>symbolCode(event.symbol)===code&&event.date>searchParams.get('from')&&
        event.date<=end&&event.published<=end).map(event=>({
        date:event.date,price:event.denominator/event.numerator,volume:event.numerator/event.denominator}))}
    }
    if(kind==='realtime'&&ticker==='quotes')return {items:[]}
    throw Error('Missing replay resource '+url)
  }
  return createPineFeed(cutoff,read)
}

async function replay(page,sample,chart,series,metadata,fixture,calendars,comparable) {
  const {spec,program,source,rows,parse,meta}=sample
  const market={symbol:spec.symbol,timeframe:spec.timeframe,session:fixture.session,symbolInfo:metadata.get(spec.symbol)}
  const titles=spec.format==='chart-csv'?program.columns:[]
  const run=await executeChart(page,source,chart,market,spec.kind==='slippage',titles,
    feedsFor(spec.timeframe,series,metadata),[],'static',{},[],{logs:!titles.length,reads:true,calendars})
  const checks={}, omitted={chartInputs:0,secondaryInputs:0,noSecondaryPayload:0}
  const inputDifferences=[]
  if(titles.length) {
    const columns=titles.map(name=>new Map((run.plots?.[name]??[]).map(row=>[row.time,row.value])))
    for(const {bar,values} of rows) {
      if(comparable && !sameBar(bar,comparable.chart.get(bar.time))){omitted.chartInputs++;continue}
      for(const [i,name] of titles.entries()){
        const suffix=name.split('_').at(-1)
        if (comparable && ['ETF','TP','ETFR'].includes(suffix)) {
          const symbol=program.symbols[suffix==='TP'?1:0]
          const expected=comparable.nativeSecondary.get(symbol)?.get(bar.time)
          const actual=comparable.sources.get(symbol)?.get(bar.time)
          if (!expected||!actual || suffix==='ETFR'&&!sameBar(expected,actual)){
            omitted.secondaryInputs++
            continue
          }
        }
        record(checks,name,bar.time,values[i],columns[i].get(bar.time))
      }
    }
  } else {
    const logs=pineMessages(run.logs,/^TW(?:GR|TS)/)
    const actual=parse(logs,program.columns)
    record(checks,'chartMetadata',chart.at(-1).time,meta,logs.find(line=>/^TW(?:GR|TS)META\|/.test(line)))
    if(spec.kind==='grid'){
      for(const [key,row] of rows) {
        const chartRow=rows.get(row.time+'/self'), actualRow=actual.get(key)
        if(comparable) {
          if(!sameBar(chartRow.bar,comparable.chart.get(row.time))){omitted.chartInputs++;continue}
          if(!row.symbol){omitted.noSecondaryPayload++;continue}
          if(row.slot!=='self'&&!sameBar(row.bar,comparable.sources.get(row.symbol)?.get(row.bar.time))){
            omitted.secondaryInputs++;continue
          }
        }
        record(checks,'requestedSymbol',key,row.symbol,actualRow?.symbol)
        if(!row.symbol)continue
        for(const [name,value] of Object.entries({...row.bar,...row.values}))
          record(checks,name,key,value,name in row.values?actualRow?.values?.[name]:actualRow?.bar?.[name])
      }
    } else {
      for(const [time,{bar,values}] of rows) {
        const input=comparable?.chart.get(time)
        if(comparable&&!sameBar(bar,input)){
          omitted.chartInputs++
          inputDifferences.push({time,fields:Object.fromEntries(barNames.filter(name=>
            !sameNumericValue(bar[name],Number.isNaN(input?.[name])?null:input?.[name])).map(name=>
            [name,{native:bar[name],site:input?.[name]??null}]))})
          continue
        }
        for(const name of barNames)record(checks,name,time,bar[name],actual.get(time)?.bar[name])
        for(const [name,value] of Object.entries(values))record(checks,name,time,value,actual.get(time)?.values[name])
      }
      if(comparable && omitted.chartInputs) {
        // Keep state comparisons useful for debugging. Full independent
        // strategy evidence requires the complete active windows.
        comparable.fullStrategyInputs=false
      }
    }
  }
  return {status:run.status,message:run.message,omitted,checks,totals:totals(Object.values(checks)),
    ...(run.fills&&{trades:run.fills.length}),...(inputDifferences.length&&{inputDifferences}),
    ...(comparable?.fullStrategyInputs===false&&{fullStrategyInputs:false}),reads:run.reads}
}

function auditMetadata(fixture,samples,site,expected,actual) {
  const checks={}, crossings={}
  for(const [symbol,info] of expected) {
    for(const key of metadataNames)record(checks,key,symbol,info[key],actual.get(symbol)?.[key])
  }
  const capture=samples.find(s=>s.spec.program==='crossings')
  for(const ticker of fixture.crossings) {
    const code=symbolCode(ticker), ref=site.references.find(row=>row.symbol===code&&row.date===fixture.cutoff)
    const row=Array.from(capture.rows.values()).find(r=>r.symbol===ticker&&dateOf(r.time)===fixture.cutoff)
    assert.ok(ref&&row,ticker)
    crossings[ticker]={...ref,open:row.bar.open,close:row.bar.close,nativeTick:row.values.mintick,siteTick:actual.get(ticker).mintick}
  }
  return {checks,crossings,totals:totals(Object.values(checks)),
    splitSessionReference:site.references.find(row=>row.symbol==='00662'&&row.date!==fixture.cutoff)}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report path')
  const [manifest,snapshot,calendarRaw,{createPineFeed}]=await Promise.all([
    ...[manifestName,siteName,calendarName].map(name=>readFile(path.join(replayInputs,name))),
    import('../web/src/pine-feed.ts'),
  ])
  const fixture=JSON.parse(manifest), calendar=JSON.parse(calendarRaw), site=JSON.parse(gunzipSync(snapshot))
  const samples=await readSamples(fixture), nativeMeta=nativeSymbolInfo(samples,fixture)
  const unadjusted0050=await auditUnadjusted0050(samples.find(s=>s.spec.id==='slippage-0050-1D-v6'),site)
  const feed=siteFeed(site,calendar,createPineFeed), calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
  try {
    const siteMeta=new Map(await Promise.all(Array.from(nativeMeta.keys(),async ticker=>[ticker,await feed.lookupSymbolInfo(ticker)])))
    const loads=new Map()
    const load=(symbol,timeframe)=>{
      const key=symbol+'/'+timeframe
      if(!loads.has(key))loads.set(key,feed.loadRange({symbol,timeframe},{}))
      return loads.get(key)
    }
    const donor=nativeSeries(samples.find(s=>s.spec.id==='grid-2330-1D-v6'))
    const nativeSecondary=new Map(Array.from(donor,([ticker,bars])=>[ticker,byTime(bars)]))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples) {
        const {id,symbol,timeframe,format,kind}=sample.spec
        const dailyPlot=format==='chart-csv', strategy=kind==='slippage'
        const chart=strategy?[...sample.chart,daily({time:atOpen('2024-06-24'),
          ...site.daily[symbolCode(symbol)].find(r=>r.date==='2024-06-24')})].sort((a,b)=>a.time-b.time):sample.chart
        // A genuine, inactive bar separates the two strategy windows.
        if(strategy){
          const bridge=chart.find(bar=>bar.time===atOpen('2024-06-24'))
          assert.ok(bridge.date)
          bridge.volume=bridge.non_block_volume
        }
        const series=dailyPlot?new Map(sample.program.symbols.map(ticker=>[ticker,donor.get(ticker)])):
          strategy?new Map():nativeSeries(sample)
        if(!strategy)series.set(symbol,chart)
        // Earlier legacy remote rounding needs the actual secondary OHLCV.
        const nativeCompare=dailyPlot?{chart:byTime(chart),nativeSecondary,sources:nativeSecondary}:undefined
        const native=await replay(page,sample,chart,series,nativeMeta,fixture,calendars,nativeCompare)
        let independent
        if(timeframe!=='60'){
          const siteChart=await load(symbol,timeframe)
          const siteSeries=new Map(await Promise.all((sample.program.symbols??[]).map(async ticker=>[ticker,await load(ticker,timeframe)])))
          siteSeries.set(symbol,siteChart)
          const comparable={chart:byTime(siteChart),sources:new Map(Array.from(siteSeries,([ticker,bars])=>[ticker,byTime(bars)])),
            nativeSecondary}
          independent=await replay(page,sample,siteChart,siteSeries,siteMeta,fixture,calendars,comparable)
        }
        cases.push({id,timeframe,version:sample.spec.version,native,independent})
        const failures=result=>Object.fromEntries(Object.entries(result?.checks??{}).filter(([,v])=>v.differences)
          .map(([k,v])=>[k,v.differences]))
        console.log(JSON.stringify({id,native:native.status,site:independent?.status,siteOmitted:independent?.omitted,
          nativeDifferences:failures(native),siteDifferences:failures(independent)}))
      }
      const count=lane=>totals(cases.flatMap(row=>Object.values(row[lane]?.checks??{})))
      const report={runtime_sha256,cutoff:fixture.cutoff,manifest:manifestName,manifest_sha256:sha(manifest),
        site:siteName,site_sha256:sha(snapshot),calendar:calendarName,calendar_sha256:sha(calendarRaw),
        metadata:auditMetadata(fixture,samples,site,nativeMeta,siteMeta),unadjusted0050,cases,
        summary:{captures:cases.length,symbols:nativeMeta.size,models:cases.filter(row=>row.native.status==='model').length,
          independentModels:cases.filter(row=>row.independent?.status==='model').length,
          native:count('native'),independent:count('independent')}}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(report.summary))
    })
  } finally {feed.destroy()}
}

module.exports={siteFeed,parseSlippage,parseGrid,nativeSeries,nativeSymbolInfo,feedsFor}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
