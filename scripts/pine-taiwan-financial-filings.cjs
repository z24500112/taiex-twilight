// Usage: node --experimental-strip-types scripts/pine-taiwan-financial-filings.cjs <preview> <site-bar-dir> <Go test log> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,checkMetadata,logRows,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-financial-filings-20261125.json'
const siteName = 'pine-site-taiwan-financial-filings-20261125.json'
const filingsName = 'internal/httpapi/pine_mops_financial_filings.json'
const notesName = 'internal/httpapi/pine_honhai_financial_notes.json'
const epsName = 'internal/httpapi/pine_issuer_financial_eps.json'
const shareName = 'internal/httpapi/pine_issuer_share_basis.json'
const shareSiteName = 'pine-site-taiwan-share-basis-20261125.json'
const gwcName = 'internal/httpapi/pine_globalwafers_costs.json'
const gwcSiteName = 'pine-site-taiwan-gwc-costs-20261125.json'
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
const seriesKey = ({ticker,field,period})=>[ticker,field,period].join(' ')
const pointAt = (points,bar,gaps) => {
  const last = points.findLast(point=>point.time<bar.closeTime)
  return gaps==='off' || last?.time>=bar.time ? last : undefined
}

async function readCapture(spec,columns) {
  const {source,raw} = await captureFiles(spec)
  const titles = spec.format==='chart-csv' ? [spec.tag+'_TIME_CLOSE',...columns.map(name=>spec.tag+'_'+name)] : []
  let rows
  if(titles.length){
    rows = new Map(parseChartExport(raw,titles,{allowExtra:true}).map(({bar,values:[closeTime,...values]}) =>
      [bar.time,{candle:{...bar,closeTime},values:Object.fromEntries(columns.map((name,index)=>[name,values[index]]))}]))
  } else {
    const messages = messagesFromCSV(raw.toString('utf8'))
    checkMetadata(messages,spec)
    rows = logRows(messages,columns,spec.tag)
  }
  const chart = Array.from(rows.values(),row=>row.candle)
  assert.equal(chart.length,spec.rows,spec.id)
  assert.equal(chart[0].time,spec.first,spec.id)
  assert.equal(chart.at(-1).time,spec.last,spec.id)
  assert.ok(chart.every((bar,i)=>bar.closeTime>bar.time && (i===0 || chart[i-1].closeTime<=bar.time)),spec.id)
  return {spec,source,rows,chart,titles}
}

function readSiteEvents(receipt,snapshot,definitions,tag='PINE_MOPS_FINANCIAL_API') {
  assert.equal(receipt.match(/PINE_MOPS_FINANCIAL_INPUT ([a-f0-9]{64})/)?.[1],sha(snapshot),'site fixture digest')
  const data = new Map()
  const eventPattern = new RegExp(tag+' (\\S+) (\\S+) (\\S+) (\\S+) (\\[.*?\\])$')
  for(const line of receipt.split(/\r?\n/)){
    const match = line.match(eventPattern)
    if(!match)continue
    const [,ticker,field,period,unit,json] = match
    const key = seriesKey({ticker,field,period})
    assert.ok(definitions.has(key) && !data.has(key),key)
    assert.equal(unit,definitions.get(key).unit,key)
    data.set(key,JSON.parse(json))
  }
  assert.equal(data.size,definitions.size)
  return data
}

