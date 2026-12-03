// node --experimental-strip-types web/tests/browser/pine-taiwan-profile-capital.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {observations, events} = require('./pine-taiwan-annual-shares.cjs')
const {compare} = require('./pine-taiwan-signed-volume.cjs')
const {byTime, sameBar} = require('./pine-taiwan-financial-precision.cjs')

const fixture = 'pine-tv-taiwan-profile-capital-20261129.json'
const unpack = async ref => JSON.parse(gunzipSync(await verified(ref)))
const feedKey = (symbol,frame) => symbol+'/'+frame
const captureKey = c => c.source+'/'+c.id
const groups = ['Host','HonHai','GWC','CHT','TaiSemi']

// The requested expression reads its own time, time_close and close. Verify
// the chosen remote bar against both the site feed and those native plots
// before comparing its share-derived series on an identical chart bar.
function compareContexts(run, cols, eligible, ref, feeds, instruments) {
  const groupsCompared={}
  for(const label of groups){
    const symbol=label==='Host'?ref.symbol:instruments[label]
    const timeframe=label==='Host'?ref.timeframe:label==='GWC'?'1W':'1D'
    const bars=byTime(feeds.get(feedKey(symbol,timeframe)).bars)
    const prefix='CS '+label+' ', names=['start','end','close'].map(field=>prefix+field)
    const columns=names.map(name=>cols.indexOf(name))
    const local=names.map(name=>byTime(run.plots[name]))
    const selected=[], excluded=[]
    for(const row of eligible){
      const native=columns.map(i=>row.values[i]), actual=local.map(series=>series.get(row.bar.time)?.value)
      const bar=bars.get(native[0])
      if(native.some(v=>v===null)){
        excluded.push({time:row.bar.time,reason:'native-context-missing'})
      } else if(!bar || bar.forming || bar.closeTime!==native[1] || bar.close!==native[2]){
        excluded.push({time:row.bar.time,reason:'requested-input',native,site:bar?[bar.time,bar.closeTime,bar.close,bar.forming]:null})
      } else if(!native.every((v,i)=>actual[i]===v)){
        excluded.push({time:row.bar.time,reason:'merged-context',native,site:actual})
      } else selected.push(row)
    }
    const compared=compare(run,cols,selected)
    groupsCompared[label]={symbol,timeframe,sameInput:selected.map(r=>r.bar.time),excluded,
      columns:Object.fromEntries(['total','filed','delta','fraction','capital'].map(field=>[field,compared.columns[prefix+field]]))}
  }
  return groupsCompared
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const raw = await input(fixture), spec = JSON.parse(raw)
  const [prior, base] = await Promise.all([spec.prior,spec.marketFixture].map(async ref=>JSON.parse(await verified(ref))))
  const rowsByCapture = new Map(), sources = {}, titles = {...prior.titles,...spec.titles}
  for (const [id,ref] of Object.entries({...prior.sources,...spec.sources})) sources[id]=(await verified(ref)).toString('utf8')
  const captures = [...spec.captures,...prior.captures.filter(c=>c.source==='profile'||c.source==='reported').map(c=>({...c,symbol:spec.chart}))]
  for (const c of captures) rowsByCapture.set(captureKey(c),await observations(c,titles[c.source]))
  for (const c of captures.filter(c=>c.repeatOf)) {
    const previous=captures.find(p=>p.source===c.source && p.id===c.repeatOf)
    assert.equal(previous.csv_sha256===c.csv_sha256,c.byteIdentical)
  }
  const checkedRecords=JSON.parse(await verified(spec.siteRecords))
  assert.equal(checkedRecords.filter(r=>r.dataset==='TaiwanStockShareholding').length,7)
  const before=await unpack(spec.before),after=await unpack(spec.after)
  assert.deepEqual(after.instruments.map(({pine_shares_outstanding_total,...rest})=>rest),before.instruments)
  const calendar=JSON.parse(await verified(base.calendar)), minute=base.minuteSources['2330']
  const endpoint=await unpack(minute.endpoint)
  assert.equal(endpoint.input_sha256,sha(await verified(minute.inputs)))
  const datasets=events(await unpack(spec.events))
  const requested=new Map()
  function request(symbol,timeframe) {requested.set(feedKey(symbol,timeframe),{symbol,timeframe})}
  for (const c of captures) request(c.symbol,c.timeframe)
  for (const [label,symbol] of Object.entries(prior.instruments)) request(symbol,label==='GWC'?'1W':'1D')
  const feeds={}
  for(const stage of ['before','after']) {
    const markets=await siteMarkets(spec,spec[stage],null,[...requested.values()],{calendar,minutes:{2330:endpoint.minutes},allowForming:true})
    feeds[stage]=new Map(markets.map(m=>[feedKey(m.symbol,m.timeframe),m]))
  }
  const report={fixture,fixture_sha256:sha(raw),cutoff:spec.through,market:{before:spec.before,after:spec.after},
    records:spec.siteRecords,events:spec.events,nativeCrossChecks:[],cases:[]}
  // These independent originals read the same remote contexts. Keep every
  // mismatch even if the chart provider changes a previously exported value.
  for (const c of spec.captures.filter(c=>c.source==='cross')) {
    const other=prior.captures.find(p=>p.source==='profile'&&p.timeframe===c.timeframe)
    const rows=rowsByCapture.get(captureKey(c)),previous=byTime(rowsByCapture.get(captureKey(other)).map(r=>({...r,time:r.bar.time})))
    const changes=[]
    let compared=0
    for(const row of rows) {
      const peer=previous.get(row.bar.time)
      if(!sameBar(row.bar,peer?.bar))continue
      for(const label of groups) for(const field of ['start','end','close','total','fraction','capital']) {
        const a=row.values[titles.cross.indexOf('CS '+label+' '+field)], b=peer.values[titles.profile.indexOf('SP '+label+' '+field)]
        compared++
        if(a!==b)changes.push({time:row.bar.time,label,field,earlier:b,later:a})
      }
    }
    report.nativeCrossChecks.push({id:c.id,peer:other.id,compared,changes})
  }
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for (const c of captures) {
      const rows=rowsByCapture.get(captureKey(c)), cols=titles[c.source]
      const key=feedKey(c.symbol,c.timeframe), market=feeds.after.get(key)
      const chart=market.bars.slice(-rows.length), timeline=byTime(chart)
      const eligible=rows.filter(r=>sameBar(r.bar,timeline.get(r.bar.time)) && !r.bar.forming &&
        !timeline.get(r.bar.time).forming && r.bar.time===chart[r.values[c.source==='reported'?2:0]]?.time)
      const entry={id:c.id,source:c.source,symbol:c.symbol,timeframe:c.timeframe,csv_sha256:c.csv_sha256,
        chart:{native:rows.length,site:chart.length,sameInput:eligible.map(r=>r.bar.time)}}
      for (const stage of ['before','after']) {
        const feed=feeds[stage], primary=feed.get(key)
        const run=await executeChart(page,sources[c.source],primary.bars,primary,false,cols,[...feed.values()],datasets,'static',{},[],
          {seriesTitles:true,fullDiagnostic:true,plotRange:[c.first,c.last]})
        const all=compare(run,cols,rows)
        entry[stage]=all
        if(all.status==='model'){
          const aligned=compare(run,cols,eligible)
          entry[stage].sameChart=Object.fromEntries(Object.entries(aligned.columns).map(([name,v])=>
            [name,{compared:v.compared,differences:v.differences,missing:v.missing,reference:v.reference,replay:v.replay}]))
          if(stage==='after' && c.source==='cross')entry.contexts=compareContexts(run,cols,eligible,c,feed,prior.instruments)
        }
      }
      report.cases.push(entry)
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for(const c of report.cases) console.log(c.source,c.id,c.chart.sameInput.length,c.before.differences,c.after.differences,c.after.message??'')
  // The direct equity controls use the ordinary financial records and the
  // issuer's treasury note. Float, shareholders and unverified issuers have
  // their own columns and remain visible in the report.
  for(const c of report.cases.filter(c=>c.source==='direct' && ['2330','2317','6488','2412'].includes(c.symbol.split(':')[1]))){
    assert.ok(c.chart.sameInput.length>0)
    for(const name of ['QS total','QS fraction','QS capitalization','QS turnover']){
      const old=c.before.sameChart[name], current=c.after.sameChart[name]
      assert.ok(old.differences>0,c.id+' '+name)
      assert.equal(current.differences,0,c.id+' '+name)
      assert.equal(current.missing,0)
      assert.equal(current.reference,current.replay)
    }
  }
  for(const c of report.cases.filter(c=>c.source==='cross'))for(const [label,peer] of Object.entries(c.contexts)){
    assert.equal(peer.sameInput.length+peer.excluded.length,c.chart.sameInput.length)
    if(label!=='TaiSemi')assert.ok(Object.values(peer.columns).every(s=>s.differences===0 && s.missing===0))
  }
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
