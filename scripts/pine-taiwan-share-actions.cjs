// Usage: node --experimental-strip-types scripts/pine-taiwan-share-actions.cjs <preview> <Go test log> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {captureFiles,marketOf,record,totals}=require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-share-actions-20261124.json'
const snapshot='pine-site-taiwan-share-actions-20261124.json.gz'
const calendarFile='pine-site-calendar-multiples-20261124.json'
const termsFile='internal/httpapi/pine_share_dividends.json'
const fields=['time','closeTime','open','high','low','close','volume']
const kinds=[['splits','numerator'],['splits','denominator'],['dividends','gross']]
const modes=['none','splits','dividends']
const dateOf=ms=>new Date(ms+28_800_000).toISOString().slice(0,10)
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=name=>readFile(path.join(replayInputs,name))
const number=cell=>cell===''||cell==='NaN'?null:Number(cell)
const code=symbol=>symbol.split(':').at(-1)
const canonical=symbol=>symbol.replace('TWSE_DLY:','TWSE:')
const reducedFrame=frame=>/^1[DWM]$/.test(frame)?frame.slice(1):frame
const sumChecks=checks=>totals(Object.values(checks))
const itemMap=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const symbolWithMode=(symbol,mode)=>'='+JSON.stringify({adjustment:mode,session:'regular',symbol})

function candle(text) {
  const cells=text.split(',').map(number)
  if(cells[0]===null)return null
  assert.equal(cells.length,fields.length,text)
  assert.ok(cells.every(x=>x===null||Number.isFinite(x)))
  return Object.fromEntries(fields.map((key,i)=>[key,cells[i]]))
}

function nativeRows(logs,probes) {
  const rows=new Map()
  for(const log of logs){
    if(!log.startsWith('TWACT~'))continue
    const [,chartText,...contexts]=log.split('~')
    assert.equal(contexts.length,probes.length+1)
    const chart=candle(chartText)
    assert.ok(chart&&!rows.has(chart.time),chartText)
    const quotes=Object.fromEntries(probes.map(([name],i)=>{
      const [none,splits,dividends,action]=contexts[i].split('^')
      return [name,{none:candle(none),splits:candle(splits),dividends:candle(dividends),
        events:action.split(',').map(number)}]
    }))
    rows.set(chart.time,{chart,quotes,plain:candle(contexts.at(-1))})
  }
  return rows
}

