const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {observations, compare} = require('./pine-taiwan-signed-volume.cjs')
const {sameBar} = require('./pine-taiwan-financial-precision.cjs')
const {parseChartExport, executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-active-inputs-20261129.json'

async function readCapture(spec, ref) {
  const raw = gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(raw),ref.csv_sha256)
  const rows = parseChartExport(raw,spec.titles,{includeVolume:false})
  assert.equal(rows.length,ref.exported)
  assert.ok(rows.slice(0,-ref.activeRows).every(row=>row.values.every(v=>v===null)))
  const active = rows.slice(-ref.activeRows)
  assert.deepEqual([active[0].bar.time, active.at(-1).bar.time],[ref.first,ref.last])
  return active
}

async function samples(spec, ref, candles) {
  const active=await readCapture(spec,ref)
  for(const [i,row] of active.entries()){
    const native = candles[i]?.bar
    assert.equal(native?.time,row.bar.time,ref.id)
    assert.deepEqual(row.values.slice(0,2),[i,native.time])
    // The script reads only OHLC and the opening time. One earlier 10-minute
    // export has a revised close; replay the current export as written.
    if (['open','high','low','close'].every(field=>native[field]===row.bar[field])) row.bar=native
    else row.revisedFrom={open:native.open,high:native.high,low:native.low,close:native.close}
  }
  return active
}

// Both the bar itself and the whole available SMA window must have matching
// inputs, including the study's first bar when that window is still warming.
function alignedRows(rows,bars,length) {
  const site = bars.slice(-rows.length)
  const reasons = rows.map(({bar,revisedFrom},i)=>!site[i]||site[i].time!==bar.time?'different-bar-time-or-index':
    revisedFrom?'revised-native-candle':
    site[i].forming||bar.forming?'forming':!sameBar(bar,site[i])?'different-candle':null)
  const aligned=[], excluded=[]
  for(const [i,row] of rows.entries()){
    const dep=Math.max(0,i-length+1), bad=reasons.slice(dep,i+1).findIndex(Boolean)
    if(bad===-1)aligned.push(row)
    else excluded.push({time:row.bar.time,dependency:rows[dep+bad].bar.time,reason:reasons[dep+bad]})
  }
  return {aligned,excluded}
}

async function load() {
  const raw=await input(fixture), spec=JSON.parse(raw)
  const peer=JSON.parse(await verified(spec.candleFixture)), base=JSON.parse(await verified(spec.marketFixture))
  const minutes=base.minuteSources['2330'], intraday=JSON.parse(gunzipSync(await verified(minutes.endpoint)))
  assert.equal(intraday.input_sha256,sha(await verified(minutes.inputs)))
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const markets=await siteMarkets(spec,spec.market,null,frames.map(timeframe=>({symbol:spec.chart,timeframe})),{
    minutes:{2330:intraday.minutes},calendar:JSON.parse(await verified(base.calendar)),allowForming:true,
  })
  const candles=new Map(), rows=new Map()
  for(const timeframe of frames){
    const ref=peer.captures.find(c=>c.id==='default-2330-'+timeframe)
    candles.set(timeframe,await observations(ref,peer.titles))
  }
  for(const ref of spec.captures)rows.set(ref.id,await samples(spec,ref,candles.get(ref.timeframe)))
  return {spec,raw,rows,markets:new Map(markets.map(m=>[m.timeframe,m]))}
}

async function main() {
  const [dist,output,mode]=process.argv.slice(2)
  assert.ok(dist && output)
  const {raw,spec,rows,markets}=await load(), source=(await verified(spec.source)).toString('utf8')
  const report={fixture,fixture_sha256:sha(raw),source:spec.source,cases:[],dialog:[]}
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256=hash
    const run=(bars,market,options)=>executeChart(page,source,bars,market,false,spec.titles,[],[],'static',{},[],
      {seriesTitles:true,inputs:true,fullDiagnostic:true,...options})
    const day=markets.get('1D'), first=rows.get('default-2330-1D')
    const meta=await run(first.map(r=>r.bar),day,{})
    assert.equal(meta.status,'model',meta.message)
    const inputs=meta.inputs.slice(0,spec.fields.length)
    assert.deepEqual(inputs.map(i=>i.title),spec.fields)
    const values=settings=>Object.fromEntries(inputs.map((input,i)=>[input.key,settings[i]]))
    const steps=await run(first.map(r=>r.bar),day,{inputUpdates:spec.dialog.slice(1).map(s=>values(s.values))})
    assert.equal(steps.status,'model',steps.message)
    assert.equal(steps.inputFrames.length,spec.dialog.length)
    for(const [i,frame] of steps.inputFrames.entries()){
      const state=spec.dialog[i], enabled=frame.enabled.slice(0,inputs.length)
      assert.deepEqual(inputs.map(k=>frame.values[k.key]),state.values)
      report.dialog.push({id:state.id,enabled,matched:enabled.every((v,j)=>v===state.enabled[j])})
    }
    for(const ref of spec.captures){
      const actual=rows.get(ref.id),market=markets.get(ref.timeframe)
      const opts={initialInputs:values(ref.settings),plotRange:[ref.first,ref.last]}
      const native=await run(actual.map(r=>r.bar),market,opts),site=await run(market.bars,market,opts)
      const {aligned,excluded}=alignedRows(actual,market.bars,ref.settings[2])
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,
        revisions:actual.filter(row=>row.revisedFrom).map(row=>({recorded:row.revisedFrom,current:row.bar})),native:compare(native,spec.titles,actual),
        site:compare(site,spec.titles,actual),aligned:compare(site,spec.titles,aligned),excluded})
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  console.log('Dialog states',report.dialog.filter(x=>x.matched).length,'/',report.dialog.length)
  for(const c of report.cases)console.log(c.id,'native',c.native.differences??c.native.message,'aligned',c.aligned.differences??c.aligned.message)
  if(mode==='--baseline') return
  assert.ok(report.dialog.every(s=>s.matched),'Input activity differed from the native dialog')
  for(const c of report.cases){assert.equal(c.native.differences,0,c.id);assert.equal(c.aligned.differences,0,c.id)}
}
module.exports={fixture,readCapture}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
