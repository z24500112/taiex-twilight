// node --experimental-strip-types web/tests/browser/pine-taiwan-enum-inputs.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {observations, compare} = require('./pine-taiwan-signed-volume.cjs')
const {sameBar, byTime} = require('./pine-taiwan-financial-precision.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-enum-inputs-20261129.json'
const peer = 'TWSE_DLY:2317'
const key = ({symbol,timeframe}) => symbol+'/'+timeframe
const labels = spec => spec.menus.map(menu=>menu.default)
const inputValues = (inputs, settings) => Object.fromEntries(settings.map((v,i)=>[inputs[i].key,v]))

// Compare chart values only where the symbol, session, bar index, clock and
// whole unrounded candle match. For the peer, require an independent 2317
// weekly export and the same candle from the site's own weekly feed.
function sameInputs(rows, market, weekly, storedWeeks) {
  const indexed = new Map(market.bars.slice(-rows.length).map((bar,index)=>[bar.time,{bar,index}]))
  const host=[], peerRows=[], excluded=[]
  for(const row of rows){
    const {bar,values}=row, site=indexed.get(bar.time)
    const reason=!site?'missing-site-bar':bar.forming||site.bar.forming?'forming-host-bar':
      site.index!==values[0]?'different-bar-index':!sameBar(bar,site.bar)?'different-host-candle':undefined
    if(reason){excluded.push({time:bar.time,reason});continue}
    host.push(row)
    const [time,closeTime,open,high,low,close,volume]=values.slice(14,21)
    const observed={time,closeTime,open,high,low,close,volume}
    const native=weekly.get(time), stored=storedWeeks.get(time)
    const missing=time===null?'native-request-missing':!native?'outside-weekly-export':!sameBar(native,observed)?
      'different-native-week':!stored?'missing-site-week':native.forming||stored.forming?'forming-week':
      !sameBar(native,stored)?'different-site-week':undefined
    if(missing)excluded.push({time:bar.time,week:time,reason:missing})
    else peerRows.push(row)
  }
  return {host,peerRows,excluded}
}

async function main() {
  const [dist, output] = process.argv.slice(2)
  assert.ok(dist && output)
  const raw = await input(fixture), spec = JSON.parse(raw)
  const source = (await verified(spec.source)).toString('utf8'), titles=spec.titles
  const base = JSON.parse(await verified(spec.marketFixture)), minute=base.minuteSources['2330']
  const intraday = JSON.parse(gunzipSync(await verified(minute.endpoint)))
  assert.equal(intraday.input_sha256,sha(await verified(minute.inputs)))
  const symbols = new Map(spec.captures.map(c=>[key(c),{symbol:c.symbol,timeframe:c.timeframe}]))
  const feeds=await siteMarkets(spec,spec.market,null,[...symbols.values()],{
    calendar:JSON.parse(await verified(base.calendar)),minutes:{2330:intraday.minutes},allowForming:true,
  })
  const markets=new Map(feeds.map(m=>[key(m),m])), samples=new Map()
  for(const ref of spec.captures)samples.set(ref.id,await observations(ref,titles))
  for(const {original,repeat} of spec.repeats){
    assert.equal(spec.captures.find(c=>c.id===original).csv_sha256,spec.captures.find(c=>c.id===repeat).csv_sha256)
    assert.deepEqual(samples.get(original),samples.get(repeat))
  }
  const domesticWeek=markets.get(peer+'/1W')
  const independent={...domesticWeek,bars:samples.get('weekly-input-2317-1W').map(r=>r.bar)}
  const weekly=byTime(independent.bars),storedWeeks=byTime(domesticWeek.bars)
  const report={fixture,fixture_sha256:sha(raw),market:spec.market,source:spec.source,cases:[],diagnostics:[],updates:[]}
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256=hash
    const day=markets.get(spec.chart+'/1D'), first=samples.get('default-2330-1D')
    const run=(bars,market,feeds,options={})=>executeChart(page,source,bars,market,false,titles,feeds,[],'static',{},[],
      {seriesTitles:true,fullDiagnostic:true,...options})
    const meta=await run(first.map(r=>r.bar),day,[independent],{inputs:true})
    assert.equal(meta.status,'model',meta.message)
    const inputs=meta.inputs.slice(0,3)
    report.menus=inputs.map(({title,options,defval})=>({title,options,default:defval}))
    assert.deepEqual(report.menus,spec.menus)
    for(const ref of spec.diagnostics){
      const actual=await executeChart(page,(await verified(ref.source)).toString('utf8'),day.bars,day,false,[],feeds,[],'static',{},[],{fullDiagnostic:true})
      const expected=`第 ${ref.line} 行，第 ${ref.column} 欄：${ref.message} (${ref.code})`
      report.diagnostics.push({source:ref.source,code:ref.code,status:actual.status,message:actual.message??null,matched:actual.status==='diagnostic'&&actual.message===expected})
    }
    for(const ref of spec.captures){
      const market=markets.get(key(ref)), rows=samples.get(ref.id)
      const settings=inputValues(inputs,ref.settings)
      if(ref.activeRows!==48)settings[meta.inputs.find(i=>i.key==='@pine/calc_bars_count').key]=ref.activeRows
      const opts={initialInputs:settings,plotRange:[ref.first,ref.last]}
      const chart={...market,bars:rows.map(r=>r.bar)}
      const native=await run(chart.bars,chart,[independent],opts), site=await run(market.bars,market,feeds,opts)
      const {host,peerRows,excluded}=sameInputs(rows,market,weekly,storedWeeks)
      const selection=new Map(titles.slice(14).map(t=>[t,peerRows]))
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,host:host.map(r=>r.bar.time),peer:peerRows.map(r=>r.bar.time),
        excluded,native:compare(native,titles,rows),site:compare(site,titles,rows),aligned:compare(site,titles,host,selection)})
    }
    // Keep the chart instance alive. Changing the inputs must invalidate the
    // cross-symbol expression as well as the local switch()/volume branches.
    const refs=spec.captures.filter(r=>r.id.startsWith('choice-'))
    refs.push(spec.captures.find(r=>r.id==='default-2330-1D-repeat'))
    const changes=await run(first.map(r=>r.bar),day,[independent],{
      inputUpdates:refs.map(c=>inputValues(inputs,c.settings)),initialInputs:inputValues(inputs,labels(spec)),
    })
    assert.equal(changes.status,'model',changes.message)
    const ids=['default-2330-1D',...refs.map(c=>c.id)]
    assert.equal(changes.inputFrames.length,ids.length)
    for(const [i,frame] of changes.inputFrames.entries()){
      const id=ids[i],run={status:'model',seriesTitles:changes.seriesTitles,plots:frame.plots}
      report.updates.push({id,...compare(run,titles,samples.get(id))})
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for(const c of report.cases)console.log(c.id,'native',c.native.differences??c.native.message,'site',c.aligned.compared,c.aligned.differences)
  assert.ok(report.diagnostics.every(d=>d.matched),'Native compiler diagnostic mismatch')
  for(const c of report.cases){assert.equal(c.native.differences,0,c.id);assert.equal(c.aligned.differences,0,c.id)}
  for(const c of report.updates)assert.equal(c.differences,0,c.id)
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
