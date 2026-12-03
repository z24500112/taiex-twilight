// Usage: node --experimental-strip-types scripts/pine-taiwan-symbols.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {captureFiles,marketOf,record,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeed,parseSlippage}=require('./pine-taiwan-price-grid.cjs')

const manifestName='pine-tv-taiwan-symbols-20261124.json'
const siteName='pine-site-taiwan-price-grid-20261124.json.gz'
const calendarName='pine-site-calendar-multiples-20261124.json'
const isinName='pine-twse-isin-20261124.json'
const distributionName='pine-site-taiwan-5904-stock-dividend-20261124.json'
const timeZone='Asia/Taipei', cutoff='2026-11-24'
const candleFields=['time','closeTime','open','high','low','close','volume']
const priceFields=candleFields.slice(2,-1)
const dayMS=86_400_000
const twse='TWSE_DLY:2330', etf='TWSE_DLY:0050', peer='TPEX:6488'
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(path.join(replayInputs,name))
const dateOf=time=>new Date(time+8*3_600_000).toISOString().slice(0,10)
const codeOf=id=>id.split(':').at(-1)
const daily=bar=>({...bar,closeTime:bar.time+265*60_000})
const na=value=>value===''||value==='NaN'||value==='na'
const number=value=>na(value)?null:Number(value)
const sameBar=(expected,actual)=>!!expected&&!!actual&&candleFields.every(k=>sameNumericValue(expected[k],Number.isNaN(actual[k])?null:actual[k]))
const encoded=(symbol,adjustment)=>'='+JSON.stringify({adjustment,symbol})
const reportTotals=checks=>totals(Object.values(checks))

function bar(text) {
  if(na(text))return null
  const cells=text.split(',').map(number)
  assert.ok(cells.length===candleFields.length&&cells.every(n=>n===null||Number.isFinite(n)),text)
  return Object.fromEntries(candleFields.map((k,i)=>[k,cells[i]]))
}

function symbolRows(logs,program,siteNames) {
  const rows=new Map()
  for(const line of logs.filter(l=>l.startsWith('TWMD~'))){
    const [,stamp,...values]=line.split('~')
    assert.equal(values.length,siteNames.length,line)
    const time=Number(stamp)
    assert.ok(Number.isSafeInteger(time)&&!rows.has(time),line)
    const contexts=Object.fromEntries(siteNames.map((name,i)=>{
      if(na(values[i]))return [name,null]
      const [candles,info]=values[i].split('^')
      const fields=info.split('|')
      assert.equal(fields.length,program.fields.length,line)
      return [name,{bar:bar(candles),info:Object.fromEntries(program.fields.map((k,j)=>[k,fields[j]]))}]
    }))
    rows.set(time,contexts)
  }
  return rows
}

function splitRows(logs,sites) {
  const rows=new Map()
  for(const line of logs.filter(l=>l.startsWith('TWPF~'))){
    const [,root,...contexts]=line.split('~')
    assert.equal(contexts.length,sites.length,line)
    const candle=bar(root)
    assert.ok(Number.isSafeInteger(candle.time)&&!rows.has(candle.time),line)
    rows.set(candle.time,{chart:candle,...Object.fromEntries(sites.map((site,i)=>[site[0],bar(contexts[i])]))})
  }
  return rows
}

async function loadSamples(fixture) {
  return Promise.all(fixture.captures.map(async spec=>{
    const program=fixture.sources[spec.program],{source,raw}=await captureFiles({...spec,program})
    const base={spec,program,source}
    if(spec.format==='chart-csv'){
      return {...base,rows:parseChartExport(raw,program.columns,{allowExtra:true}).map(row=>({...row,bar:daily(row.bar)}))}
    }
    const logs=messagesFromCSV(raw.toString('utf8'))
    if(spec.id.startsWith('symbols')){
      const sites=[{key:'chart',ticker:spec.symbol,frame:spec.timeframe},
        ...fixture.metadataSites.filter(s=>spec.version===6||s.key!=='nested')]
      return {...base,sites,rows:symbolRows(logs,program,sites.map(s=>s.key)),meta:logs.at(-1)}
    }
    if(spec.program==='basis')return {...base,rows:splitRows(logs,fixture.basisSites),meta:logs.at(-1)}
    return {...base,rows:parseSlippage(logs,program.fields),meta:logs.at(-1)}
  })).then(samples=>{
    for(const {spec,rows} of samples){
      const times=Array.isArray(rows)?rows.map(r=>r.bar.time):Array.from(rows.keys())
      assert.equal(times.length,spec.rows,spec.id)
      assert.deepEqual([times[0],times.at(-1)],[spec.first,spec.last],spec.id)
    }
    return samples
  })
}

