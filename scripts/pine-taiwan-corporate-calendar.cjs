// Usage: node --experimental-strip-types scripts/pine-taiwan-corporate-calendar.cjs <preview> <report> [capture IDs...]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const path = require('node:path')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {loadHistory,replayHistory} = require('./pine-taiwan-dividend-history.cjs')

const prefix = 'pine-tv-taiwan-corporate-calendar-20261124'
const siteFile = 'pine-site-taiwan-corporate-calendar-20261124.json.gz'
const calendarFile = 'pine-site-calendar-multiples-20261124.json'
const barFields = ['time','closeTime','open','high','low','close','volume']
const code = ticker => ticker.split(':').at(-1)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const millis = (date,clock) => Date.parse(date+'T'+clock+'+08:00')
const dateOf = time => new Date(time+28_800_000).toISOString().slice(0,10)

function parseRows(messages,titles,allowMissingPrices=false) {
  const rows = new Map()
  for(const message of messages.filter(s=>s.startsWith('TWCC|'))){
    const [,bar,columns] = message.split('|')
    const cells = bar.split(',').map(value=>value==='NaN'?null:Number(value))
    assert.equal(cells.length,barFields.length)
    assert.ok(Number.isFinite(cells[0])&&Number.isFinite(cells[1])&&cells[0]<cells[1]&&!rows.has(cells[0]))
    assert.ok(cells.slice(2).every(value=>Number.isFinite(value)||allowMissingPrices&&value===null))
    const values = columns.split(',').map(value=>value==='NaN'?null:Number(value))
    assert.ok(values.length===titles.length && values.every(v=>v===null||Number.isFinite(v)))
    rows.set(cells[0],{bar:Object.fromEntries(barFields.map((key,i)=>[key,cells[i]])),values})
  }
  return rows
}

async function readCaptures(fixture,titles) {
  const files = await Promise.all(fixture.captures.map(async spec=>{
    const {raw,source} = await captureFiles({file:spec.file,csv_sha256:spec.sha256,program:fixture.sources[spec.version]})
    if (spec.version===4) return {spec,source,raw}
    const rows = parseRows(messagesFromCSV(raw.toString('utf8')),titles)
    return {spec,source,rows}
  }))
  const frames = new Map(files.filter(c=>c.spec.version===6).map(c=>[c.spec.timeframe,c.rows]))
  for(const item of files){
    const {spec}=item
    if(spec.version===4){
      const reference = frames.get(spec.timeframe)
      const chart = parseChartExport(item.raw,['CCA_VOLUME',...titles.map(title=>'CCA_'+title)],{allowExtra:true})
      assert.deepEqual([chart.length,chart[0].bar.time,chart.at(-1).bar.time],[spec.rows,spec.first,spec.last])
      item.rows = new Map()
      for(const {bar,values} of chart){
        const native=reference.get(bar.time)?.bar
        const measured={...bar,closeTime:native?.closeTime}
        if(sameBar(measured,native))item.rows.set(bar.time,{bar:measured,values:values.slice(1)})
      }
      item.unpairedOHLCV=chart.length-item.rows.size
      assert.ok(item.rows.size)
    }else{
      const stamps=Array.from(item.rows.keys())
      assert.deepEqual([stamps.length,stamps[0],stamps.at(-1)],[spec.rows,spec.first,spec.last])
    }
  }
  return {files,frames}
}

function event(date,value) {
  const time = millis(date,'09:00:00'), end = millis(date,'13:30:00')
  return {time,value,openTime:time,closeTime:end,availableAt:time}
}

function referenceEvents(fixture,days,history){
  return fixture.fields.map(([name,kind,ticker,field],i)=>{
    const daily=Array.from(days.values()), items=[]
    let carried=daily[0].values[4*i+2]
    const prior=history.events.find(e=>e.ticker===ticker&&e.kind===kind&&e.field===field)
    if(prior){
      items.push(...prior.dataset.items.filter(row=>row.time<daily[0].bar.time))
      assert.equal(items.at(-1)?.value??null,carried)
    }else if(carried!==null)items.push({time:daily[0].bar.time-1,value:carried})
    for(const {bar,values} of daily){
      const observed=values[4*i], next=values[4*i+2]
      if(observed!==null||carried!==null&&next===null)
        items.push(event(dateOf(bar.time),observed))
      carried=next
    }
    return {name,kind,ticker,field,dataset:{items,unit:kind==='splits'?'ratio':'TWD/share'}}
  })
}

