const assert = require('node:assert/strict')
const {readFile, readdir, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, openSiteFeed} = require('./pine-taiwan-market.cjs')
const {pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-resolution-units-20261129.json'

async function siteData(spec) {
  const saved=JSON.parse(await verified(spec.marketFixture))
  assert.equal(saved.through,spec.through)
  const calendar=JSON.parse(await verified(saved.calendar)), tape=JSON.parse(await verified(spec.tape))
  const minutes={}, stocks=new Map(), markets=new Map()
  for(const [code,{endpoint,inputs}] of Object.entries(saved.minuteSources)){
    const bytes=gunzipSync(await verified(endpoint)), response=JSON.parse(bytes)
    assert.equal(sha(bytes),endpoint.response_sha256)
    assert.equal(response.input_sha256,sha(await verified(inputs)))
    assert.equal(response.cutoff,spec.through)
    minutes[code]=response.minutes
  }
  for(const [code,ref] of Object.entries(saved.sites))
    stocks.set(code,await openSiteFeed(spec,ref,null,{calendar,tape,minutes}))
  return {
    calendars:Object.groupBy(calendar,r=>r.date.slice(0,4)),
    async market(symbol,timeframe){
      const key=symbol+'/'+timeframe
      if(!markets.has(key)){
        const feed=stocks.get(symbol.split(':').at(-1)), config={symbol,timeframe,session:spec.session}
        const bars=await feed.loadRange(config,{})
        markets.set(key,{...config,bars,symbolInfo:await feed.lookupSymbolInfo(symbol)})
      }
      return markets.get(key)
    },
    close(){for(const feed of stocks.values())feed.destroy()},
  }
}

async function replay(page,source,ref,bars,market,feeds,calendars){
  const initialInputs=ref.source==='lower'?{lower:ref.batch}:{batch:ref.batch}
  if(ref.source==='window')initialInputs.depth=ref.depth
  const r=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{
    initialInputs,calendars,logs:true,fullDiagnostic:true,reads:true,
  })
  return {status:r.status,message:r.message,lines:pineMessages(r.logs,/^TF[HRLC]\|/),
    requests:[...new Set((r.reads??[]).filter(([type])=>type==='bars').map(([,ticker,tf])=>ticker+'/'+tf))]}
}

async function main(){
  const [dist,output,filter]=process.argv.slice(2)
  assert.ok(dist&&output,'Usage: node --experimental-strip-types pine-taiwan-resolution-units.cjs DIST REPORT [capture ID prefix]')
  const {resolutionReference,logDifference,logKey,siteAlignment}=await import('../../scripts/pine-resolution-units.mjs')
  const bytes=await input(fixture),spec=JSON.parse(bytes),sources={}
  for(const [name,ref] of Object.entries(spec.sources))sources[name]=(await verified(ref)).toString('utf8')
  const site=await siteData(spec),report={fixture,fixture_sha256:sha(bytes),cases:[]}
  const assets=path.join(dist,'assets'), chunks=(await readdir(assets)).filter(name=>/^PineWorkspace-[\w-]+\.js$/.test(name))
  assert.equal(chunks.length,1)
  report.renderer_sha256=sha(await readFile(path.join(assets,chunks[0])))
  try{
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of spec.captures.filter(r=>!filter||r.id.startsWith(filter))){
        const csv=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
        assert.equal(sha(csv),ref.csv_sha256)
        const raw=resolutionReference(csv,ref),{bars,...host}=await site.market(ref.symbol,ref.timeframe)
        const feeds=[],controls=[]
        for(const [tf,observed] of raw.frames){
          const feed=await site.market(ref.peer,tf)
          feeds.push(feed)
          // Feed only OHLCV and timestamps. The script itself must produce
          // the booleans, periods, multiplier, order and missing values.
          controls.push({...feed,bars:[...observed.values()].sort((a,b)=>a.time-b.time)})
        }
        const scope=siteAlignment(ref,raw,bars,feeds)
        const run=(values,requests)=>replay(page,sources[ref.source],ref,values,host,requests,site.calendars)
        const native=await run(raw.hosts.map(h=>h.header.bar),controls)
        const local=await run(bars,feeds)
        const result=r=>({status:r.status,message:r.message,requests:r.requests,...logDifference(raw.lines,r.lines)})
        const byKey=new Map(local.lines.map(line=>[logKey(line),line]))
        assert.equal(byKey.size,local.lines.length,ref.id+' duplicate site record')
        const differences=scope.aligned.filter(i=>byKey.get(logKey(raw.lines[i]))!==raw.lines[i])
        const record={id:ref.id,csv_sha256:ref.csv_sha256,native:result(native),site:result(local),
          ...scope,alignedDifferences:differences.map(i=>[i,byKey.get(logKey(raw.lines[i]))??null])}
        report.cases.push(record)
        if(report.cases.length%10===0||filter||native.status!=='model'||local.status!=='model'||record.native.changes.length||differences.length)
          console.log(ref.id,'native',record.native.changes.length, native.message??'','same inputs',scope.aligned.length,'differ',differences.length,local.message??'')
      }
    })
  }finally{site.close()}
  assert.ok(report.cases.length)
  await writeFile(output,JSON.stringify(report)+'\n')
  const sum=f=>report.cases.reduce((n,c)=>n+f(c),0)
  console.log('Cases',report.cases.length,'native rows',sum(c=>c.native.count),'native differences',sum(c=>c.native.changes.length),
    'same site inputs',sum(c=>c.aligned.length),'same-input differences',sum(c=>c.alignedDifferences.length))
  assert.ok(report.cases.every(c=>c.native.status==='model'&&c.site.status==='model'&&
    !c.native.changes.length&&!c.alignedDifferences.length),'See preserved comparisons')
}

module.exports={fixture,siteData}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
