// Usage: node --experimental-strip-types scripts/pine-taiwan-gwc-costs.cjs <preview> <site-bar-dir> <Go test log> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {readCapture,readSiteEvents,reconcileFinancialClocks,replay,seriesKey} = require('./pine-taiwan-financial-filings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-gwc-costs-20261125.json'
const siteName = 'pine-site-taiwan-financial-filings-20261125.json'
const supplementName = 'pine-site-taiwan-gwc-costs-20261125.json'
const factsName = 'internal/httpapi/pine_globalwafers_costs.json'
const firstIncompleteTTM = Date.parse('2022-03-31T09:00:00+08:00')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function reconcileFilingInputs(facts,site,supplement){
  const amounts = new Map()
  for(const {symbol,date,dataset,payload} of [...site.records,...supplement.records]){
    if(symbol!=='6488'||payload.stock_id!==symbol||payload.date!==date)continue
    const key = [dataset,date,payload.type].join('/')
    if(!amounts.has(key))amounts.set(key,new Set())
    amounts.get(key).add(payload.value)
  }
  let statementAmounts = 0, cashYtdAmounts = 0
  for(const fact of facts){
    for(const [field,amount] of Object.entries(fact.filed)){
      const key = ['TaiwanStockFinancialStatements',fact.date,field].join('/')
      assert.deepEqual(amounts.get(key),new Set([1000*amount]),key)
      statementAmounts++
    }
    for(const [field,amount] of [['Depreciation',fact.depreciation.year_to_date],['AmortizationExpense',fact.amortization.year_to_date]]){
      const key = ['TaiwanStockCashFlowsStatement',fact.date,field].join('/')
      assert.deepEqual(amounts.get(key),new Set([1000*amount]),key)
      cashYtdAmounts++
    }
  }
  return {first:facts[0].date,last:facts.at(-1).date,reports:facts.length,statementAmounts,cashYtdAmounts}
}

async function main(){
  const [dist,siteBars,receiptPath,reportPath] = process.argv.slice(2)
  assert.ok(dist&&siteBars&&receiptPath&&reportPath)
  const [fixtureRaw,siteRaw,supplementRaw,factsRaw,receipt,{createPineFeed}] = await Promise.all([
    readFile(path.join(replayInputs,fixtureName)),readFile(path.join(replayInputs,siteName)),
    readFile(path.join(replayInputs,supplementName)),readFile(path.resolve(replayInputs,'..',factsName)),
    readFile(receiptPath,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  assert.equal(receipt.match(/PINE_GWC_COST_SITE ([a-f0-9]{64})/)?.[1],sha(supplementRaw),'site supplement digest')
  assert.equal(receipt.match(/PINE_GWC_COST_FACTS ([a-f0-9]{64})/)?.[1],sha(factsRaw),'filing note digest')
  const fixture = JSON.parse(fixtureRaw), snapshot = JSON.parse(siteRaw)
  const filingInputs = reconcileFilingInputs(JSON.parse(factsRaw),snapshot,JSON.parse(supplementRaw))
  const cases = await Promise.all(fixture.captures.map(spec=>readCapture(spec,fixture.columns)))
  const definitions = new Map(fixture.series.filter(series=>series.gaps==='on').map(series=>[seriesKey(series),series]))
  const site = readSiteEvents(receipt,siteRaw,definitions,'PINE_GWC_COST_API')
  const {native,sourceChecks,emptyPeriods,clocks} = reconcileFinancialClocks(cases,definitions,site,
    ({ticker,period,day})=>ticker==='TPEX:6488' && period==='TTM' && day===firstIncompleteTTM
      ? 'Site records start in 2021 Q3. This trailing window also requires 2021 Q2.' : undefined)
  const verifiedEmpty = new Set(emptyPeriods.map(seriesKey))
  const siteHashes = {}, feeds = new Map()
  try{
    for(const symbol of new Set(cases.map(({spec})=>spec.symbol)))
      feeds.set(symbol,await siteFeed(siteBars,{symbol},siteHashes,createPineFeed))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const results=[]
      for(const sample of cases){
        const {spec} = sample, {feed,calendars} = feeds.get(spec.symbol)
        const nativeReplay = await replay(page,sample,sample.chart,fixture,definitions,native,undefined,calendars)
        const chart = (await feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})).filter(bar=>bar.time<=spec.last)
        const siteReplay = await replay(page,sample,chart,fixture,definitions,native,site,calendars,verifiedEmpty)
        results.push({id:spec.id,nativeReplay,siteReplay})
        console.log(JSON.stringify({id:spec.id,native:totals(Object.values(nativeReplay.matched)),
          site:totals(Object.values(siteReplay.matched)),status:[nativeReplay.status,siteReplay.status]}))
      }
      const lane = name=>totals(results.flatMap(row=>Object.values(row.siteReplay[name])))
      const summary = {native:totals(results.flatMap(row=>Object.values(row.nativeReplay.matched))),
        site:lane('matched'),differentInputs:lane('differentInputs'),unavailable:lane('unavailable'),
        source:Object.fromEntries(['matched','differentAmount','unavailable'].map(status=>[status,
          sourceChecks.filter(row=>row.status===status).length]))}
      const report = {runtime_sha256,fixture:fixtureName,fixture_sha256:sha(fixtureRaw),clocks,
        site:siteName,site_sha256:sha(siteRaw),siteHashes,supplement:supplementName,supplement_sha256:sha(supplementRaw),
        facts:factsName,facts_sha256:sha(factsRaw),filingInputs,emptyPeriods,sourceChecks,cases:results,summary}
      await writeFile(reportPath,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(results.some(row=>row.nativeReplay.status!=='model'||row.siteReplay.status!=='model') ||
        [summary.native,summary.site].some(row=>!row.compared||row.differences) ||
        summary.source.differentAmount!==0 ||
        sourceChecks.filter(row=>row.status==='unavailable').some(row=>!row.reason))
        process.exitCode=1
    })
  }finally{
    for(const {feed} of feeds.values())feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