function reconcileFinancialClocks(cases,definitions,site,reasonForMissing=()=>undefined){
  const plotted = (sample,name)=>Array.from(sample.rows.values())
    .filter(row=>row.values[name]!==null)
    .map(row=>({time:row.candle.time,closeTime:row.candle.closeTime,value:row.values[name]}))
  const byId = new Map(cases.map(sample=>[sample.spec.id,sample]))
  const clocks = ['1D','60'].map(frame=>['2330','6488'].map(symbol=>byId.get(symbol+'-'+frame+'-v6')))
  const [daily,hourly] = clocks
  const native = new Map(), emptyPeriods = [], sourceChecks = []
  for(const [key,{name,ticker,field,period}] of definitions){
    const days = plotted(daily[0],name), hours = plotted(hourly[0],name)
    assert.deepEqual(plotted(daily[1],name),days,key+' daily clock')
    assert.deepEqual(plotted(hourly[1],name),hours,key+' hourly clock')
    const inputs = site.get(key)
    if(days.length===0){
      assert.equal(period,'FH')
      assert.equal(inputs.length,0,key)
      assert.ok(cases.every(sample=>plotted(sample,name).length===0),key)
      emptyPeriods.push({ticker,field,period,captures:cases.length,siteEvents:0})
    }
    let matchedHours = 0
    native.set(key,days.map(day=>{
      const inDay = point=>day.time<=point.time && point.time<day.closeTime
      const hour = hours.find(inDay)
      if(hour){
        matchedHours++
        assert.ok(sameNumericValue(hour.value,day.value),key)
      }else{
        assert.ok(day.closeTime<=hourly[0].spec.first,key+' missing hourly observation')
        assert.ok(cases.every(({spec})=>spec.first>=day.closeTime || /^1[DWM]$/.test(spec.timeframe)),
          key+' day-only clock must precede all minute replays')
      }
      const local = inputs.find(hour ? event=>event.time===hour.time : inDay)
      // Before the hourly exports start, only the native daily bar is observed.
      // Any timestamp inside that bar produces the same daily/weekly/monthly merge.
      const time = hour?.time??local?.time??day.time
      const status = !local?'unavailable':sameNumericValue(day.value,local.value)?'matched':'differentAmount'
      const reason = status==='unavailable'?reasonForMissing({ticker,field,period,day:day.time}):undefined
      sourceChecks.push({ticker,field,period,time,clock:hour?'hour-open':'day-window',
        day:{open:day.time,close:day.closeTime},site:local?.value??null,tradingView:day.value,status,reason})
      return {time,value:day.value}
    }))
    assert.equal(matchedHours,hours.length,key)
  }
  return {native,sourceChecks,emptyPeriods,clocks:clocks.flat().map(({spec})=>spec.file)}
}

function publicationChecks(filings,snapshot) {
  const values = new Map()
  for(const {dataset,symbol,date,payload} of snapshot.records){
    if(payload.stock_id!==symbol || payload.date!==date || !Number.isFinite(payload.value))continue
    const key = [dataset,symbol,date,payload.type].join('/')
    if(!values.has(key))values.set(key,new Set())
    values.get(key).add(payload.value)
  }
  const matched = {count:0,differences:[],unavailable:[]}
  for(const filing of Object.values(filings).flat()){
    const {symbol,period,published_at:published} = filing
    for(const [dataset,amounts] of [['TaiwanStockFinancialStatements',filing.thousands_twd],['TaiwanStockBalanceSheet',filing.balance_thousands_twd]]){
      for(const [field,amount] of Object.entries(amounts??{})){
        const local = values.get([dataset,symbol,period,field].join('/'))
        const expected = amount*1000
        if(local?.size===1 && local.has(expected))matched.count++
        else (local?matched.differences:matched.unavailable).push({symbol,dataset,period,published,field,expected,site:[...(local??[])]})
      }
    }
  }
  return matched
}

function honHaiNormalizationChecks(notes,sourceChecks) {
  const fields = {PRETAX_INCOME:'PreTaxIncome',TOTAL_NON_OPER_INCOME:'TotalNonoperatingIncomeAndExpense',
    TOTAL_LIABILITIES:'Liabilities'}
  const byMonth = new Map(notes.map(note=>[note.period.slice(0,7),note]))
  return sourceChecks.filter(row=>row.ticker==='TWSE_DLY:2317'&&fields[row.field]).map(row=>{
    const note = byMonth.get(new Date(row.time+28_800_000).toISOString().slice(0,7))
    assert.ok(note,row.field+' '+row.time)
    const asFiled = note.as_filed_thousands_twd[fields[row.field]]*1000
    const adjustment = (row.field==='TOTAL_LIABILITIES'?note.deferred_government_grants_thousands_twd:
      note.equity_method_profit_thousands_twd)*1000
    return {field:row.field,period:note.period,availableAt:note.available_at,document:note.document,
      asFiled,adjustment,site:row.site,tradingView:row.tradingView,
      matched:row.status==='matched'&&sameNumericValue(asFiled-adjustment,row.site)}
  })
}

