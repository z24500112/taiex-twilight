// node --experimental-strip-types web/tests/browser/pine-taiwan-book-value.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified, siteMarkets} = require('./pine-taiwan-market.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {observations, events} = require('./pine-taiwan-annual-shares.cjs')
const {compare} = require('./pine-taiwan-signed-volume.cjs')
const {byTime, sameBar} = require('./pine-taiwan-financial-precision.cjs')

const receipt = 'pine-site-taiwan-book-value-20261129.json'
const peers = {TSMC:['TWSE_DLY:2330','1D'],HonHai:['TWSE_DLY:2317','1D'],GWC:['TPEX:6488','1W']}
const key = (symbol,period) => symbol+'/'+period
const unpack = async ref => JSON.parse(gunzipSync(await verified(ref)))

function peerResults(run,columns,eligible,markets) {
  const result = {}
  for(const [name,[symbol,period]] of Object.entries(peers)) {
    const prefix='PB '+name+' ', coordinates=['start','end','close'].map(k=>prefix+k)
    const remote=byTime(markets.get(key(symbol,period)).bars)
    const plots=coordinates.map(k=>byTime(run.plots[k]))
    const excluded={missing:[],input:[],alignment:[]}, same=[]
    for(const row of eligible) {
      const point=coordinates.map(k=>row.values[columns.indexOf(k)])
      const bar=remote.get(point[0])
      if(point.some(v=>v===null)) excluded.missing.push(row.bar.time)
      else if(!bar || bar.forming || point[1]!==bar.closeTime || point[2]!==bar.close) excluded.input.push(row.bar.time)
      else if(!plots.every((p,i)=>p.get(row.bar.time)?.value===point[i])) excluded.alignment.push(row.bar.time)
      else same.push(row)
    }
    const compared=compare(run,columns,same)
    result[name]={symbol,period,sameInput:same.map(r=>r.bar.time),excluded,
      columns:Object.fromEntries(Object.entries(compared.columns).filter(([name])=>name.startsWith(prefix)))}
  }
  return result
}

async function main() {
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview && output)
  const bytes=await input(receipt), site=JSON.parse(bytes), spec=JSON.parse(await verified(site.native))
  const {financialReplaySourcesMatch}=await import('../../scripts/pine-coverage.mjs')
  assert.ok(financialReplaySourcesMatch(site.supportingSources))
  await verified(site.balanceInputs)
  const base=JSON.parse(await verified(spec.marketFixture)), calendar=JSON.parse(await verified(base.calendar))
  const minute=base.minuteSources['2330'], intra=await unpack(minute.endpoint)
  assert.equal(intra.input_sha256,sha(await verified(minute.inputs)))
  const requested=new Map()
  const request=(symbol,timeframe)=>requested.set(key(symbol,timeframe),{symbol,timeframe})
  for(const c of spec.captures)request(c.symbol,c.timeframe)
  for(const [symbol,period] of Object.values(peers))request(symbol,period)
  const feeds=await siteMarkets(spec,spec.market,null,[...requested.values()],{calendar,minutes:{2330:intra.minutes},allowForming:true})
  const markets=new Map(feeds.map(m=>[key(m.symbol,m.timeframe),m]))
  const sources={}
  for(const [k,ref] of Object.entries(spec.sources))sources[k]=(await verified(ref)).toString('utf8')
  const data={}
  for(const [stage,ref] of Object.entries(site.api)) {
    const raw=gunzipSync(await verified(ref))
    assert.equal(sha(raw),ref.response_sha256)
    data[stage]=events(JSON.parse(raw).filter(q=>q.end===spec.through))
  }
  const report={receipt,receipt_sha256:sha(bytes),fixture:site.native,api:site.api,market:spec.market,cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const c of spec.captures) {
      const cols=spec.titles[c.source], rows=await observations(c,cols), market=markets.get(key(c.symbol,c.timeframe))
      const chart=market.bars.slice(-c.activeRows), bars=byTime(chart)
      const equal=rows.filter((r,i)=>!r.bar.forming && !bars.get(r.bar.time)?.forming &&
        sameBar(r.bar,bars.get(r.bar.time)) && chart[i]?.time===r.bar.time)
      const item={id:c.id,source:c.source,symbol:c.symbol,period:c.timeframe,csv_sha256:c.csv_sha256,
        sameInput:equal.map(r=>r.bar.time),first:c.first,last:c.last}
      const matched=new Set(item.sameInput)
      item.excluded=rows.flatMap((r,i)=>{
        if(matched.has(r.bar.time))return []
        const site=bars.get(r.bar.time)
        const reason=!site?'missing-site-bar':r.bar.forming||site.forming?'forming-bar':
          !sameBar(r.bar,site)?'different-candle':'different-bar-index'
        return [{time:r.bar.time,reason}]
      })
      for(const stage of ['before','after']) {
        const run=await executeChart(page,sources[c.source],market.bars,market,false,cols,feeds,data[stage],'static',{},[],
          {seriesTitles:true,fullDiagnostic:true,plotRange:[c.first,c.last]})
        item[stage]=compare(run,cols,rows)
        if(run.status==='model') {
          item[stage].aligned=compare(run,cols,equal)
          if(c.source==='cross')item[stage].peers=peerResults(run,cols,equal,markets)
        }
      }
      report.cases.push(item)
    }
    for(const d of spec.diagnostics) {
      const m=markets.get(key(d.symbol,d.timeframe))
      const result={...d}
      for(const stage of ['before','after']){
        const run=await executeChart(page,sources[d.source],m.bars,m,false,[],feeds,data[stage],'static',{},[],{fullDiagnostic:true})
        result[stage]={status:run.status,message:run.message}
      }
      report.diagnostics.push(result)
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for(const c of report.cases) console.log(c.id,c.sameInput.length,c.before.status,c.after.status,c.after.aligned?.differences??c.after.message)
  for(const d of report.diagnostics) console.log(d.source,d.before.message,d.after.message)
  const strict=report.cases.filter(c=>c.source==='strict')
  assert.deepEqual(strict.map(c=>[c.symbol,c.sameInput.length,c.after.aligned?.differences]),[
    ['TWSE_DLY:2330',300,0],['TWSE_DLY:2317',300,0],['TPEX:6488',300,0],['TWSE_DLY:0050',299,0],
  ])
  assert.ok(report.diagnostics.every(d=>d.after.status==='diagnostic' && d.after.message===d.message))
}

main().catch(err=>{console.error(err);process.exitCode=1})
