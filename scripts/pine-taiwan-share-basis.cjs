// Usage: node --experimental-strip-types scripts/pine-taiwan-share-basis.cjs <preview> <site-bar-dir> <Go test log> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {readCapture,readSiteEvents,reconcileFinancialClocks,replay,seriesKey} = require('./pine-taiwan-financial-filings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-share-basis-20261125.json'
const priorName = 'pine-tv-taiwan-eps-components-20261125.json'
const siteName = 'pine-site-taiwan-financial-filings-20261125.json'
const supplementName = 'pine-site-taiwan-share-basis-20261125.json'
const factsName = 'internal/httpapi/pine_issuer_share_basis.json'
const epsName = 'internal/httpapi/pine_issuer_financial_eps.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function compareNativeCaptures(previous,current,columns){
  let bars = 0
  const differences = [], differentInputs = []
  for(const [time,old] of previous.rows){
    const newer = current.rows.get(time)
    if(!newer || !sameBar(old.candle,newer.candle)){
      differentInputs.push({time,previous:old.candle,current:newer?.candle??null})
      continue
    }
    bars++
    for(const name of columns)
      if(!sameNumericValue(old.values[name],newer.values[name]))
        differences.push({time,series:name,previous:old.values[name],current:newer.values[name]})
  }
  return {previous:previous.spec.file,current:current.spec.file,bars,values:bars*columns.length,differences,differentInputs}
}

function checkShareInputs(facts,snapshot){
  const values = new Map()
  for(const {symbol,date,payload} of snapshot.records){
    if(payload.stock_id!==symbol||payload.date!==date||!Number.isFinite(payload.value))continue
    const key = [symbol,date,payload.type].join('/')
    if(!values.has(key))values.set(key,new Set())
    values.get(key).add(payload.value)
  }
  return Object.entries(facts).map(([ticker,records])=>{
    for(const record of records){
      const symbol = ticker.split(':')[1]
      for(const [component,expected] of [[record.capital_field,record.capital_twd],
        ['NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',record.treasury_shares]]){
        const key = [symbol,record.date,component].join('/')
        assert.deepEqual(values.get(key),new Set([expected]),key)
      }
    }
    return {ticker,verified:records.length,first:records[0].date,last:records.at(-1).date}
  })
}

function sourceReason({ticker,field,period,day,status}){
  const month = new Date(day.open).toISOString().slice(0,7)
  if(status==='unavailable'&&period==='TTM'&&month<'2022-12')
    return 'The earlier quarters have no matched issuer EPS inputs in the site replay.'
  if(status==='differentAmount'&&ticker==='TWSE_DLY:2317'&&month>='2025-03'&&month<='2025-12'&&
    /^(?:EARNINGS_PER_SHARE_|BASIC_SHARES_|DILUTED_SHARES_)/.test(field))
    return 'The March 2025 native basic and diluted share counts equal the March 2024 comparatives. The site uses the March 2025 filing for that quarter and trailing windows containing it.'
  if(status==='differentAmount'&&ticker==='TPEX:6488'&&(month==='2022-03'||month==='2022-12'&&period==='TTM'))
    return 'Native diluted shares equal basic shares. The filing discloses a separate diluted share count for the quarter.'
  if(status==='differentAmount'&&ticker==='TPEX:6488'&&month==='2023-09'&&field==='DILUTED_NET_INCOME')
    return 'Native equals the filed basic net income. The site uses the separately disclosed diluted numerator.'
  if(status==='differentAmount'&&ticker==='TPEX:6488'&&month==='2026-06'&&period==='TTM')
    return 'The last decimal differs after the four quarterly amounts are combined.'
}