function resultRows(run,sample,columns){
  if(!sample.titles.length)return logRows(pineMessages(run.logs,new RegExp('^'+sample.spec.tag+'\\|')),columns,sample.spec.tag)
  const rows = new Map()
  for(const title of sample.titles)for(const point of run.plots?.[title]??[]){
    if(!rows.has(point.time))rows.set(point.time,{values:{}})
    rows.get(point.time).values[title.slice(sample.spec.tag.length+1)] = point.value
  }
  return rows
}

async function replay(page,sample,chart,fixture,definitions,native,site,calendars,verifiedEmpty=new Set()){
  const rowsByKey = site??native
  const events = Array.from(definitions,([key,{ticker,field,period,unit}])=>({kind:'financial',ticker,field,period,
    dataset:{unit,items:rowsByKey.get(key)}}))
  const run = await executeChart(page,sample.source,chart,marketOf(sample.spec),false,sample.titles,[],events,'static',{},[],
    {logs:true,reads:true,calendars})
  const result = {status:run.status,message:run.message,matched:{},differentInputs:{},unavailable:{},
    excluded:{chart:0,initial:0,earlier:0}}
  if(run.status!=='model')return result
  const rows = resultRows(run,sample,fixture.columns)
  const bars = new Map(chart.map((bar,index)=>[bar.time,{bar,index}]))
  for(const [time,{candle,values}] of sample.rows){
    const found = bars.get(time)
    if(!found || !sameBar(candle,found.bar)){result.excluded.chart++;continue}
    if(found.index===0){result.excluded.initial++;continue}
    const actual = rows.get(time)?.values
    if(sample.titles.length)assert.equal(actual?.TIME_CLOSE,candle.closeTime,'v4 time_close')
    for(const series of fixture.series){
      const {name,gaps} = series, key = seriesKey(series)
      const reference = native.get(key)
      const expected = values[name]
      if(candle.closeTime<=reference[0]?.time && (gaps==='off'||expected!==null)){
        result.excluded.earlier++
        continue
      }
      const ref = pointAt(reference,candle,gaps)
      const local = site && pointAt(site.get(key),candle,gaps)
      const checks = !site ? result.matched :
        (site.get(key).length===0 && !verifiedEmpty.has(key)) || (ref && !local) ? result.unavailable :
        local?.time!==ref?.time || !sameNumericValue(local?.value,ref?.value) ? result.differentInputs : result.matched
      record(checks,name,time,expected,actual?.[name])
    }
  }
  return result
}

