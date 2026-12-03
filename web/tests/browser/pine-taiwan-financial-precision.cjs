// node --experimental-strip-types web/tests/browser/pine-taiwan-financial-precision.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-financial-precision-20261128.json'
const barFields = ['time','closeTime','open','high','low','close','volume']
const sameBar = (a,b) => !!a && !!b && barFields.every(field=>a[field]===b[field])
const byTime = rows => new Map(rows.map(row=>[row.time,row]))
const key = (symbol, tf) => symbol+'/'+tf

async function readRows(ref, titles, options={}) {
  const raw = gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(raw), ref.csv_sha256)
  const all = parseChartExport(raw,titles,{allowExtra:true,includeVolume:false,...options})
  if (ref.exported !== undefined) assert.equal(all.length,ref.exported)
  const rows = all.filter(row=>row.values[0]!==null)
  assert.ok(all.slice(0, all.length-rows.length).every(r=>r.values.every(v=>v===null)))
  for (const [i,{bar,values}] of rows.entries()) {
    const [closeTime,volume,ordinal,first] = values
    assert.ok(Number.isSafeInteger(closeTime) && closeTime>bar.time && Number.isFinite(volume))
    Object.assign(bar,{closeTime,volume})
    if (ref.activeRows !== undefined) {
      assert.equal(ordinal,ref.firstOrdinal+i)
      if (titles[3]==='First chart open') assert.equal(first,ref.firstChartOpen)
    }
  }
  if (ref.activeRows !== undefined) {
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time,rows.at(-1).values[2]],
      [ref.activeRows,ref.first,ref.last,ref.calculatedBars-1])
  }
  return rows
}

function compare(run, titles, rows, listDifferences=false) {
  if (run.status!=='model') return {status:run.status,diagnostic:run.message}
  assert.deepEqual(run.seriesTitles,titles)
  const columns={}
  let differences=0
  for (const [i,title] of titles.entries()) {
    const points=byTime(run.plots[title])
    const paired=rows.map(r=>points.get(r.bar.time))
    const mismatches=listDifferences?[]:undefined
    const check=compareChartSeries(paired,rows,i,(a,b)=>a===b,mismatches)
    differences+=check.differences
    columns[title]={...check,...(mismatches?.length&&{mismatches}),replay_sha256:sha(JSON.stringify(paired.map(p=>p?[p.time,p.value]:null))),
      native_sha256:sha(JSON.stringify(rows.map(r=>[r.bar.time,r.values[i]])))}
  }
  return {status:'model',compared:rows.length*titles.length,differences,columns}
}