function pinnedSymbolInfo(samples) {
  const info=new Map()
  for(const sample of samples.filter(s=>s.sites&&s.spec.version===6)){
    for(const row of sample.rows.values()){
      for(const entry of Object.values(row)){
        if(!entry || !entry.bar)continue
        const {tickerid,session,...meta}=entry.info
        if(tickerid[0]==='=')continue
        const format=marketOf({symbol:tickerid,timeframe:sample.spec.timeframe,timezone:timeZone,session:'regular',
          currency:'TWD',mintick:meta.ticker==='2330'?5:meta.ticker==='6488'?0.5:0.05})
        const quote={...format.symbolInfo,...meta,tickerid,session:'0900-1325:23456',session_extended:'0900-1500:23456'}
        delete quote.main_tickerid
        const before=info.get(tickerid)
        if(before)assert.deepEqual(quote,before,tickerid)
        else info.set(tickerid,quote)
      }
    }
  }
  return info
}

function streams() {
  const series=new Map()
  const add=(symbol,frame,candle)=>{
    const key=JSON.stringify([symbol,frame])
    if(!series.has(key))series.set(key,new Map())
    if(!candle||!Number.isFinite(candle.time))return
    const bars=series.get(key), known=bars.get(candle.time)
    if(known)assert.ok(sameBar(known,candle),key+' '+candle.time)
    else bars.set(candle.time,candle)
  }
  return {add,items:()=>Array.from(series,([key,rows])=>{
    const [symbol,timeframe]=JSON.parse(key)
    return {symbol,timeframe,bars:Array.from(rows.values()).sort((a,b)=>a.time-b.time)}
  })}
}

function feeds(items,metadata) {
  return items.flatMap(({symbol,timeframe,bars})=>{
    const base=symbol.startsWith('=')?JSON.parse(symbol.slice(1)).symbol:symbol
    const symbolInfo={...metadata.get(base),tickerid:symbol}
    return [timeframe,...(/^1[DWM]$/.test(timeframe)?[timeframe.slice(1)]:[])].map(frame=>({symbol,timeframe:frame,bars,symbolInfo}))
  })
}

function market(sample,metadata) {
  const {symbol,timeframe}=sample.spec
  return {symbol,timeframe,session:'regular',symbolInfo:metadata.get(symbol)}
}

function modernSeries(sample,donors) {
  const {add,items}=streams()
  for(const row of sample.rows.values()){
    for(const {key,ticker,frame} of sample.sites)
      add(ticker,frame??sample.spec.timeframe,row[key]?.bar)
  }
  // The nested expression can use a daily close older than the first logged
  // main bar. Independent raw output from the same TradingView session
  // contains the intervening 0050 daily history.
  if(sample.spec.version===6){
    for(const row of donors.values()){
      const b=row.split0050
      if(b?.time>sample.spec.last-94*dayMS)add(etf,'1D',b)
    }
  }
  return items()
}

