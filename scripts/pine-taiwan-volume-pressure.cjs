// node --experimental-strip-types scripts/pine-taiwan-volume-pressure.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {executeChart,compareChartSeries,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-volume-pressure-20261127.json'
async function checked(file,digest) {
  const bytes=await input(file)
  assert.equal(sha(bytes),digest,file)
  return bytes
}

async function marketInputs(spec,timeframe,feed,symbolInfo) {
  const {capture:clock,columns:prefix,end,volume}=spec.clocks[timeframe]
  const columns=[...prefix,...clock.columns], endColumn=columns.indexOf(end), volumeColumn=columns.indexOf(volume)
  assert.ok(endColumn>=0&&volumeColumn>=0)
  const {first,last}=spec.captures.find(ref=>ref.timeframe===timeframe)
  const market={symbol:spec.symbol,timeframe,session:spec.session,symbolInfo}
  const rows=await capture({...clock,columns})
  const bars=rows.filter(({bar})=>bar.time>=first&&bar.time<=last)
    .map(({bar,values})=>({...bar,closeTime:values[endColumn],volume:values[volumeColumn]}))
  const local=(await feed.loadRange(market,{})).filter(b=>b.time>=first&&b.time<=last)
  const nativeIndex=new Map(bars.map(bar=>[bar.time,bar])), siteIndex=new Map(local.map(bar=>[bar.time,bar]))
  const matched=new Set(), exclusions=[]
  for(const bar of bars){
    const site=siteIndex.get(bar.time)
    if(site&&!site.forming&&sameBar(bar,site))matched.add(bar.time)
    else exclusions.push({time:bar.time,reason:!site?'missing site bar':site.forming?'forming site bar':'different OHLCV or session bounds',
      native:bar,site:site??null})
  }
  const audit={first,last,nativeBars:bars.length,siteBars:local.length,matched:matched.size,
    nativeFlat:bars.filter(b=>b.high===b.low).length,matchedFlat:bars.filter(b=>matched.has(b.time)&&b.high===b.low).length,
    siteOnly:local.filter(b=>!nativeIndex.has(b.time)).map(b=>b.time),exclusions}
  return {market,bars,local,matched,audit}
}

async function main() {
  const [preview,destination]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const feed=await siteFeed(JSON.parse(await checked(spec.site.file,spec.site.sha256)))
  try {
    const markets={},symbolInfo=await feed.lookupSymbolInfo(spec.symbol)
    for(const frame of Object.keys(spec.clocks))markets[frame]=await marketInputs(spec,frame,feed,symbolInfo)
    const report={fixture,fixture_sha256:sha(bytes),inputs:Object.fromEntries(Object.entries(markets).map(([k,v])=>[k,v.audit])),
      cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of spec.captures) {
        const {market,bars,local,matched}=markets[ref.timeframe]
        const rows=await capture({...ref,columns:['Plot','Plot',...spec.columns]})
        assert.equal(rows.length,bars.length)
        for(const [i,{bar,values}] of rows.entries()) {
          assert.ok(Object.entries(bar).every(([k,v])=>bars[i][k]===v))
          assert.deepEqual(values.slice(0,2),[null,null])
          assert.equal(values[4],bars[i].volume)
        }
        const source=(await checked(ref.program,ref.source_sha256)).toString('utf8')
        const result={version:ref.version,timeframe:ref.timeframe,program:ref.program}
        for(const [lane,data] of Object.entries({native:bars,site:local})) {
          const run=await executeChart(page,source,data,market,false,spec.columns)
          if(run.status!=='model'){result[lane]={status:run.status,message:run.message};continue}
          // Both indicators read only the current bar. Keep the whole site history in
          // the worker and compare only rows with independently matching inputs.
          const paired=lane==='native'?rows:rows.filter(({bar})=>matched.has(bar.time))
          const checks=Object.fromEntries(spec.columns.map((name,i)=>{
            const points=new Map(run.plots[name]?.map(p=>[p.time,p]))
            return [name,compareChartSeries(paired.map(({bar})=>points.get(bar.time)),paired,2+i,(a,b)=>a===b)]
          }))
          result[lane]={status:run.status,checks,totals:totals(Object.values(checks))}
        }
        report.cases.push(result)
      }
      for(const ref of [...spec.diagnostics,spec.combinedDiagnostic]) {
        const {local,market}=markets['1D']
        const source=(await checked(ref.program,ref.source_sha256)).toString('utf8')
        const run=await executeChart(page,source,local,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
        const firstOnly=ref===spec.combinedDiagnostic
        report.diagnostics.push({program:ref.program,status:run.status,prepared:run.prepared,message:run.message,firstOnly,
          matched:run.status==='diagnostic'&&run.prepared===false&&(firstOnly?run.message?.split('\n')[0]:run.message)===expected})
      }
    })
    report.passed=report.cases.every(c=>['native','site'].every(lane=>{
      const {nativeBars,matched}=markets[c.timeframe].audit
      const count=lane==='native'?nativeBars:matched
      return count>0&&c[lane].status==='model'&&c[lane].totals.compared===count*spec.columns.length&&c[lane].totals.differences===0
    }))&&report.diagnostics.every(d=>d.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(c=>[c.version,c.site.totals??c.site]),diagnostics:report.diagnostics.filter(d=>!d.matched),passed:report.passed}))
    if(!report.passed)process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