async function main() {
  const [preview,out,financialStage]=process.argv.slice(2)
  assert.ok(preview && out)
  assert.ok(!financialStage || financialStage==='--prior-financials')
  const raw=await input(fixture), spec=JSON.parse(raw)
  const programs={}
  for (const [name,ref] of Object.entries(spec.sources)) programs[name]=(await verified(ref)).toString('utf8')
  const financialAPI=financialStage?spec.previousFinancialAPI:spec.financialAPI
  const finances=gunzipSync(await verified(financialAPI))
  assert.equal(sha(finances),financialAPI.response_sha256)
  const events=JSON.parse(finances).filter(q=>q.end===spec.through).map(q=>({kind:'financial',ticker:q.ticker,field:q.field,
    period:q.period,...(q.status===200?{dataset:q.body}:{error:{message:q.body.error,status:q.status}})}))
  const financialInputs=JSON.parse(gunzipSync(await verified(spec.siteFinancials)))
  assert.equal(financialInputs.cutoff,spec.through)
  assert.equal(financialInputs.registered_overrides,0)
  const minuteRaw=gunzipSync(await verified(spec.minuteAPI)), minutes=JSON.parse(minuteRaw)
  assert.equal(sha(minuteRaw),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const markets=new Map(), nativeFeeds=new Map(), captures=new Map()
  for (const [ticker,ref] of Object.entries(spec.sites)) {
    const symbol='TWSE:'+ticker
    const requests=(ticker==='2330'?frames:['1D','1W']).map(timeframe=>({symbol,timeframe}))
    for (const m of await siteMarkets(spec,ref,undefined,requests,options)) markets.set(key(symbol,m.timeframe),m)
  }
  for (const ref of spec.nativeFeeds) {
    const rows=await readRows(ref,['bar_close_time','volume_shares'])
    nativeFeeds.set(key(ref.symbol,ref.timeframe),rows.map(r=>r.bar))
  }
  for (const c of spec.captures) {
    captures.set(c.id,await readRows(c,spec.columns[c.source]))
    if (c.repeatOf) assert.equal(c.csv_sha256===spec.captures.find(q=>q.id===c.repeatOf).csv_sha256,c.byteIdentical)
  }
  const longMinute=captures.get('context-2330-1-1600-history')
  nativeFeeds.set(key('TWSE:2330','1'),longMinute.map(r=>r.bar))
  const longDay=captures.get('inventory-6488-1D-450-history')
  nativeFeeds.set(key('TWSE:2330','1D'),longDay.map(r=>r.bar))
  const {requestHistoryDepth}=await import('../../src/pine-request-history.ts')
  const report={fixture,fixture_sha256:sha(raw),financialAPI,cases:[]}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    const daily=markets.get(key('TWSE:2330','1D'))
    const inputs={}
    for (const [name,source] of Object.entries(programs)) {
      const prepared=await executeChart(page,source,daily.bars,daily,false,[],[...markets.values()],events,'static',{},[],{inputs:true})
      const issuer=prepared.inputs.find(p=>p.title==='Issuer'), limit=prepared.inputs.find(p=>p.title==='計算根數')
      assert.ok(issuer&&limit)
      inputs[name]={issuer:issuer.key,limit:limit.key}
    }
    for (const c of spec.captures) {
      const rows=captures.get(c.id), cols=spec.columns[c.source]
      const m=markets.get(key('TWSE:2330',c.timeframe)), chart={...m,symbol:spec.chart,
        symbolInfo:{...m.symbolInfo,tickerid:spec.chart}}
      const observed=rows.map(r=>r.bar)
      const native=c.firstOrdinal===0?observed:nativeFeeds.get(key('TWSE:2330',c.timeframe)).slice(-c.calculatedBars)
      assert.equal(native.length,c.calculatedBars,c.id)
      assert.equal(native[0].time,c.firstChartOpen,c.id)
      assert.ok(observed.every((bar,i)=>sameBar(bar,native[c.firstOrdinal+i])),c.id)
      const site=m.bars.slice(-c.calculatedBars), local=byTime(site)
      const peerDifferences={}
      if (c.source==='contexts') for(const timeframe of ['1D','1W']) {
        const depth=requestHistoryDepth(undefined,Infinity,c.calculatedBars,c.timeframe,timeframe)
        if (!depth) continue
        const nativeSource=nativeFeeds.get(key(c.ticker,timeframe)), localSource=markets.get(key(c.ticker,timeframe)).bars
        const a=nativeSource.slice(-depth), b=localSource.slice(-depth)
        // When the export starts inside the requested window, its earlier prices are unverified.
        if (a.length!==depth || a.length!==b.length || a.some((bar,i)=>!sameBar(bar,b[i]))) {
          const first=a.find(bar=>!sameBar(bar,byTime(b).get(bar.time)))
          peerDifferences[timeframe]={depth,native:a.length,site:b.length,first:first??null}
        }
      }
      const eligible=[], firstInput={}
      for (const row of rows) {
        const i=row.values[2], bar=row.bar
        const ordinalAndStart=site[0]?.time===c.firstChartOpen && site[i]?.time===bar.time
        const prevOK=i===0 || site[i-1]?.time===native[i-1].time
        if (ordinalAndStart && prevOK && sameBar(bar,local.get(bar.time))) {
          if (!Object.keys(peerDifferences).length) eligible.push(row)
        } else if (!firstInput.primary) firstInput.primary={ordinal:i,native:bar,site:local.get(bar.time)??null,
          nativeStart:c.firstChartOpen,siteStart:site[0]?.time??null}
      }
      const item={id:c.id,csv_sha256:c.csv_sha256,source_sha256:spec.sources[c.source].sha256,
        priceInputs:{nativeBars:rows.length,siteBars:site.length,eligible:eligible.length,
          eligibleTimes:eligible.map(r=>r.bar.time),firstInput,peerDifferences}}
      for (const lane of ['native','site']) {
        const feeds=['1D','1W'].flatMap(tf=>['TWSE:2330','TWSE:2317'].map(ticker=>{
          const entry=markets.get(key(ticker,tf))
          return {...entry,bars:lane==='native'?nativeFeeds.get(key(ticker,tf)):entry.bars}
        }))
        const k=inputs[c.source]
        const run=await executeChart(page,programs[c.source],lane==='native'?native:m.bars,chart,false,
          cols,feeds,events,'static',{},[],{seriesTitles:true,fullDiagnostic:true,initialInputs:{[k.issuer]:c.ticker,[k.limit]:c.calculatedBars}})
        item[lane]=compare(run,cols,rows)
        if (lane==='site') item.sameInputs=eligible.length===rows.length
          ? {status:item.site.status,compared:item.site.compared,differences:item.site.differences}
          : compare(run,cols,eligible)
      }
      report.cases.push(item)
    }
  })
  report.totals={exports:report.cases.length}
  for (const lane of ['native','site','sameInputs']) {
    const results=report.cases.map(c=>c[lane])
    report.totals[lane]={models:results.filter(r=>r.status==='model').length,
      compared:results.reduce((sum,r)=>sum+(r.compared??0),0),differences:results.reduce((sum,r)=>sum+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if (report.cases.some(c=>c.native.status!=='model'||c.site.status!=='model'||c.site.differences||c.native.differences||
      c.priceInputs.eligible!==c.priceInputs.nativeBars)) process.exitCode=1
}
module.exports={readRows,compare,sameBar,byTime}
if (require.main===module) main().catch(e=>{console.error(e);process.exitCode=1})