async function replaySymbols(page,sample,metadata,donors,calendars) {
  const items=modernSeries(sample,donors)
  const chart=Array.from(sample.rows.values(),r=>r.chart.bar)
  const run=await executeChart(page,sample.source,chart,market(sample,metadata),
    false,[],feeds(items,metadata),[],'static',{},[],{logs:true,reads:true,calendars})
  const logs=pineMessages(run.logs,/^TWM(?:D|ETA)~/)
  const actual=symbolRows(logs,sample.program,sample.sites.map(s=>s.key))
  const checks={}, contextChecks={}
  record(checks,'chartMetadata',sample.spec.last,sample.meta,logs.find(l=>l.startsWith('TWMETA~')))
  for(const [time,expected] of sample.rows){
    for(const [context,entry] of Object.entries(expected)){
      const observed=actual.get(time)?.[context]
      record(contextChecks,context,time,!!entry,!!observed)
      if(!entry)continue
      for(const key of candleFields)record(contextChecks,context+'.'+key,time,entry.bar?.[key],observed?.bar?.[key])
      for(const key of sample.program.fields)record(checks,key,time+'/'+context,entry.info[key],observed?.info?.[key])
    }
  }
  return {status:run.status,message:run.message,checks,contextChecks,totals:reportTotals(checks),
    contextTotals:reportTotals(contextChecks),reads:run.reads}
}

async function replayLegacy(page,sample,metadata,series,calendars) {
  const {rows,program,source,spec}=sample
  const chart=rows.map(r=>r.bar)
  const remote=new Map(series.map(({symbol,bars})=>[symbol,new Set(bars.map(b=>b.time))]))
  const run=await executeChart(page,source,chart,market(sample,metadata),
    false,program.columns,feeds(series,metadata),[],'static',{},[],{reads:true,calendars})
  const checks={}
  for(const [i,title] of program.columns.entries()){
    const points=new Map((run.plots?.[title]??[]).map(r=>[r.time,r.value]))
    const target=title.includes('_b_')?etf:title.includes('_c_')?peer:undefined
    for(const {bar,values} of rows){
      if(target&&!remote.get(target)?.has(bar.time))continue
      record(checks,title,bar.time,values[i],points.get(bar.time))
    }
  }
  return {status:run.status,message:run.message,checks,totals:reportTotals(checks),reads:run.reads}
}

async function replayPrices(page,sample,fixture,metadata,calendars) {
  const {add,items}=streams(),{spec,rows}=sample
  for(const row of rows.values()){
    add(spec.symbol,spec.timeframe,row.chart)
    for(const [key,exchange,code,adjustment] of fixture.basisSites){
      const simple=exchange+':'+code
      add(encoded(simple,adjustment),spec.timeframe,row[key])
      add('='+JSON.stringify({adjustment,session:'regular',symbol:simple}),spec.timeframe,row[key])
    }
  }
  const run=await executeChart(page,sample.source,Array.from(rows.values(),row=>row.chart),market(sample,metadata),
    false,[],feeds(items(),metadata),[],'static',{},[],{logs:true,reads:true,calendars})
  const logs=pineMessages(run.logs,/^TWPF(?:META)?~/)
  const actual=splitRows(logs,fixture.basisSites), checks={}
  record(checks,'chartMetadata',spec.last,sample.meta,logs.find(x=>x.startsWith('TWPFMETA~')))
  for(const [time,expected] of rows){
    for(const [field,native] of Object.entries(expected)){
      const observed=actual.get(time)?.[field]
      if(!native){record(checks,field+'.empty',time,null,observed);continue}
      for(const key of candleFields)record(checks,field+'.'+key,time,native[key],observed?.[key])
    }
  }
  return {status:run.status,message:run.message,checks,totals:reportTotals(checks),reads:run.reads}
}