function siteEvents(input,reference,notices,splitClock,grossBySymbol,first){
  return reference.map(series=>{
    const {ticker,kind,field}=series
    if(kind==='dividends'&&field==='net')return {...series,independent:false}
    const symbol='TWSE:'+code(ticker)
    const siteEvents = kind==='splits' ? notices.filter(row=>row.symbol===symbol&&row.date<=input.cutoff).map(row=>
      event(splitClock.find(r=>r.symbol===row.symbol&&r.date===row.date)?.observed??row.date,row[field])) : grossBySymbol[code(ticker)]
    const rows=new Map(series.dataset.items.filter(row=>row.openTime!==undefined).map(row=>[row.time,row.value]))
    const site = new Map(siteEvents.map(row=>[row.time,row.value]))
    const inputDifferences = Array.from(new Set([...rows.keys(),...site.keys()])).filter(time=>time>=first).sort((a,b)=>a-b).flatMap(time=>
      rows.get(time)===site.get(time)?[]:[{time,reference:rows.get(time)??null,site:site.get(time)??null}])
    return {...series,independent:true,dataset:{...series.dataset,items:siteEvents},inputDifferences}
  })
}

function siteFeed(createPineFeed,input,calendar){
  const config=input.instrument.find(row=>row.symbol==='2330')
  const read = async url=>{
    const {pathname,searchParams}=new URL(url,'http://localhost')
    if(pathname==='/instruments/2330')return {...config,name:'台積電'}
    if(pathname==='/prices/2330')return {items:input.prices.filter(row=>row.date<=searchParams.get('end'))}
    if(pathname==='/pine-calendar')return {items:calendar.filter(row=>row.date>=searchParams.get('from')&&row.date<=searchParams.get('to'))}
    if(pathname==='/realtime/candles/2330')return {items:input.minutes[searchParams.get('interval')].filter(row=>row.date<=searchParams.get('date'))}
    if(pathname==='/realtime/candles/2330/date')return {date:null}
    throw Error('Missing site resource '+url)
  }
  return createPineFeed(input.cutoff,read)
}

async function replay(page,sample,fixture,titles,bars,events,{paired,site=false}={}) {
  const {spec,source,rows} = sample
  const market = marketOf({...fixture.chart,timeframe:spec.timeframe})
  const legacy = spec.version===4
  const plotNames = legacy?titles.map(title=>'CCA_'+title):[]
  const run = await executeChart(page,source,bars,market,false,plotNames,[],events,'static',{},[],{logs:!legacy,reads:true})
  const result = {status:run.status,reads:run.reads,nativeRows:rows.size,checkedBars:0,checks:{},pending:[]}
  if(run.status!=='model')return {...result,message:run.message}
  const plotted = legacy ? Object.fromEntries(plotNames.map(name=>[name,new Map(run.plots[name].map(point=>[point.time,point.value]))])) : null
  const logged = legacy ? null : parseRows(pineMessages(run.logs,/^TWCC\|/),titles,site)
  if(!legacy)result.metadata=pineMessages(run.logs,/^TWCCMETA\|/).at(-1)??null
  for(const [time,expected] of rows){
    if(paired&&!paired.has(time))continue
    const actual=logged?.get(time)
    result.checkedBars++
    for(const [i,title] of titles.entries()){
      if(site&&!events[Math.floor(i/4)].independent)continue
      const output=legacy?plotted[plotNames[i]].get(time):actual?.values[i]
      record(result.checks,title,time,expected.values[i],output)
    }
  }
  result.totals=totals(Object.values(result.checks))
  return result
}

async function replayPrecision(page,fixture,feed,events) {
  const raw=gunzipSync(await readFile(path.join(replayInputs,fixture.file)))
  assert.equal(sha(raw),fixture.csv_sha256)
  const bars=await feed.loadRange({symbol:fixture.chart.symbol,timeframe:fixture.chart.timeframe},{})
  const site=new Map(bars.map(bar=>[bar.time,bar]))
  const results=[]
  for(const [version,program] of Object.entries(fixture.sources)){
    const source=await readFile(path.join(replayInputs,program.file),'utf8')
    assert.equal(sha(source),program.sha256)
    const titles=['event','carry','fraction','volume','close_time'].map(key=>'DP'+version+'_'+key)
    const rows=parseChartExport(raw,titles,{allowExtra:true,includeVolume:false})
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[fixture.rows,fixture.first,fixture.last])
    const run=await executeChart(page,source,bars,marketOf(fixture.chart),false,titles,[],events)
    assert.equal(run.status,'model',run.message)
    const plots=titles.map(title=>new Map(run.plots[title].map(point=>[point.time,point.value])))
    const checks={},unpaired=[]
    for(const {bar,values} of rows){
      const nativeBar={...bar,volume:values[3],closeTime:values[4]}
      const local=site.get(bar.time)
      if(!sameBar(nativeBar,local)){
        unpaired.push({time:bar.time,...(local?{fields:barFields.filter(key=>nativeBar[key]!==local[key])
          .map(key=>({key,native:nativeBar[key],site:local[key]??null}))}:{reason:'本站快照無此 K 棒'})})
        continue
      }
      for(const [i,title] of titles.entries()){
        record(checks,title,bar.time,values[i],plots[i].get(bar.time),(actual,expected)=>actual===expected)
      }
    }
    results.push({version:Number(version),rows:rows.length,unpaired,checks,totals:totals(Object.values(checks))})
  }
  return results
}

