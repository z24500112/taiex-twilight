const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {sameNumericValue}=require('./pine-logs.cjs')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {fedPolicyRates,replayRateCandles,economicBrowserFeed}=require('./pine-native-policy-rates.cjs')
const {blsMonthlyEvidence,replayMonthlyCharts}=require('./pine-native-bls.cjs')
const {replayDgbasMonthly}=require('./pine-native-dgbas.cjs')

const fixtureName='pine-tv-economic-20261124.json'
const fixtureHash='9b2c67e947fcf528f2d5106c607cdd2c855e2e82188ec6815b6e435b320247a5'
const policyRateFile='internal/httpapi/pine_economic_tw_rate.json'
const policyRateHash='f6588aa7efcb21e9618d730b7ed34f09db554877fd97dde7522fc2bd82b1c71d'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const day=86400000, hour=3600000

async function readCapture({sourceLines,...reference}){
  const source=sourceLines.join('\n')
  assert.equal(sha(source),reference.source_sha256)
  assert.equal(sourceLines[0],'//@version='+reference.version)
  const zipped=await readFile(path.join(replayInputs,reference.file)), raw=gunzipSync(zipped)
  assert.equal(sha(zipped),reference.sha256)
  assert.equal(sha(raw),reference.csv_sha256)
  const header=raw.toString('utf8').split(/\r?\n/,1)[0]
  assert.deepEqual(header.split(','),reference.columns)
  const rows=parseChartExport(raw,reference.titles,{allowExtra:true})
  assert.equal(rows.length,reference.rows)
  assert.equal(rows[0].bar.time,reference.firstBar)
  assert.equal(rows.at(-1).bar.time,reference.lastBar)
  assert.equal(reference.formingBar,reference.lastBar)
  if(reference.category==='data'){
    assert.ok(rows.slice(0,-1).every(row=>row.values.at(-1)===0))
    assert.equal(rows.at(-1).values.at(-1),Number(reference.liveOnExport))
  }
  return {reference,source,rows}
}

function sourceObservations(capture,datasets){
  const {reference,rows}=capture
  return datasets.map(dataset=>{
    const key='Economic v'+reference.version+' '+dataset.region+dataset.field
    const source=reference.titles.indexOf(key+' date')
    assert.ok(source>=0)
    const bars=rows.slice(0,-1).flatMap(({values})=>{
      const [time,closeTime,value]=values.slice(source,source+3)
      if(time===null){
        assert.equal(closeTime,null)
        assert.equal(value,null)
        return []
      }
      assert.ok(Number.isSafeInteger(time)&&Number.isSafeInteger(closeTime)&&closeTime>time&&Number.isFinite(value))
      return [{time,closeTime,value}]
    })
    assert.ok(bars.length>0&&bars.every((bar,i)=>bar.time>(bars[i-1]?.time??0)))
    return {...dataset,bars}
  })
}

function marketFor(fixture,reference){
  const {symbol,...info}=fixture.market[reference.market]
  return {symbol,timeframe:reference.timeframe,session:'regular',symbolInfo:{...info,tickerid:symbol}}
}

function barsFor(capture){
  const {reference,rows}=capture
  return rows.slice(0,-1).map(({bar})=>{
    // The TWSE regular session ends at 13:30 Taipei. Its last hourly bar
    // covers 13:00 through 13:30, even if the next bar opens after a break.
    const closeTime=reference.market==='btc'?bar.time+day:
      Math.min(reference.timeframe==='60'?bar.time+hour:Infinity,Math.floor(bar.time/day)*day+5.5*hour)
    assert.ok(closeTime>bar.time)
    return {...bar,closeTime}
  })
}

function secondaryFeeds(observations){
  return observations.flatMap(({symbol,bars,unit})=>{
    const symbolInfo={ticker:symbol.split(':')[1],tickerid:symbol,prefix:'ECONOMICS',timezone:'Etc/UTC',session:'24x7',
      type:'economic',...(unit==='USD'?{currency:'USD'}:{})}
    // Those three fields are the only expressions of the secondary candles.
    const projected=bars.map(({time,closeTime,value})=>({time,closeTime,close:value}))
    return ['1D','D'].map(timeframe=>({symbol,timeframe,bars:projected,symbolInfo}))
  })
}

async function cbcPolicyRates(observations){
  const text=(await readFile(path.resolve(replayInputs,'..',policyRateFile),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),policyRateHash)
  const releases=JSON.parse(text)
  const items=releases.map(({date,rate,source})=>{
    assert.match(source,/^https:\/\/www\.cbc\.gov\.tw\/en\/cp-/)
    const time=Date.parse(date)
    return {time,value:rate,availableAt:time+16*hour-1}
  })
  const raw=observations.find(d=>d.symbol==='ECONOMICS:TWINTR').bars
  assert.deepEqual(items.map(({time,value})=>({time,value})),raw.map(({time,value})=>({time,value})))
  return {items,proof:{source:policyRateFile,source_sha256:policyRateHash,matched:items.length,
    first:releases[0].date,last:releases.at(-1).date}}
}