async function auditSitePrices(feed,sample,fixture) {
  const {spec,rows}=sample
  if(spec.timeframe==='60')return {status:'awaiting-site-intraday-window'}
  const checks={},sources={}
  for(const [key,exchange,code,adjustment] of fixture.basisSites){
    const symbol=encoded(exchange+':'+code,adjustment)
    const bars=new Map((await feed.loadRange({symbol,timeframe:spec.timeframe},{})).map(b=>[b.time,b]))
    const result=sources[key]={compared:0,matchedPrices:0,smallSourceDifferences:0,otherPriceDifferences:0,examples:[]}
    for(const [time,contexts] of rows){
      const expected=contexts[key]
      const observed=bars.get(expected?.time)
      if(!expected||!observed)continue
      result.compared++
      for(const k of candleFields)record(checks,key+'.'+k,time,expected[k],Number.isNaN(observed[k])?null:observed[k])
      for(const k of priceFields){
        if(expected[k]===observed[k]){result.matchedPrices++;continue}
        const error=Math.abs(expected[k]-observed[k])
        if(error<=0.00002)result.smallSourceDifferences++
        else result.otherPriceDifferences++
        if(result.examples.length<5)result.examples.push({date:dateOf(expected.time),field:k,native:expected[k],site:observed[k]})
      }
    }
  }
  return {status:'compared',checks,sources,totals:reportTotals(checks)}
}

function auditStockDistributions(nativeRows,site) {
  const steps=[]
  for(const {raw5904:raw,split5904:adjusted} of nativeRows.values()){
    if(!raw?.close||!raw.volume||!adjusted?.close||!adjusted.volume)continue
    const date=dateOf(raw.time)
    const priceFactor=(adjusted.close/raw.close).toFixed(9)
    const volumeFactor=(adjusted.volume/raw.volume).toFixed(9)
    const previous=steps.at(-1)
    if(previous?.priceFactor===priceFactor&&previous.volumeFactor===volumeFactor)previous.last=date
    else steps.push({first:date,last:date,priceFactor,volumeFactor})
  }
  const distributions=site.records.filter(row=>row.dataset==='TaiwanStockDividend').map(({payload})=>({
    date:payload.StockExDividendTradingDate,published:payload.AnnouncementDate,stockDividend:payload.StockEarningsDistribution,
    cashDividend:payload.CashEarningsDistribution,subscription:payload.CashIncreaseSubscriptionRate,
  }))
  assert.ok(distributions.every(row=>steps.some(step=>step.first===row.date)))
  return {symbol:site.symbol,distributions,steps}
}

async function replayFills(page,sample,bars,metadata,calendars) {
  const run=await executeChart(page,sample.source,bars,market(sample,metadata),
    true,[],[],[],'static',{},[],{logs:true,reads:true,calendars})
  const logs=pineMessages(run.logs,/^TWTS(?:META)?\|/)
  const actual=parseSlippage(logs,sample.program.fields), checks={}
  record(checks,'chartMetadata',sample.spec.last,sample.meta,logs.find(x=>x.startsWith('TWTSMETA|')))
  for(const [time,expected] of sample.rows){
    for(const [key,value] of Object.entries(expected.bar))record(checks,key,time,value,actual.get(time)?.bar[key])
    for(const [key,value] of Object.entries(expected.values))record(checks,key,time,value,actual.get(time)?.values[key])
  }
  const byTime=new Map(bars.map(b=>[b.time,b]))
  const inputDifferences=Array.from(sample.rows.values()).flatMap(({bar:expected})=>{
    const actual=byTime.get(expected.time)
    return actual&&candleFields.every(key=>actual[key]===expected[key])?[]:[{date:dateOf(expected.time),expected,actual}]
  })
  return {status:run.status,message:run.message,checks,totals:reportTotals(checks),
    trades:run.fills?.length,matchedInputBars:sample.rows.size-inputDifferences.length,inputDifferences}
}

