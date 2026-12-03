// node --experimental-strip-types scripts/pine-taiwan-peer-prices.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {capture,input,sameOHLC,sha}=require('./pine-taiwan-price-sources.cjs')
const {executeChart,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,openHaltReplayFeed}=require('./pine-taiwan-halts.cjs')
const {marketOf,record,sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const indexBars=bars=>new Map(bars.map(bar=>[bar.time,bar]))

async function readReference(ref) {
  const bytes=await input(ref.file)
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return JSON.parse(bytes)
}

async function main() {
  const [preview,destination,fixtureName='pine-tv-taiwan-peer-prices-20261126.json']=process.argv.slice(2)
  assert.ok(preview&&destination)
  const bytes=await input(fixtureName),fixture=JSON.parse(bytes)
  const [chartReference,peerReference]=await Promise.all([readReference(fixture.chartInputs),readReference(fixture.peerInputs)])
  const {native}=await readCaptures(peerReference)
  const {feed,hashes}=await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const report={fixture:fixtureName,fixture_sha256:sha(bytes),cutoff:fixture.cutoff,site_sha256:hashes,peerInputs:{},cases:[]}
    const peers={},feeds={native:[],site:[]}
    for(const tf of ['D','W']){
      const remote=native.get(fixture.peer+'/1'+tf)
      const old=indexBars([...remote.rows.values()].map(row=>row.candle))
      const current=await capture(fixture.peerClocks['1'+tf])
      const cutoff=Date.parse(fixture.cutoff+'T23:59:59.999+08:00')
      const recorded=current.map(({bar,values:[closeTime,volume]})=>({...bar,closeTime,volume})).filter(b=>b.closeTime<=cutoff)
      const repeated=recorded.filter(b=>old.has(b.time)),changed=repeated.filter(b=>!sameBar(b,old.get(b.time)))
      report.peerInputs[tf]={confirmed:recorded.length,compared:repeated.length,changed:changed.length,
        examples:changed.slice(0,6).map(b=>({time:b.time,older:old.get(b.time),current:b}))}
      const site=await feed.loadRange({symbol:fixture.peer,timeframe:'1'+tf,session:fixture.session},{})
      const info=await feed.lookupSymbolInfo(fixture.peer)
      peers[tf]={recorded:indexBars(recorded),site:indexBars(site),first:recorded[0].time,last:recorded.at(-1).closeTime}
      for(const timeframe of [tf,'1'+tf]){
        feeds.native.push({symbol:fixture.peer,timeframe,bars:recorded,symbolInfo:remote.market.symbolInfo})
        feeds.site.push({symbol:fixture.peer,timeframe,bars:site,symbolInfo:info})
      }
    }
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.captures){
        const {timeframe}=spec,market=marketOf({...fixture,timeframe})
        const [rows,clock,site,symbolInfo]=await Promise.all([
          capture(spec),capture(chartReference.captures.find(c=>c.timeframe===timeframe).clock),
          feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{}),feed.lookupSymbolInfo(fixture.symbol)])
        const chart=clock.map(({bar,values:[closeTime,volume]})=>({...bar,closeTime,volume}))
        const mainNative=indexBars(chart),mainSite=indexBars(site)
        // The editor inserted a second v5 instance. Verify its duplicate columns before selecting either instance.
        for(const [i,name] of spec.columns.entries()){
          const first=spec.columns.indexOf(name)
          if(i!==first)assert.ok(rows.every(row=>row.values[i]===row.values[first]),'Repeated indicator disagreed: '+name)
        }
        for(let version=1;version<=6;version++){
          const program=fixture.programs[version],source=await input(program.file)
          assert.equal(sha(source),program.sha256)
          const sample={timeframe,version}
          const calendar=program.columns[0].startsWith('PC')
          if(calendar)sample.capture=spec.file
          for(const lane of ['native','site']){
            const onSite=lane==='site'
            const run=await executeChart(page,source.toString('utf8'),onSite?site:chart,
              onSite?{...market,symbolInfo}:market,false,program.columns,feeds[lane],[],'static',{},[],{fullDiagnostic:true})
            const result={status:run.status,checks:{},excluded:{}}
            if(run.status!=='model')result.message=run.message??null
            else for(const name of program.columns){
              const [prefix,tf,,prior]=name.split('_')
              const valueIndex=spec.columns.indexOf(name),clockIndex=spec.columns.indexOf(prefix+'_'+tf+'_time'+(prior?'_prev':''))
              const currentIndex=spec.columns.indexOf(prefix+'_'+tf+'_time')
              assert.ok(valueIndex>=0&&clockIndex>=0,name)
              const points=new Map(run.plots[name]?.map(p=>[p.time,p.value])),peer=peers[tf]
              for(const {bar,values} of rows){
                const main=mainNative.get(bar.time),stamp=values[clockIndex],other=peer.recorded.get(stamp)
                let reason
                if(!sameOHLC(bar,main))reason='different or missing native chart input'
                else if(main.time<peer.first||main.closeTime>peer.last)reason='outside confirmed peer export'
                else if(!other)reason='peer input unavailable'
                else if(onSite&&(!sameBar(main,mainSite.get(main.time))||mainSite.get(main.time).forming))reason='different or missing site chart input'
                else if(onSite&&(!sameBar(other,peer.site.get(stamp))||peer.site.get(stamp).forming))reason='different or missing site peer input'
                else if(calendar&&prior){
                  const currentTime=values[currentIndex],current=peer.recorded.get(currentTime)
                  if(!current)reason='current peer bar unavailable'
                  else if(onSite&&(!sameBar(current,peer.site.get(currentTime))||peer.site.get(currentTime).forming))
                    reason='different or missing current site peer input'
                }
                if(reason){result.excluded[reason]=(result.excluded[reason]??0)+1;continue}
                record(result.checks,name,main.time,values[valueIndex],points.get(main.time))
              }
            }
            result.totals=totals(Object.values(result.checks));sample[lane]=result
          }
          report.cases.push(sample)
          console.log(version,timeframe,JSON.stringify([sample.native.totals,sample.site.totals,sample.native.message,sample.site.message]))
        }
      }
    })
    report.summary=Object.fromEntries(['native','site'].map(lane=>[lane,{models:report.cases.filter(c=>c[lane].status==='model').length,
      ...totals(report.cases.flatMap(c=>Object.values(c[lane].checks)))}]))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
  } finally {feed.destroy()}
}
module.exports={readReference}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
