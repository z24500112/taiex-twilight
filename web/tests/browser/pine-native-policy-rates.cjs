const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {build}=require('esbuild')
const {compareChartSeries,executeChart,parseChartExport,replayInputs}=require('./pine-test-browser.cjs')

const usSource='internal/httpapi/pine_economic_us_rate.json'
const usSourceHash='a26a51096092eb1d064a581a18289d1063ad1997f556df38d85bbef8ef099b51'
const captureFile='pine-tv-policy-rates-iab-20261124.json'
const captureHash='73fee8d11cbd055a933bc49a55b909be3e9ca09e9c3d1f3f064e335979fe0a3a'
const sha=value=>createHash('sha256').update(value).digest('hex')

async function textWithHash(file,hash){
  const text=(await readFile(file,'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),hash,file)
  return text
}

async function fedPolicyRates(observations){
  const raw=await textWithHash(path.resolve(replayInputs,'..',usSource),usSourceHash)
  const published=JSON.parse(raw)
  const items=published.map(({date,low,rate,released_at,source})=>{
    assert.match(source,/^https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary\d{8}a\.htm$/)
    assert.ok(low<=rate && released_at.startsWith(date+'T'))
    const time=Date.parse(date),availableAt=Date.parse(released_at)
    assert.ok(availableAt>=time&&availableAt<time+86400000)
    return {time,value:rate,availableAt}
  })
  const reference=observations.find(o=>o.symbol==='ECONOMICS:USINTR').bars
  assert.deepEqual(items.map(({time,value})=>({time,value})),reference.map(({time,value})=>({time,value})))
  return {items,proof:{source:usSource,source_sha256:usSourceHash,matched:items.length,first:published[0].date,last:published.at(-1).date,
    publicationTimes:[...new Set(published.map(p=>p.released_at.slice(11,16)))].sort()}}
}

async function economicBrowserFeed(series){
  // Execute the application's actual dataset routing and bar conversion. The
  // official snapshots serve the same authenticated endpoint payload as Go.
  const bundled=await build({entryPoints:[path.resolve(__dirname,'../../src/pine-feed.ts')],bundle:true,
    platform:'node',format:'esm',write:false,logLevel:'silent'})
  const {createPineFeed}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].contents).toString('base64'))
  const cutoff='2026-11-24', end=Date.parse(cutoff+'T23:59:59.999+08:00')
  const reads=[]
  const responses=new Map(Object.entries(series).map(([symbol,points])=>{
    const [,region,field]=/^ECONOMICS:(US|TW)(INTR|CPI|NFP|IRYY|UR)$/.exec(symbol)
    const request='/pine-data/'+region+'?function=economic&field='+field+'&end='+cutoff
    const units={INTR:'percent',CPI:'index',NFP:'count',IRYY:'percent',UR:'percent'}
    return [request,{unit:units[field],items:points.filter(p=>p.availableAt<=end)}]
  }))
  const feed=createPineFeed(cutoff,async request=>{
    assert.ok(responses.has(request),request)
    reads.push(request)
    return responses.get(request)
  })
  try{
    const prices=await Promise.all(Object.keys(series).map(async symbol=>{
      const bars=await feed.loadRange({symbol,timeframe:'1D'},{})
      const symbolInfo=await feed.lookupSymbolInfo(symbol)
      assert.equal(bars.length,series[symbol].length)
      assert.ok(bars.every(bar=>Number.isNaN(bar.volume) && !bar.missing && bar.open===bar.close && bar.high===bar.close && bar.low===bar.close))
      return ['1D','D'].map(timeframe=>({symbol,timeframe,bars,symbolInfo}))
    }))
    return {feeds:prices.flat(),reads:reads.sort()}
  }finally{feed.destroy()}
}

async function replayRateCandles(page,markets,policyRates){
  const manifest=await textWithHash(path.join(replayInputs,captureFile),captureHash)
  const fixture=JSON.parse(manifest)
  const {feeds,reads}=await economicBrowserFeed(policyRates)
  const events=['US','TW'].map(region=>({kind:'economic',ticker:region,field:'INTR',
    dataset:{unit:'percent',items:policyRates['ECONOMICS:'+region+'INTR']}}))
  const captures=[]
  for(const {sourceLines,titles,...ref} of fixture.captures){
    const source=sourceLines.join('\n')
    assert.equal(sha(source),ref.source_sha256)
    assert.equal(sourceLines[0],'//@version='+ref.version)
    const zipped=await readFile(path.join(replayInputs,ref.file)), raw=gunzipSync(zipped)
    assert.equal(sha(zipped),ref.sha256)
    assert.equal(sha(raw),ref.csv_sha256)
    const rows=parseChartExport(raw,titles,{allowExtra:true})
    assert.equal(rows.length,ref.rows)
    assert.equal(rows[0].bar.time,ref.firstBar)
    assert.equal(rows.at(-1).bar.time,ref.lastBar)
    assert.deepEqual(rows.at(-1).values.slice(0,2),[ref.formingClose,Number(ref.liveOnExport)])
    assert.ok(rows.slice(0,-1).every(r=>r.values[1]===0 && Number.isSafeInteger(r.values[0]) && r.values[0]>r.bar.time))
    const bars=rows.slice(0,-1).map(({bar,values})=>({...bar,closeTime:values[0]}))
    const measured=rows.slice(1,-1)
    const market=markets[ref.chart==='btc-day'?'btc':'tw'], primary={symbol:ref.symbol,timeframe:ref.timeframe,
      session:'regular',symbolInfo:{...market,tickerid:ref.symbol}}
    const run=await executeChart(page,source,bars,primary,false,titles,feeds,events,'static',{},[],{reads:true})
    const checks=Object.fromEntries(titles.map((title,i)=>[title,
      compareChartSeries(run.plots?.[title]?.slice(1),measured,i,(actual,expected)=>actual===expected)]))
    captures.push({...ref,inputBars:bars.length,comparedBars:measured.length,warmup:1,status:run.status,
      prepared:run.prepared,rendered:run.rendered,message:run.message??null,reads:run.reads,checks})
  }
  const checks=captures.flatMap(c=>Object.values(c.checks))
  return {fixture:'testdata/'+captureFile,fixture_sha256:captureHash,source:fixture.source,
    directSourceChart:fixture.directSourceChart,reads,captures,comparisons:checks.reduce((n,c)=>n+c.compared,0),
    differences:checks.reduce((n,c)=>n+c.differences,0)}
}

module.exports={fedPolicyRates,replayRateCandles,economicBrowserFeed}