async function replayDiagnostics(page,fixture,sample,metadata) {
  const result=[]
  for(const probe of fixture.diagnostics){
    const program=fixture.sources[probe.program], source=(await read(program.file)).toString().replaceAll('\r\n','\n').trimEnd()
    assert.equal(hash(source),program.sha256)
    const bars=Array.from(sample.rows.values(),r=>r.chart.bar)
    const run=await executeChart(page,source,bars,market(sample,metadata))
    result.push({...probe,status:run.status,local:run.message})
  }
  return result
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview and report path')
  const [raw,siteRaw,calendarRaw,isinBytes,distributionBytes,{createPineFeed}]=await Promise.all(
    [read(manifestName),read(siteName),read(calendarName),read(isinName),read(distributionName),import('../web/src/pine-feed.ts')])
  const fixture=JSON.parse(raw), site=JSON.parse(gunzipSync(siteRaw)), calendar=JSON.parse(calendarRaw)
  const {instruments:isin}=JSON.parse(isinBytes)
  for(const ref of site.references)if(isin[ref.symbol])ref.isin=isin[ref.symbol].isin
  const storedMetadata=siteFeed(site,calendar,createPineFeed), samples=await loadSamples(fixture)
  const nativeInfo=pinnedSymbolInfo(samples), priceSource=samples.find(s=>s.spec.id==='prices-2330-1D-v6')
  const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
  const localInfo=new Map(await Promise.all(Array.from(nativeInfo.keys(),async ticker=>[
    ticker,await storedMetadata.lookupSymbolInfo(ticker),
  ])))
  try {
    const [legacyETF,legacyPeer]=await Promise.all([storedMetadata.loadRange({symbol:etf,timeframe:'1D'},{}),
      storedMetadata.loadRange({symbol:peer,timeframe:'1D'},{} )])
    const legacySeries=[{symbol:etf,timeframe:'1D',bars:legacyETF},{symbol:peer,timeframe:'1D',bars:legacyPeer}]
    const bridgeBar=legacyETF.find(b=>dateOf(b.time)==='2024-10-01')
    assert.ok(bridgeBar)
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const {id,program}=sample.spec
        let native,independent
        if(sample.sites){
          native=await replaySymbols(page,sample,nativeInfo,priceSource.rows,calendars)
          independent=await replaySymbols(page,sample,localInfo,priceSource.rows,calendars)
        } else if(program==='basis'){
          native=await replayPrices(page,sample,fixture,nativeInfo,calendars)
          independent=await auditSitePrices(storedMetadata,sample,fixture)
        } else if(program.startsWith('fill')){
          const bars=[...Array.from(sample.rows.values(),r=>r.bar),bridgeBar].sort((a,b)=>a.time-b.time)
          native=await replayFills(page,sample,bars,localInfo,calendars)
          independent=await replayFills(page,sample,legacyETF.filter(b=>b.time<=sample.spec.last),localInfo,calendars)
        } else {
          native=await replayLegacy(page,sample,nativeInfo,legacySeries,calendars)
          independent=await replayLegacy(page,sample,localInfo,legacySeries,calendars)
        }
        cases.push({id,native,independent})
        const issues=lane=>lane&&Object.fromEntries(Object.entries(lane.checks??{}).filter(([,f])=>f.differences)
          .map(([k,v])=>[k,v.differences]))
        console.log(JSON.stringify({id,native:native.status,nativeDiff:issues(native),contextDiff:native.contextTotals?.differences,
          site:independent?.status,siteDiff:issues(independent),nativeInput:native.matchedInputBars,siteInput:independent?.matchedInputBars}))
      }
      const diagnostics=await replayDiagnostics(page,fixture,samples[0],nativeInfo)
      const report={runtime_sha256,cutoff,manifest:manifestName,manifest_sha256:hash(raw),site:siteName,site_sha256:hash(siteRaw),
        calendar:calendarName,calendar_sha256:hash(calendarRaw),isin:isinName,isin_sha256:hash(isinBytes),
        stockDistributions:{fixture:distributionName,sha256:hash(distributionBytes),
          ...auditStockDistributions(priceSource.rows,JSON.parse(distributionBytes))},
        cases,diagnostics,summary:{captures:cases.length,native:totals(cases.map(c=>c.native.totals)),
          nativeContexts:totals(cases.flatMap(c=>c.native.contextTotals?[c.native.contextTotals]:[])),
          matchingFillInputs:cases.filter(c=>c.id.startsWith('fills')).reduce((sum,c)=>sum+c.independent.matchedInputBars,0)}}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify({summary:report.summary,diagnostics}))
    })
  } finally {storedMetadata.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