async function main(){
  const [dist,output,...include]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the Pine preview and report destination')
  const [fx,rawSite,rawCalendar,noticesText,registryText,dividendText,goAdapter,{createPineFeed}] = await Promise.all([
    ...[prefix+'.json',siteFile,calendarFile].map(file=>readFile(path.join(replayInputs,file))),
    readFile('internal/httpapi/pine_split_notices.json'),readFile('internal/httpapi/pine_twse_etf_splits.json'),
    readFile('internal/httpapi/pine_twse_dividend_notices.json'),
    readFile('internal/httpapi/pine_adjustments.go','utf8'),import('../web/src/pine-feed.ts'),
  ])
  const fixture=JSON.parse(fx),site=JSON.parse(gunzipSync(rawSite)),calendar=JSON.parse(rawCalendar),notices=JSON.parse(noticesText)
  const [volumeReceipt,officialBlocks,exchangeReports]=await Promise.all([
    readFile(path.join(replayInputs,'pine-site-taiwan-dividend-history-volume-api-20261126.json')),
    readFile('internal/httpapi/pine_twse_block_history.json'),
    readFile(path.join(replayInputs,'pine-official-twse-block-history-202108-202111.json.gz')),
  ])
  const historicalPrices=new Map(site.prices.map(row=>[row.date,row]))
  const facts=new Map(JSON.parse(officialBlocks)['2330'].map(row=>[row.date,row]))
  const volumeRows=JSON.parse(volumeReceipt)
  assert.equal(volumeRows.length,84)
  assert.equal(new Set(volumeRows.map(row=>row.date)).size,84)
  let restoredVolumeDays=0
  for(const row of volumeRows){
    const old=historicalPrices.get(row.date),fact=facts.get(row.date)
    for(const field of ['open','high','low','close','market'])assert.equal(row[field],old[field],row.date+' '+field)
    assert.equal(row.volume_basis,'twse_non_block')
    assert.equal(row.non_block_volume,fact.total-fact.single-fact.basket)
    if(old.non_block_volume===null)restoredVolumeDays++
    else assert.equal(old.non_block_volume,row.non_block_volume,row.date)
    old.non_block_volume=row.non_block_volume
  }
  const [apiText,revisionText,precisionText]=await Promise.all([
    readFile(path.join(replayInputs,'pine-site-taiwan-dividend-precision-api-20261126.json')),
    readFile('internal/httpapi/pine_dividend_revisions.json'),
    readFile(path.join(replayInputs,'pine-tv-taiwan-dividend-precision-20261126.json')),
  ])
  const requestClock=JSON.parse(/const pineSplitRequestDates = `([^`]+)`/.exec(goAdapter)[1])
  const registry=JSON.parse(registryText)
  assert.equal(registry.startDate,'20210630')
  assert.equal(registry.endDate,site.cutoff.replaceAll('-',''))
  for(const [date,ticker] of registry.data){
    const [year,month,day]=date.split('/')
    assert.ok(notices.some(n=>n.symbol==='TWSE:'+ticker&&n.date===[Number(year)+1911,month,day].join('-')),ticker)
  }
  const titles=fixture.fields.flatMap(([name])=>fixture.axes.map(([axis])=>name+axis))
  const {files,frames}=await readCaptures(fixture,titles)
  const history=await loadHistory()
  const native=referenceEvents(fixture,frames.get('1D'),history)
  const independent=siteEvents(site,native,notices,requestClock,JSON.parse(apiText),frames.get('1D').keys().next().value)
  const revisions=JSON.parse(revisionText)
  const officialChecks=site.officialCashChecks.map(observed=>{
    const saved=site.events.find(row=>row.symbol===observed.code&&row.date===observed.date&&row.kind==='TaiwanStockDividendResult')
    assert.equal(saved?.payload.stock_and_cache_dividend,Number(observed.amount),observed.date)
    assert.equal(saved?.payload.before_price,Number(observed.before.replaceAll(',','')),observed.date)
    const ticker='TWSE:'+observed.code
    const revision=revisions.find(row=>row.symbol===ticker&&row.ex_date===observed.date)
    const policy=site.events.find(row=>row.symbol===observed.code&&row.kind==='TaiwanStockDividend'&&
      row.payload.CashExDividendTradingDate===observed.date&&row.payload.AnnouncementDate===revision.published)
    assert.equal(policy?.payload.CashEarningsDistribution,revision.earnings_cash)
    assert.equal(policy.payload.CashStatutorySurplus,0)
    const time=millis(observed.date,'09:00:00')
    const amount=series=>series.find(item=>code(item.ticker)===observed.code&&item.field==='gross').dataset.items.find(row=>row.time===time)?.value
    return {...observed,revision,previous:Number(Math.fround(Number(observed.amount)).toPrecision(9)),api:amount(independent),native:amount(native)}
  })
  const report={fixture_sha256:sha(fx),site_sha256:sha(rawSite),calendar_sha256:sha(rawCalendar),split_sha256:sha(noticesText),
    registry_sha256:sha(registryText),dividend_notices_sha256:sha(dividendText),requestDates:requestClock,officialChecks,
    dividend_api_sha256:sha(apiText),dividend_revisions_sha256:sha(revisionText),dividend_precision_sha256:sha(precisionText),
    dividend_history_sha256:history.hash,dividend_volume_api_sha256:sha(volumeReceipt),twse_block_history_sha256:sha(officialBlocks),
    official_block_sha256:sha(exchangeReports),restoredVolumeDays,
    siteInputs:independent.map(({name,independent,inputDifferences})=>({name,independent,inputDifferences})),captures:[]}
  const feed=siteFeed(createPineFeed,site,calendar)
  const [latestVolumes,latestDb,latestEvents,latestExchange]=await Promise.all([
    'pine-site-taiwan-dividend-history-20261123-to-26-api.json','pine-site-taiwan-dividend-history-20261123-to-26-db.json',
    'pine-site-taiwan-dividend-history-events-through-20261126.json.gz','pine-official-twse-block-history-20261126.json.gz',
  ].map(name=>readFile(path.join(replayInputs,name))))
  const latestRows=JSON.parse(latestVolumes),latestPrices=new Map(historicalPrices)
  const source=JSON.parse(latestDb).prices
  assert.equal(latestRows.length,4)
  for(const [i,row] of latestRows.entries()){
    for(const field of ['date','market','open','high','low','close'])assert.equal(row[field],source[i][field])
    const prior=latestPrices.get(row.date)
    if(prior)for(const field of ['open','high','low','close'])assert.equal(prior[field],row[field])
    assert.equal(row.volume_basis,'twse_non_block')
    latestPrices.set(row.date,row)
  }
  const cutoff=latestRows.at(-1).date
  const latestFeed=siteFeed(createPineFeed,{...site,cutoff,prices:Array.from(latestPrices.values())},calendar)
  report.latestInputs={cutoff,volume_api_sha256:sha(latestVolumes),prices_db_sha256:sha(latestDb),
    events_db_sha256:sha(latestEvents),official_block_sha256:sha(latestExchange)}
  try {
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      report.dividendHistory=await replayHistory(page,history,latestFeed,independent,frames)
      for(const item of report.dividendHistory)console.log(item.id,item.nativeTotals,item.siteTotals)
      report.dividendPrecision=await replayPrecision(page,JSON.parse(precisionText),latestFeed,independent)
      for(const item of report.dividendPrecision)console.log('precision-v'+item.version,item.totals)
      for(const sample of files){
        const {spec,rows,unpairedOHLCV}=sample
        if(include.length&&!include.includes(spec.id))continue
        const live=Array.from(rows.values(),r=>r.bar)
        const captured=await replay(page,sample,fixture,titles,live,native)
        const siteBars=await feed.loadRange({symbol:fixture.chart.symbol,timeframe:spec.timeframe},{})
        const actual=new Map(siteBars.map(bar=>[bar.time,bar]))
        const paired=new Set(live.filter(bar=>sameBar(bar,actual.get(bar.time))).map(bar=>bar.time))
        const siteRun=await replay(page,sample,fixture,titles,siteBars,independent,{paired,site:true})
        report.captures.push({id:spec.id,rows:spec.rows,unpairedOHLCV,captured,site:siteRun})
        console.log(spec.id,captured.status,captured.totals,captured.pending.length,siteRun.status,siteRun.totals)
        await writeFile(output,JSON.stringify(report,null,2)+'\n')
      }
    })
  } finally{feed.destroy();latestFeed.destroy()}
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