function eventData(observations,diagnostics,policyRates){
  const series=observations.map(({region,field,unit,symbol,bars})=>({kind:'economic',ticker:region,field,
    dataset:{unit,items:policyRates[symbol]??bars.map(({time,value})=>({time,value}))}}))
  const missing=diagnostics.filter(c=>c.version===6).map(({region,field,message})=>
    ({kind:'economic',ticker:region,field,error:{status:404,message}}))
  // A request gateway expects canonical identifiers. A worker that sends an
  // unnormalized alias receives the same missing-key response as the API.
  const aliases=[['tw','INTR'],['TW','intr'],['tw','intr']].map(([ticker,field])=>
    ({kind:'economic',ticker,field,error:{status:404,message:'Noncanonical economic fixture key'}}))
  return [...series,...missing,...aliases]
}

async function replayCapture(page,capture,fixture,feeds,events){
  const {reference,source,rows}=capture
  const {id,version,market,timeframe,category,formingBar,liveOnExport,file,sha256,csv_sha256,source_sha256,exportedAt,titles}=reference
  const primary=marketFor(fixture,reference), bars=barsFor(capture)
  // The two TWSE exports begin inside the loaded chart history. Keep the
  // first exported candle as warm-up for sparse series' initial delivery.
  const warmup=market==='tw'?1:0
  const measured=rows.slice(warmup,-1)
  const run=await executeChart(page,source,bars,primary,false,titles,category==='data'?feeds:[],events,
    'static',{},[],{reads:true})
  const proof={id,version,market,timeframe,category,file,sha256,csv_sha256,source_sha256,exportedAt,formingBar,liveOnExport,
    inputBars:bars.length,bars:measured.length,warmup,first:measured[0].bar.time,last:measured.at(-1).bar.time,
    status:run.status,prepared:run.prepared,rendered:run.rendered,
    message:run.message??null,reads:run.reads}
  if(run.status!=='model')return proof
  const checks=Object.fromEntries(titles.map((title,i)=>[title,
    compareChartSeries(run.plots[title]?.slice(warmup),measured,i,sameNumericValue)]))
  return {...proof,checks}
}

function comparisonTotals(captures){
  const results={economic:{compared:0,differences:0},security:{compared:0,differences:0},barState:{compared:0,differences:0}}
  for(const {checks} of captures)for(const [name,check] of Object.entries(checks??{})){
    const group=results[name.endsWith(' realtime')?'barState':/ (date|end|source)$/.test(name)?'security':'economic']
    group.compared+=check.compared
    group.differences+=check.differences
  }
  return results
}

async function replayNativeEconomic(page){
  const manifest=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(manifest),fixtureHash)
  const fixture=JSON.parse(manifest)
  const captures=await Promise.all(fixture.captures.map(readCapture))
  const observations=sourceObservations(captures.find(c=>c.reference.id==='btc-v6'),fixture.datasets)
  assert.deepEqual(sourceObservations(captures.find(c=>c.reference.id==='btc-v5'),fixture.datasets),observations)
  const cbc=await cbcPolicyRates(observations), fed=await fedPolicyRates(observations)
  const monthly=await blsMonthlyEvidence(observations)
  const policyRates={'ECONOMICS:TWINTR':cbc.items,'ECONOMICS:USINTR':fed.items}
  const monthlyPrices=await economicBrowserFeed(monthly.series)
  const feeds=secondaryFeeds(observations.filter(o=>!Object.hasOwn(monthly.series,o.symbol))).concat(monthlyPrices.feeds)
  const events=eventData(observations,fixture.diagnostics,{...policyRates,...monthly.series})
  const results=[]
  for(const capture of captures)results.push(await replayCapture(page,capture,fixture,feeds,events))
  const diagnostics=[]
  const basis=captures.find(c=>c.reference.id==='btc-v6')
  for(const {sourceLines,...ref} of fixture.diagnostics){
    const source=sourceLines.join('\n')
    assert.equal(sha(source),ref.source_sha256)
    const outcome=await executeChart(page,source,barsFor(basis).slice(0,3),marketFor(fixture,basis.reference),false,[],[],events,
      'static',{},[],{reads:true})
    diagnostics.push({...ref,status:outcome.status,prepared:outcome.prepared,rendered:outcome.rendered,
      localMessage:outcome.message??null,reads:outcome.reads})
  }
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    observations:observations.map(({bars,...dataset})=>({...dataset,points:bars.length,first:bars[0],last:bars.at(-1),
      observations_sha256:sha(JSON.stringify(bars))})),cbcPolicyRate:cbc.proof,fedPolicyRate:fed.proof,
    totals:comparisonTotals(results),captures:results,diagnostics,rateCandles:await replayRateCandles(page,fixture.market,policyRates),
    blsMonthly:{...await replayMonthlyCharts(page,fixture.market.btc,monthly),priceFeedReads:monthlyPrices.reads},
    dgbasMonthly:await replayDgbasMonthly(page,fixture.market,observations)}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeEconomic(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({totals:report.totals,cbcPolicyRate:report.cbcPolicyRate,fedPolicyRate:report.fedPolicyRate,
      rateCandles:{comparisons:report.rateCandles.comparisons,differences:report.rateCandles.differences},
      blsMonthly:{comparisons:report.blsMonthly.comparisons,differences:report.blsMonthly.differences},
      dgbasMonthly:{sameInputs:report.dgbasMonthly.sameInputs,siteVsNative:report.dgbasMonthly.siteVsNative},
      failures:report.captures.filter(c=>c.status!=='model'||!c.prepared||!c.rendered)
        .map(({id,status,message})=>({id,status,message})),
      diagnostics:report.diagnostics.map(c=>[c.id,c.version,c.status,c.localMessage])}))
  })
}

module.exports={replayNativeEconomic}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