async function main(){
  const [dist,siteBars,receiptPath,reportPath] = process.argv.slice(2)
  assert.ok(dist&&siteBars&&receiptPath&&reportPath)
  const [raw,siteRaw,filingsRaw,notesRaw,epsRaw,shareRaw,shareSiteRaw,gwcRaw,gwcSiteRaw,receipt,{createPineFeed}] = await Promise.all([
    readFile(path.join(replayInputs,fixtureName)),readFile(path.join(replayInputs,siteName)),
    readFile(path.resolve(replayInputs,'..',filingsName)),readFile(path.resolve(replayInputs,'..',notesName)),
    readFile(path.resolve(replayInputs,'..',epsName)),readFile(path.resolve(replayInputs,'..',shareName)),
    readFile(path.join(replayInputs,shareSiteName)),readFile(path.resolve(replayInputs,'..',gwcName)),
    readFile(path.join(replayInputs,gwcSiteName)),
    readFile(receiptPath,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  const fixture = JSON.parse(raw), filings = JSON.parse(filingsRaw), snapshot = JSON.parse(siteRaw)
  assert.equal(receipt.match(/PINE_MOPS_FINANCIAL_NOTES ([a-f0-9]{64})/)?.[1],sha(notesRaw),'Hon Hai filing notes digest')
  assert.equal(receipt.match(/PINE_ISSUER_EPS_FACTS ([a-f0-9]{64})/)?.[1],sha(epsRaw),'issuer EPS note digest')
  assert.equal(receipt.match(/PINE_ISSUER_SHARE_FACTS ([a-f0-9]{64})/)?.[1],sha(shareRaw),'issuer share note digest')
  assert.equal(receipt.match(/PINE_ISSUER_SHARE_SITE ([a-f0-9]{64})/)?.[1],sha(shareSiteRaw),'issuer share site supplement digest')
  assert.equal(receipt.match(/PINE_GWC_COST_FACTS ([a-f0-9]{64})/)?.[1],sha(gwcRaw),'GlobalWafers cost note digest')
  assert.equal(receipt.match(/PINE_GWC_COST_SITE ([a-f0-9]{64})/)?.[1],sha(gwcSiteRaw),'GlobalWafers site supplement digest')
  const all = await Promise.all(fixture.captures.map(spec=>readCapture(spec,fixture.columns)))
  const clock = all.find(sample=>sample.spec.id==='2330-60-v6')
  const definitions = new Map(fixture.series.filter(series=>series.gaps==='on').map(series=>[seriesKey(series),series]))
  const site = readSiteEvents(receipt,siteRaw,definitions)
  const native = new Map()
  const sourceChecks = []
  for(const [key,{name,ticker,field,period}] of definitions){
    const points = Array.from(clock.rows.values()).filter(row=>row.values[name]!==null)
      .map(row=>({time:row.candle.time,value:row.values[name]}))
    assert.ok(points.length,key)
    native.set(key,points)
    for(const point of points){
      const local = site.get(key).find(value=>value.time===point.time)
      const status = !local?'unavailable':sameNumericValue(point.value,local.value)?'matched':'differentAmount'
      sourceChecks.push({ticker,field,period,time:point.time,site:local?.value??null,tradingView:point.value,status})
    }
  }
  const siteHashes = {}
  const sites = new Map()
  try{
    for(const symbol of new Set(fixture.captures.map(capture=>capture.symbol)))
      sites.set(symbol,await siteFeed(siteBars,{symbol},siteHashes,createPineFeed))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases = []
      for(const sample of all){
        const {spec} = sample, {feed,calendars} = sites.get(spec.symbol)
        const nativeReplay = await replay(page,sample,sample.chart,fixture,definitions,native,undefined,calendars)
        const chart = (await feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})).filter(bar=>bar.time<=spec.last)
        const siteReplay = await replay(page,sample,chart,fixture,definitions,native,site,calendars)
        cases.push({id:spec.id,nativeReplay,siteReplay})
        console.log(JSON.stringify({id:spec.id,native:totals(Object.values(nativeReplay.matched)),
          site:totals(Object.values(siteReplay.matched)),status:[nativeReplay.status,siteReplay.status]}))
      }
      const lane = name=>totals(cases.flatMap(row=>Object.values(row.siteReplay[name])))
      const summary = {native:totals(cases.filter(row=>row.id!==clock.spec.id).flatMap(row=>Object.values(row.nativeReplay.matched))),
        clock:totals(Object.values(cases.find(row=>row.id===clock.spec.id).nativeReplay.matched)),
        site:lane('matched'),differentInputs:lane('differentInputs'),unavailable:lane('unavailable'),
        source:Object.fromEntries(['matched','differentAmount','unavailable'].map(status=>[status,
          sourceChecks.filter(row=>row.status===status).length]))}
      const report = {runtime_sha256,fixture:fixtureName,fixture_sha256:sha(raw),clock:clock.spec.file,
        site:siteName,site_sha256:sha(siteRaw),filings:filingsName,filings_sha256:sha(filingsRaw),siteHashes,
        notes:notesName,notes_sha256:sha(notesRaw),normalized:honHaiNormalizationChecks(JSON.parse(notesRaw),sourceChecks),
        eps:epsName,eps_sha256:sha(epsRaw),
        shares:shareName,shares_sha256:sha(shareRaw),shareSite:shareSiteName,shareSite_sha256:sha(shareSiteRaw),
        gwc:gwcName,gwc_sha256:sha(gwcRaw),gwcSite:gwcSiteName,gwcSite_sha256:sha(gwcSiteRaw),
        publications:publicationChecks(filings,snapshot),sourceChecks,cases,summary}
      await writeFile(reportPath,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(row=>row.nativeReplay.status!=='model'||row.siteReplay.status!=='model') ||
        [summary.native,summary.clock,summary.site].some(row=>!row.compared||row.differences) ||
        report.normalized.length!==45||report.normalized.some(row=>!row.matched))process.exitCode=1
    })
  }finally{
    for(const {feed} of sites.values())feed.destroy()
  }
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={readCapture,readSiteEvents,reconcileFinancialClocks,replay,seriesKey}
