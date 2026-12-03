const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {executeChart, parseChartExport, withPineBrowser} = require('./pine-test-browser.cjs')
const {sameBar, byTime} = require('./pine-taiwan-financial-precision.cjs')
const {compare} = require('./pine-taiwan-signed-volume.cjs')

const fixture = 'pine-tv-taiwan-annual-shares-20261129.json'
const total = 'TOTAL_SHARES_OUTSTANDING'
const unpack = async ref => JSON.parse(gunzipSync(await verified(ref)))

async function observations(ref, titles) {
  const csv = gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(csv),ref.csv_sha256)
  const all = parseChartExport(csv,titles,{includeVolume:false,allowExtra:true,studyBlock:true})
  assert.equal(all.length,300)
  const reported = titles[0] === 'Chart end'
  const rows = all.filter(r=>r.values[reported?2:0]!==null)
  assert.ok(all.slice(0,all.length-rows.length).every(r=>r.values.every(v=>v===null)))
  for (const [i,{bar,values}] of rows.entries()) {
    const [index,time,closeTime,volume] = reported ? [values[2],bar.time,values[0],values[1]] : values
    assert.equal(index,i)
    assert.equal(time,bar.time)
    assert.ok(Number.isSafeInteger(closeTime) && closeTime>time && Number.isFinite(volume))
    Object.assign(bar,{closeTime,volume,forming:closeTime>Date.parse(ref.downloaded_at)})
  }
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.activeRows??ref.bars,ref.first,ref.last])
  return rows
}