async function main(){
  const [dist,siteBars,receiptPath,reportPath] = process.argv.slice(2)
  assert.ok(dist&&siteBars&&receiptPath&&reportPath)
  const [fixtureRaw,priorRaw,siteRaw,supplementRaw,factsRaw,epsRaw,receipt,{createPineFeed}] = await Promise.all([
    ...[fixtureName,priorName,siteName,supplementName].map(name=>readFile(path.join(replayInputs,name))),
    ...[factsName,epsName].map(name=>readFile(path.resolve(replayInputs,'..',name))),
    readFile(receiptPath,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  for(const [tag,bytes] of [['PINE_ISSUER_SHARE_SITE',supplementRaw],['PINE_ISSUER_SHARE_FACTS',factsRaw],['PINE_ISSUER_EPS_FACTS',epsRaw]])
    assert.equal(receipt.match(new RegExp(tag+' ([a-f0-9]{64})'))?.[1],sha(bytes),tag)
  const fixture=JSON.parse(fixtureRaw), older=JSON.parse(priorRaw)
  const cases=await Promise.all(fixture.captures.map(spec=>readCapture(spec,fixture.columns)))
  const byId=new Map(cases.map(sample=>[sample.spec.id,sample]))
  const repeatIds=['2330-1D-v6','2330-60-v6','6488-60-v6','6488-1D-v6','6488-1W-v6','6488-1M-v6','6488-1D-v5','6488-1D-v4']
  const repeat=await Promise.all(repeatIds.map(async id=>compareNativeCaptures(
    await readCapture(older.captures.find(spec=>spec.id===id),older.columns),byId.get(id),older.columns)))
  const definitions=new Map(fixture.series.filter(series=>series.gaps==='on').map(series=>[seriesKey(series),series]))
  const site=readSiteEvents(receipt,siteRaw,definitions,'PINE_ISSUER_SHARE_API')
  const {native,sourceChecks,emptyPeriods,clocks}=reconcileFinancialClocks(cases,definitions,site)
  for(const check of sourceChecks)if(check.status!=='matched')check.reason=sourceReason(check)
  const verifiedEmpty=new Set(emptyPeriods.map(seriesKey))
  const shareInputs=checkShareInputs(JSON.parse(factsRaw),JSON.parse(supplementRaw))
  const siteHashes={}, feeds=new Map()
  try{
    for(const symbol of new Set(cases.map(({spec})=>spec.symbol)))
      feeds.set(symbol,await siteFeed(siteBars,{symbol},siteHashes,createPineFeed))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const results=[]
      for(const sample of cases){
        const {spec}=sample, {feed,calendars}=feeds.get(spec.symbol)
        const nativeReplay=await replay(page,sample,sample.chart,fixture,definitions,native,undefined,calendars)
        const chart=(await feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})).filter(bar=>bar.time<=spec.last)
        const siteReplay=await replay(page,sample,chart,fixture,definitions,native,site,calendars,verifiedEmpty)
        results.push({id:spec.id,nativeReplay,siteReplay})
        console.log(JSON.stringify({id:spec.id,native:totals(Object.values(nativeReplay.matched)),
          site:totals(Object.values(siteReplay.matched)),status:[nativeReplay.status,siteReplay.status]}))
      }
      const lane=name=>totals(results.flatMap(row=>Object.values(row.siteReplay[name])))
      const summary={native:totals(results.flatMap(row=>Object.values(row.nativeReplay.matched))),
        site:lane('matched'),differentInputs:lane('differentInputs'),unavailable:lane('unavailable'),
        source:Object.fromEntries(['matched','differentAmount','unavailable'].map(status=>[status,
          sourceChecks.filter(row=>row.status===status).length]))}
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256:sha(fixtureRaw),prior:priorName,
        prior_sha256:sha(priorRaw),repeat,clocks,site:siteName,site_sha256:sha(siteRaw),siteHashes,
        supplement:supplementName,supplement_sha256:sha(supplementRaw),facts:factsName,facts_sha256:sha(factsRaw),
        eps:epsName,eps_sha256:sha(epsRaw),shareInputs,emptyPeriods,sourceChecks,cases:results,summary}
      await writeFile(reportPath,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(results.some(row=>row.nativeReplay.status!=='model'||row.siteReplay.status!=='model') ||
        [summary.native,summary.site].some(row=>!row.compared||row.differences) ||
        sourceChecks.some(row=>row.status!=='matched'&&!row.reason))process.exitCode=1
    })
  }finally{
    for(const {feed} of feeds.values())feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