async function loadSamples(fixture) {
  const samples=await Promise.all(fixture.captures.map(async spec=>{
    const program=fixture.sources[spec.program]
    const {source,raw}=await captureFiles({...spec,program})
    if(spec.version<=4){
      const chart=parseChartExport(raw,program.columns,{allowExtra:true})
      assert.deepEqual([chart.length,chart[0].bar.time,chart.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
      return {spec,program,source,chart}
    }
    const logs=messagesFromCSV(raw.toString())
    const rows=nativeRows(logs,fixture.probes), times=Array.from(rows.keys())
    assert.deepEqual([times.length,times[0],times.at(-1)],[spec.rows,spec.first,spec.last],spec.id)
    return {spec,program,source,rows,meta:logs.at(-1)}
  }))
  const weekly=samples.find(s=>s.spec.id==='cross-1W-v6').rows
  for(const sample of samples.filter(s=>s.chart)){
    sample.rows=new Map(sample.chart.flatMap(({bar,values})=>{
      const trade=weekly.get(bar.time)?.chart
      if(!trade||fields.some(k=>k!=='closeTime'&&!sameNumericValue(bar[k],trade[k])))return []
      return [[bar.time,{chart:trade,values}]]
    }))
    sample.donor=weekly
    assert.ok(sample.rows.size,sample.spec.id)
  }
  return samples
}

function eventPoints(hourly,probes) {
  return probes.flatMap(([name,venue,ticker])=>kinds.map(([kind,field],i)=>{
    const items=Array.from(hourly.values()).flatMap(({chart,quotes})=>{
      const value=quotes[name].events[i]
      return value===null?[]:[{time:chart.time,value,openTime:chart.time,closeTime:chart.time+270*60_000,availableAt:chart.time}]
    })
    return {kind,field,ticker:venue+':'+ticker,dataset:{items,unit:kind==='splits'?'ratio':'TWD/share'}}
  }))
}

function archivePrices(rows,probes) {
  const series=new Map()
  const add=(symbol,adjustment,bar)=>{
    if(!bar)return
    const key=adjustment?symbolWithMode(symbol,adjustment):symbol
    if(!series.has(key))series.set(key,[])
    series.get(key).push(bar)
  }
  for(const {quotes,plain} of rows.values()){
    for(const [name,venue,ticker] of probes){
      const symbol=venue+':'+ticker
      for(const mode of modes)add(symbol,mode,quotes[name][mode])
      add(symbol,undefined,name==='poya'?plain:quotes[name].splits)
    }
  }
  return series
}

function feedFiles(series,spec,fixture) {
  return Array.from(series).flatMap(([symbol,bars])=>{
    const context=symbol.startsWith('=')?JSON.parse(symbol.slice(1)):undefined
    const base=context?.symbol??symbol
    const {symbolInfo}=marketOf({symbol:base,...fixture,timezone:fixture.timezone,currency:'TWD',mintick:0.05})
    const keys=context?new Set([symbol,symbol.replace(',"session":"regular"',''),
      '='+JSON.stringify({symbol:base,session:context.session,adjustment:context.adjustment})]):new Set([symbol])
    const timeframes=new Set([spec.timeframe,reducedFrame(spec.timeframe)])
    return Array.from(keys).flatMap(id=>Array.from(timeframes,timeframe=>({symbol:id,timeframe,bars,
      symbolInfo:{...symbolInfo,tickerid:id}})))
  })
}

function testSite(createPineFeed,site,calendar,api,prices,minute={}) {
  const feed=async url=>{
    const {pathname,searchParams:query}=new URL(url,'http://localhost')
    const id=decodeURIComponent(pathname.split('/').at(-1))
    if(pathname.startsWith('/instruments/')){
      const info=site.references.find(row=>row.symbol===id)
      assert.ok(info,pathname)
      const market_periods=site.market_periods.filter(p=>p.symbol===id)
      const hasActions=Object.entries(api).some(([symbol,value])=>code(symbol)===id&&value.Defaults?.length)
      return {...info,market_periods,pine_split_history:hasActions,pine_reference_price:info.officialReference}
    }
    if(pathname.startsWith('/prices/'))return {items:(prices[id]??[]).filter(b=>b.date<=query.get('end'))}
    if(pathname.startsWith('/pine-adjustments/')){
      const mode={default:'Defaults',splits:'Splits',dividends:'Dividends'}[query.get('mode')]
      const items=api[id]?.[mode]
      assert.ok(Array.isArray(items),url)
      return {items:items.filter(r=>r.date>query.get('from')&&r.date<=query.get('end'))}
    }
    if(pathname==='/pine-calendar')return {items:calendar.filter(row=>row.date>=query.get('from')&&row.date<=query.get('to'))}
    if(pathname==='/realtime/quotes')return {items:[]}
    if(pathname.endsWith('/date')){
      const instrument=pathname.split('/').at(-2)
      return {date:minute[instrument]?.findLast(b=>b.date<=query.get('date'))?.date??null}
    }
    if(pathname.startsWith('/realtime/candles/'))return {items:(minute[id]??[]).filter(b=>b.date<=query.get('date'))}
    throw Error('Missing market replay input '+url)
  }
  return createPineFeed(site.cutoff,feed)
}

function archiveDaily(daily,site,probes) {
  const prices={}
  for(const [name,,ticker] of probes){
    const market=site.references.find(row=>row.symbol===ticker).market
    prices[ticker]=Array.from(daily.values()).flatMap(({quotes})=>{
      const bar=quotes[name].none
      return bar?[{...bar,date:dateOf(bar.time),market,non_block_volume:bar.volume}]:[]
    })
  }
  return prices
}

function archiveMinute(hourly,probes) {
  return Object.fromEntries(probes.map(([name,,ticker])=>[ticker,
    Array.from(hourly.values()).flatMap(({quotes})=>{
      const bar=quotes[name].none
      if(!bar)return []
      return [{...bar,date:dateOf(bar.time),start:new Date(bar.time).toISOString(),end:new Date(bar.closeTime).toISOString(),
        session:'regular',forming:false,missing:bar.volume===null}]
    })]))
}

function compareBar(checks,prefix,time,native,actual) {
  record(checks,prefix+'.present',time,!!native,!!actual)
  if(native)for(const k of fields)record(checks,prefix+'.'+k,time,native[k],Number.isNaN(actual?.[k])?null:actual?.[k])
}

async function pricesAgainst(sample,fixture,probes,feed,series) {
  const source=sample.donor??sample.rows
  const {spec}=sample, first=Math.max(fixture.captures.find(c=>c.id==='cross-1D-v6').first,spec.first)
  const range={from:first,to:spec.last}
  const checks={},rawInput={},matchedInput={},direct=new Map(series)
  for(const [name,venue,ticker] of probes){
    const symbol=venue+':'+ticker
    const requests=await Promise.all(['default',...modes].map(async mode=>{
      const key=mode==='default'?symbol:symbolWithMode(symbol,mode)
      const rows=await feed.loadRange({symbol:key,timeframe:spec.timeframe},range)
      direct.set(key,rows)
      return [mode,itemMap(rows)]
    }))
    const actual=Object.fromEntries(requests)
    matchedInput[name]=0
    for(const [time,row] of source){
      if(time<first||!sample.rows.has(time))continue
      const expected=row.quotes[name].none, raw=actual.none.get(time)
      compareBar(rawInput,name+'.none',time,expected,raw)
      if(!expected||!raw||fields.some(k=>!sameNumericValue(expected[k],Number.isNaN(raw[k])?null:raw[k])))continue
      matchedInput[name]++
      for(const mode of ['splits','dividends'])
        compareBar(checks,name+'.'+mode,time,row.quotes[name][mode],actual[mode].get(time))
      compareBar(checks,name+'.default',time,name==='poya'?row.plain:row.quotes[name].splits,actual.default.get(time))
    }
  }
  return {checks,totals:sumChecks(checks),rawInput:sumChecks(rawInput),rawChecks:rawInput,matchedInput,direct}
}

function withAPIEvents(events,api) {
  return events.map(row=>{
    const key={numerator:'Numerator',denominator:'Denominator',gross:'Gross'}[row.field]
    const available=api[canonical(row.ticker)]?.[key]
    if(!available)return row
    return {...row,dataset:{...row.dataset,items:available}}
  })
}

async function runSample(page,sample,fixture,series,events,calendars,siteEventsOnly=false) {
  const {spec,source,rows,program}=sample
  const market=marketOf({...fixture,...spec,currency:'TWD',mintick:5})
  const titles=program.columns??[]
  const run=await executeChart(page,source,Array.from(rows.values(),r=>r.chart),market,false,titles,
    feedFiles(series,spec,fixture),events,'static',{},[],{calendars,logs:!titles.length,reads:true})
  if(run.status!=='model')return {status:run.status,message:run.message,reads:run.reads}
  const checks={}
  if(titles.length){
    for(const [i,title] of titles.entries()){
      const actual=new Map(run.plots[title].map(point=>[point.time,point.value]))
      for(const [time,row] of rows)record(checks,title,time,row.values[i],actual.get(time))
    }
  }else{
    const logs=pineMessages(run.logs,/^TWACT(?:META)?~/)
    const actual=nativeRows(logs,fixture.probes)
    record(checks,'chartMetadata',spec.last,sample.meta,logs.find(x=>x.startsWith('TWACTMETA~')))
    for(const [time,expected] of rows){
      const observed=actual.get(time)
      if(!siteEventsOnly){
        compareBar(checks,'chart',time,expected.chart,observed?.chart)
        compareBar(checks,'poya.default',time,expected.plain,observed?.plain)
      }
      for(const [name] of fixture.probes){
        if(!siteEventsOnly)for(const mode of modes)
          compareBar(checks,name+'.'+mode,time,expected.quotes[name][mode],observed?.quotes[name][mode])
        if(!siteEventsOnly||['poya','fubon','cathay'].includes(name))kinds.forEach(([kind,field],i)=>{
          if(siteEventsOnly&&name==='cathay'&&kind==='splits')return
          record(checks,name+'.'+field,time,expected.quotes[name].events[i],observed?.quotes[name]?.events[i])
        })
      }
    }
  }
  return {status:run.status,checks,totals:sumChecks(checks),reads:run.reads}
}

async function main() {
  const [dist,goLog,output]=process.argv.slice(2)
  assert.ok(dist&&goLog&&output,'Pass the preview, Go test log and report')
  const [nativeBytes,siteBytes,calendarBytes,terms,log,{createPineFeed}]=await Promise.all([
    read(manifest),read(snapshot),read(calendarFile),readFile(termsFile),readFile(goLog,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  const receipt=/PINE_SHARE_ACTIONS_API (\{[^\r\n]+\})/.exec(log)
  assert.ok(receipt,'Run the isolated Go TestPineShareDividendFactorsAndRequests first')
  const fixture=JSON.parse(nativeBytes),site=JSON.parse(gunzipSync(siteBytes)),calendar=JSON.parse(calendarBytes)
  const api=JSON.parse(receipt[1]), samples=await loadSamples(fixture)
  const hourly=samples.find(s=>s.spec.id==='cross-60-v6').rows,daily=samples.find(s=>s.spec.id==='cross-1D-v6').rows
  const referenceEvents=eventPoints(hourly,fixture.probes), observedEvents=withAPIEvents(referenceEvents,api)
  const verified=fixture.probes.filter(([,venue,ticker])=>Object.hasOwn(api,canonical(venue+':'+ticker)))
  const calendars=Object.groupBy(calendar,r=>r.date.slice(0,4))
  const rawNative=testSite(createPineFeed,site,calendar,api,archiveDaily(daily,site,verified),archiveMinute(hourly,verified))
  const rawSite=testSite(createPineFeed,site,calendar,api,site.daily)
  try {
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const sample of samples){
        const series=archivePrices(sample.donor??sample.rows,fixture.probes)
        const replay=await runSample(page,sample,fixture,series,referenceEvents,calendars)
        const {direct,...recomputed}=await pricesAgainst(sample,fixture,verified,rawNative,series)
        const sitePrice=sample.spec.timeframe==='60'?undefined:await pricesAgainst(sample,fixture,verified,rawSite,series)
        if(sitePrice) delete sitePrice.direct
        const siteEvents=sample.rows.size&&sample.spec.version>=5?
          await runSample(page,sample,fixture,series,observedEvents,calendars,true):undefined
        const legacyFromFactors=sample.spec.version<=4?
          await runSample(page,sample,fixture,direct,referenceEvents,calendars):undefined
        cases.push({id:sample.spec.id,eligibleBars:sample.rows.size,replay,recomputed,sitePrice,siteEvents,legacyFromFactors})
        console.log(JSON.stringify({id:sample.spec.id,replay:replay.totals??replay.status,
          recalculated:recomputed.totals,paired:recomputed.matchedInput,site:sitePrice?.totals,events:siteEvents?.totals,
          legacyFromFactors:legacyFromFactors?.totals??legacyFromFactors?.status}))
      }
      const summary=Object.fromEntries(['replay','recomputed','sitePrice','siteEvents','legacyFromFactors'].map(lane=>
        [lane,totals(cases.flatMap(c=>c[lane]?.totals?[c[lane].totals]:[]))]))
      await writeFile(output,JSON.stringify({runtime_sha256,cutoff:fixture.cutoff,native_sha256:hash(nativeBytes),
        site_sha256:hash(siteBytes),calendar_sha256:hash(calendarBytes),terms_sha256:hash(terms),api,cases,summary},null,2)+'\n')
      console.log(JSON.stringify(summary))
    })
  } finally {rawNative.destroy();rawSite.destroy()}
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={candle,compareBar,feedFiles,testSite,archiveDaily,archiveMinute,symbolWithMode}
