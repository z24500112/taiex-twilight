// node --experimental-strip-types scripts/pine-taiwan-nested-ticker.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {verified} = require('./pine-taiwan-window-momentum.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs} = require('./pine-taiwan-replay.cjs')
const {issuerHistoryFeed} = require('./pine-taiwan-issuer-profiles.cjs')
const {withPineBrowser,executeChart,compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')

const fields=['time','closeTime','open','high','low','close','volume']
const atTime=bars=>new Map(bars.map(b=>[b.time,b]))
const closing={file:'pine-site-taiwan-nested-ticker-20261127-close.json',
  sha256:'a6f0c8bf86c19dd85756f5d9625a006421e082639bc4e9aa712278394dc425ad'}

async function loadSite(spec,close) {
  const history=JSON.parse(gunzipSync(await verified(spec.history.file,spec.history.sha256)))
  const recent=JSON.parse(await verified(spec.recent.file,spec.recent.sha256))
  assert.equal(recent.through,spec.cutoff)
  const {createPineFeed}=await import('../web/src/pine-feed.ts')
  const feed=await issuerHistoryFeed(recent,spec.cutoff)
  const closingFeed=await issuerHistoryFeed(close,close.through)
  try {
    const markets=[]
    for(const {symbol} of spec.captures) {
      const config={symbol,timeframe:spec.timeframe,session:spec.session}
      const old=await siteFeedFromInputs(async file=>history.files[file],config,createPineFeed,history.cutoff)
      try {
        const prior=await old.feed.loadRange(config,{})
        const latest=await feed.loadRange(config,{})
        assert.ok(sameBar(latest[0],prior.at(-1)),symbol+' snapshot overlap')
        const additional=await closingFeed.loadRange(config,{})
        assert.equal(additional.length,1)
        assert.ok(additional[0].time>latest.at(-1).closeTime&&!additional[0].forming)
        markets.push({...config,symbolInfo:await feed.lookupSymbolInfo(symbol),bars:[...prior.slice(0,-1),...latest,...additional]})
      } finally {old.feed.destroy()}
    }
    return markets
  } finally {feed.destroy();closingFeed.destroy()}
}

async function main() {
  const [preview,destination]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const fixture='pine-tv-taiwan-nested-ticker-20261127.json'
  const raw=await input(fixture),spec=JSON.parse(raw)
  const source=(await verified(spec.source.program,spec.source.source_sha256)).toString('utf8')
  const close=JSON.parse(await verified(closing.file,closing.sha256))
  const markets=await loadSite(spec,close)
  const native=await Promise.all(spec.captures.map(async ref=>{
    const rows=await capture(ref)
    const bars=rows.map(({bar,values})=>({...bar,closeTime:values[ref.columns.indexOf('Chart end')]*1000,
      volume:values[ref.columns.indexOf('Chart shares')]}))
    return {ref,rows,bars}
  }))
  const report={fixture,fixture_sha256:sha(raw),cutoff:spec.cutoff,history:spec.history,recent:spec.recent,
    closing,through:close.through,source_sha256:spec.source.source_sha256,cases:[],diagnostics:[]}
  const through=Date.parse(close.through+'T23:59:59+08:00')
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    for(const [i,market] of markets.entries()) {
      const {ref,rows,bars}=native[i],peer=1-i
      const reference=atTime(native[peer].bars)
      const site=markets.map(m=>atTime(m.bars))
      const excluded=[],comparable=[]
      for(const [j,row] of rows.entries()) {
        const chart=bars[j],requested=reference.get(chart.time)
        assert.ok(requested,ref.symbol+' peer chart input')
        assert.deepEqual(['Peer start','Peer end','Peer open','Peer high','Peer low','Peer close','Peer shares']
          .map((name,k)=>row.values[ref.columns.indexOf(name)]*(k<2?1000:1)),fields.map(f=>requested[f]))
        if(chart.closeTime>through){excluded.push({time:chart.time,reason:'after cutoff'});continue}
        const differences=[]
        for(const [k,expected] of [[i,chart],[peer,requested]]) {
          const bar=site[k].get(expected.time)
          if(!bar||bar.forming)differences.push({symbol:markets[k].symbol,reason:bar?'forming':'absent'})
          else for(const field of fields)if(bar[field]!==expected[field])
            differences.push({symbol:markets[k].symbol,field,native:expected[field],site:Number.isFinite(bar[field])?bar[field]:null})
        }
        if(differences.length)excluded.push({time:chart.time,differences})
        else comparable.push(row)
      }
      const chartRows=rows.filter((_,j)=>bars[j].closeTime<=through)
      const columns=ref.columns.slice(1)
      const sample={symbol:ref.symbol,csv_sha256:ref.csv_sha256,excluded}
      for(const lane of ['site','native']) {
        const feeds=markets.map((m,k)=>({...m,bars:(lane==='site'?m.bars:native[k].bars)
          .filter(b=>b.time>=ref.first&&b.closeTime<=through)}))
        const result=await executeChart(page,source,feeds[i].bars,market,false,columns,feeds,[],'static',{},[],{reads:true,fullDiagnostic:true})
        const expected=lane==='site'?comparable:chartRows
        const outcome=sample[lane]={rows:expected.length,status:result.status,reads:result.reads}
        if(result.status!=='model'){outcome.message=result.message;continue}
        outcome.checks={}
        for(const [k,name] of columns.entries()) {
          const points=atTime(result.plots[name]??[])
          outcome.checks[name]=compareChartSeries(expected.map(r=>points.get(r.bar.time)),expected,k+1,(a,b)=>a===b)
        }
        outcome.totals=totals(Object.values(outcome.checks))
        if(lane==='site'){
          const final=rows.at(-1)
          const diff=excluded.find(r=>r.time===final.bar.time)
          assert.deepEqual(diff?.differences?.map(d=>[d.symbol,d.field,d.site]),[
            [market.symbol,'volume',null],[markets[peer].symbol,'volume',null]])
          const readout=columns.map((name,k)=>{
            const point=result.plots[name]?.find(p=>p.time===final.bar.time)
            assert.ok(point,name+' on final bar')
            return {name,native:final.values[k+1],site:point.value}
          })
          // Every output here reads only the same day's symbol, clock or OHLC,
          // except the two explicitly plotted share counts.
          sample.closing={time:final.bar.time,readout,
            equalPriceIdAndClock:readout.filter(v=>!v.name.endsWith(' shares')&&v.site===v.native).length}
        }
      }
      report.cases.push(sample)
    }
    for(const ref of spec.diagnostics) {
      const code=(await verified(ref.program,ref.source_sha256)).toString('utf8')
      const market=markets[0]
      const r=await executeChart(page,code,market.bars.slice(-2),market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：'+ref.message
      report.diagnostics.push({version:ref.version,source_sha256:ref.source_sha256,expected,status:r.status,
        prepared:r.prepared,message:r.message??null,matched:r.status==='diagnostic'&&!r.prepared&&r.message===expected})
    }
  })
  report.passed=report.cases.length===2&&report.cases.every(c=>[c.native,c.site].every(lane=>
    lane.rows>0&&lane.status==='model'&&lane.totals.compared===lane.rows*14&&lane.totals.differences===0)&&
    c.closing?.equalPriceIdAndClock===12&&c.closing.readout.filter(v=>v.name.endsWith(' shares')).every(v=>v.site===null))&&
    report.diagnostics.length===5&&report.diagnostics.every(d=>d.matched)
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({cases:report.cases.map(c=>({symbol:c.symbol,site:c.site.totals??c.site.message,
    native:c.native.totals??c.native.message,excluded:c.excluded.length})),diagnostics:report.diagnostics,passed:report.passed}))
  if(!report.passed)process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