function events(queries) {
  return queries.map(({ticker,field=total,period,status,body})=>({kind:'financial',ticker,field,period,
    ...(status===200 ? {dataset:body} : {error:{status,message:body.error}})}))
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const raw=await input(fixture), spec=JSON.parse(raw)
  const related=JSON.parse(await verified(spec.crossChecks)), prior=JSON.parse(await verified(spec.previous))
  const base=JSON.parse(await verified(spec.marketFixture))
  assert.deepEqual([related.through,related.chart,related.session],[spec.through,spec.chart,spec.session])
  const {financialReplaySourcesMatch}=await import('../../scripts/pine-coverage.mjs')
  assert.ok(financialReplaySourcesMatch(spec.supportingSources))
  for(const f of spec.siteFilings) await verified(f)
  const source={}, titles={annual:spec.columns,...related.titles}
  for(const [key,ref] of Object.entries({annual:spec.source,...related.sources})) source[key]=(await verified(ref)).toString('utf8')
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const calendar=JSON.parse(await verified(base.calendar)), minutes=await unpack(base.minuteSources['2330'].endpoint)
  assert.equal(minutes.cutoff,spec.through)
  assert.equal(minutes.input_sha256,sha(await verified(base.minuteSources['2330'].inputs)))
  const requests=frames.map(timeframe=>({symbol:spec.chart,timeframe}))
  for(const [label,symbol] of Object.entries(related.instruments)) {
    if(symbol!==spec.chart) requests.push({symbol,timeframe:label==='GWC'?'1W':'1D'})
  }
  const feeds=await siteMarkets(spec,spec.market,null,requests,{calendar,minutes:{2330:minutes.minutes},allowForming:true})
  const primary=new Map(feeds.filter(m=>m.symbol===spec.chart).map(m=>[m.timeframe,m]))
  const live=await unpack(spec.events), old=(await unpack(spec.api.before)).filter(q=>q.end===spec.through)
  const current=(await unpack(spec.api.after)).filter(q=>q.end===spec.through)
  for(const q of current) {
    const actual=live.find(e=>e.ticker===q.ticker.replace('TWSE:2317','TWSE_DLY:2317') && e.field===total && e.period===q.period)
    assert.deepEqual([actual.status,actual.body],[q.status,q.body])
  }
  // Strict TWSE:2317 and delayed-ticker requests share the same verified disclosures.
  const archived=JSON.parse(await verified(prior.after)).queries.filter(q=>q.end===spec.through)
  for(const q of archived) {
    const newer=live.find(e=>e.ticker===q.ticker && e.field===total && e.period===q.period)
    assert.deepEqual([newer.status,newer.body],[q.status,q.body])
  }
  const after=events([...live,current.find(q=>q.ticker==='TWSE:2317' && q.period==='FY')])
  const report={fixture,fixture_sha256:sha(raw),cutoff:spec.through,api:spec.api,market:spec.market,events:spec.events,
    cases:[],nativeChecks:[]}
  const captures=[...spec.captures.map(c=>({...c,source:'annual'})),...related.captures]
  const allRows=new Map(), key=c=>c.source+'/'+c.id
  for(const c of captures) {
    allRows.set(key(c),await observations(c,titles[c.source]))
    if(c.repeatOf) {
      const prior=captures.find(p=>p.source===c.source && p.id===c.repeatOf)
      assert.equal(c.csv_sha256===prior.csv_sha256,c.byteIdentical)
    }
  }
  for(const c of captures.filter(c=>c.source==='annual')) {
    const peer=related.captures.find(p=>p.source==='financial' && p.timeframe===c.timeframe)
    const left=allRows.get(key(c)),right=allRows.get(key(peer))
    const checks=[['AS HonHai FQ','SF HonHai total FQ'],['AS HonHai FY','SF HonHai total FY'],
      ['AS GWC FQ','SF GWC total FQ'],['AS GWC FY','SF GWC total FY']]
    assert.ok(left.every((r,i)=>sameBar(r.bar,right[i].bar)))
    const changes=[]
    for(const [a,b] of checks) for(const [i,r] of left.entries()) {
      const x=r.values[titles.annual.indexOf(a)], y=right[i].values[titles.financial.indexOf(b)]
      if(x!==y)changes.push({time:r.bar.time,field:a,strict:x,ignoreInvalid:y})
    }
    report.nativeChecks.push({id:c.id,peer:peer.id,compared:checks.length*left.length,changes})
  }
  const original=prior.captures.find(c=>c.id==='shares')
  const oldCSV=gunzipSync(await verified(original))
  assert.equal(sha(oldCSV),original.csv_sha256)
  const oldRows=parseChartExport(oldCSV,titles.reported,{includeVolume:false,allowExtra:true,studyBlock:true})
  for(const c of related.captures.filter(c=>c.source==='reported')) {
    const rows=allRows.get(key(c))
    assert.deepEqual(rows.map(r=>[r.bar.time,r.bar.open,r.bar.high,r.bar.low,r.bar.close,r.values]),
      oldRows.map(r=>[r.bar.time,r.bar.open,r.bar.high,r.bar.low,r.bar.close,r.values]))
    report.nativeChecks.push({id:c.id,priorCSV:original.csv_sha256,compared:rows.length*titles.reported.length,changes:[]})
  }
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of captures) {
      const rows=allRows.get(key(c)), market=primary.get(c.timeframe), chart=market.bars.slice(-rows.length)
      const table=byTime(chart), aligned=rows.filter(r=>sameBar(r.bar,table.get(r.bar.time)))
      const eligible=aligned.filter(r=>r.bar.time===chart[r.values[c.source==='reported'?2:0]]?.time && !r.bar.forming)
      const cols=titles[c.source], item={source:c.source,id:c.id,timeframe:c.timeframe,csv_sha256:c.csv_sha256,
        prices:{native:rows.length,site:chart.length,aligned:aligned.length,eligible:eligible.map(r=>r.bar.time)}}
      const run=async(bars,datasets)=>executeChart(page,source[c.source],bars,market,false,cols,feeds,datasets,'static',{},[],
        {seriesTitles:true,fullDiagnostic:true,reads:true,plotRange:[c.first,c.last]})
      if(c.source==='annual') {
        const before=await run(rows.map(r=>r.bar),events(old))
        item.before={status:before.status,message:before.message}
        item.nativeChart=compare(await run(rows.map(r=>r.bar),after),cols,rows)
      }
      const site=await run(market.bars,after)
      item.site=compare(site,cols,rows)
      if(site.status==='model') {
        const check=compare(site,cols,eligible)
        item.alignedChart={compared:check.compared,differences:check.differences}
      }
      report.cases.push(item)
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for (const c of report.cases) console.log(c.source,c.id,c.site.status,c.alignedChart??c.site.message)
  // A different supplier history or an unavailable float series remains visible.
  // The release ledger only accepts the complete daily annual-share controls.
  const days=report.cases.filter(c=>c.source==='annual' && c.timeframe==='1D')
  assert.equal(days.length,2)
  assert.ok(days.every(c=>c.before.status!=='model' && c.site.status==='model' && !c.site.differences &&
    c.prices.eligible.length===300 && c.nativeChart.status==='model' && !c.nativeChart.differences))
}

module.exports = {observations, events}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
