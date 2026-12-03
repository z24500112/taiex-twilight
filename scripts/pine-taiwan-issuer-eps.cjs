// Usage: node --experimental-strip-types scripts/pine-taiwan-issuer-eps.cjs <preview> <site-bar-dir> <Go test log> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')
const {readCapture,readSiteEvents,replay,seriesKey} = require('./pine-taiwan-financial-filings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-eps-components-20261125.json'
const siteName = 'pine-site-taiwan-financial-filings-20261125.json'
const epsName = 'internal/httpapi/pine_issuer_financial_eps.json'
const shareName = 'internal/httpapi/pine_issuer_share_basis.json'
const shareSiteName = 'pine-site-taiwan-share-basis-20261125.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function nativePoints(sample,definitions){
  return new Map(Array.from(definitions,([key,{name}])=>[key,Array.from(sample.rows.values())
    .filter(row=>row.values[name]!==null).map(row=>({time:row.candle.time,value:row.values[name]}))]))
}

async function main(){
  const [dist,siteBars,receiptPath,reportPath] = process.argv.slice(2)
  assert.ok(dist && siteBars && receiptPath && reportPath)
  const [fixtureRaw,siteRaw,epsRaw,shareRaw,shareSiteRaw,receipt,{createPineFeed}] = await Promise.all([
    readFile(path.join(replayInputs,fixtureName)),readFile(path.join(replayInputs,siteName)),
    readFile(path.resolve(replayInputs,'..',epsName)),readFile(path.resolve(replayInputs,'..',shareName)),
    readFile(path.join(replayInputs,shareSiteName)),readFile(receiptPath,'utf8'),import('../web/src/pine-feed.ts'),
  ])
  assert.equal(receipt.match(/PINE_ISSUER_EPS_FACTS ([a-f0-9]{64})/)?.[1],sha(epsRaw),'issuer EPS note digest')
  assert.equal(receipt.match(/PINE_ISSUER_SHARE_FACTS ([a-f0-9]{64})/)?.[1],sha(shareRaw),'issuer share note digest')
  assert.equal(receipt.match(/PINE_ISSUER_SHARE_SITE ([a-f0-9]{64})/)?.[1],sha(shareSiteRaw),'issuer share site supplement digest')
  const fixture = JSON.parse(fixtureRaw)
  const cases = await Promise.all(fixture.captures.map(spec=>readCapture(spec,fixture.columns)))
  const clocks = ['2330-60-v6','6488-60-v6'].map(id=>cases.find(item=>item.spec.id===id))
  const definitions = new Map(fixture.series.filter(series=>series.gaps==='on').map(series=>[seriesKey(series),series]))
  const site = readSiteEvents(receipt,siteRaw,definitions,'PINE_ISSUER_EPS_API')
  const [native,secondClock] = clocks.map(item=>nativePoints(item,definitions))
  assert.deepEqual(secondClock,native,'identical issuer events from two different hourly chart contexts')
  const sourceChecks = [], emptyPeriods = []
  for(const [key,definition] of definitions){
    const {ticker,field,period} = definition
    const input = site.get(key)
    for(const point of native.get(key)){
      const local = input.find(event=>event.time===point.time)
      const status = !local?'unavailable':sameNumericValue(point.value,local.value)?'matched':'differentAmount'
      sourceChecks.push({ticker,field,period,time:point.time,site:local?.value??null,tradingView:point.value,status})
    }
    if(!native.get(key).length)emptyPeriods.push({ticker,field,period,siteEvents:input.length})
  }
  assert.equal(sourceChecks.length,270)
  assert.equal(emptyPeriods.length,8)
  assert.ok(emptyPeriods.every(row=>row.period==='FH' && row.siteEvents===0))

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
        const siteReplay = await replay(page,sample,chart,fixture,definitions,native,site,calendars)
        results.push({id:spec.id,nativeReplay,siteReplay})
        console.log(JSON.stringify({id:spec.id,native:totals(Object.values(nativeReplay.matched)),
          site:totals(Object.values(siteReplay.matched)),status:[nativeReplay.status,siteReplay.status]}))
      }
      const lane = name=>totals(results.flatMap(row=>Object.values(row.siteReplay[name])))
      const summary = {native:totals(results.flatMap(row=>Object.values(row.nativeReplay.matched))),
        site:lane('matched'),differentInputs:lane('differentInputs'),unavailable:lane('unavailable'),
        source:Object.fromEntries(['matched','differentAmount','unavailable'].map(status=>[status,
          sourceChecks.filter(row=>row.status===status).length]))}
      const report = {runtime_sha256,fixture:fixtureName,fixture_sha256:sha(fixtureRaw),
        clocks:clocks.map(item=>item.spec.file),site:siteName,site_sha256:sha(siteRaw),siteHashes,
        eps:epsName,eps_sha256:sha(epsRaw),shares:shareName,shares_sha256:sha(shareRaw),
        shareSite:shareSiteName,shareSite_sha256:sha(shareSiteRaw),emptyPeriods,sourceChecks,cases:results,summary}
      await writeFile(reportPath,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(results.some(row=>row.nativeReplay.status!=='model' || row.siteReplay.status!=='model') ||
        [summary.native,summary.site].some(row=>!row.compared || row.differences))process.exitCode=1
    })
  }finally{
    for(const {feed} of feeds.values())feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
