// node --experimental-strip-types web/tests/browser/pine-taiwan-strokes.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {observations, compare} = require('./pine-taiwan-signed-volume.cjs')
const {sameBar} = require('./pine-taiwan-financial-precision.cjs')
const {measureStrokes} = require('../../scripts/pine-stroke-pixels.cjs')
const {strokeDifferences} = require('../../scripts/pine-stroke-comparison.mjs')

const fixture = 'pine-tv-taiwan-strokes-20261129.json'
const key = ref => ref.symbol+'/'+ref.timeframe
const baseline = {file:'pine-site-taiwan-strokes-20261129-before.json.gz',sha256:'bf91372814b8afec267add0fdcf8bdee844868998f3b65bb28a2baa850ec094c'}

async function main(){
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview && output)
  const raw=await input(fixture), spec=JSON.parse(raw), source=(await verified(spec.source)).toString('utf8')
  const base=JSON.parse(await verified(spec.marketFixture)), minute=base.minuteSources['2330']
  const intra=JSON.parse(gunzipSync(await verified(minute.endpoint)))
  assert.equal(intra.input_sha256,sha(await verified(minute.inputs)))
  const requests=new Map(spec.captures.map(ref=>[key(ref),{symbol:ref.symbol,timeframe:ref.timeframe}]))
  const feeds=await siteMarkets(spec,spec.market,null,[...requests.values()],{
    calendar:JSON.parse(await verified(base.calendar)),minutes:{2330:intra.minutes},allowForming:true,
  })
  const markets=new Map(feeds.map(m=>[key(m),m]))
  const old=JSON.parse(gunzipSync(await verified(baseline)))
  assert.equal(old.fixture_sha256,sha(raw))
  const report={fixture,fixture_sha256:sha(raw),source:spec.source,market:spec.market,baseline,images:[],before:[],cases:[]}
  for(const ref of spec.images){
    const measured=measureStrokes(await verified(ref),spec.strokes)
    assert.deepEqual([measured.width,measured.height],[ref.width,ref.height])
    report.images.push({id:ref.id,sha256:ref.sha256,measured})
  }
  const reference=report.images.find(c=>c.id==='day-medium').measured
  for(const image of report.images)assert.deepEqual(strokeDifferences(image.measured,reference,spec.strokes),[],image.id)
  for(const c of old.charts){
    const file='pine-site-taiwan-strokes-20261129-before-'+c.backend+'.png'
    const measured=measureStrokes(await verified({file,sha256:c.png_sha256}),spec.strokes)
    report.before.push({backend:c.backend,file,sha256:c.png_sha256,measured,
      differences:strokeDifferences(measured,reference,spec.strokes)})
  }
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of spec.captures){
      const rows=await observations(ref,spec.titles),market=markets.get(key(ref))
      const run=bars=>executeChart(page,source,bars,market,false,spec.titles,[],[],'static',{},[],
        {seriesTitles:true,plotStyles:true,priceLevels:true,plotRange:[ref.first,ref.last]})
      const native=await run(rows.map(r=>r.bar)),site=await run(market.bars)
      assert.equal(native.status,'model',native.message)
      assert.equal(site.status,'model',site.message)
      const model={plots:native.styles,levels:native.levels}
      report.model??=model
      assert.deepEqual(model,report.model)
      assert.deepEqual({plots:site.styles,levels:site.levels},model)
      // The two varying expressions depend on this bar's O/C and its index
      // within calc_bars_count. Match both before including a site observation.
      const indexed=new Map(market.bars.slice(-ref.activeRows).map((bar,i)=>[bar.time,{bar,index:i}]))
      const eligible=[],excluded=[]
      for(const row of rows){
        const actual=indexed.get(row.bar.time)
        const reason=!actual?'missing-site-bar':actual.index!==row.values[0]?'different-bar-index':
          row.bar.forming||actual.bar.forming?'forming-bar':!sameBar(actual.bar,row.bar)?'different-candle':null
        if(reason)excluded.push({time:row.bar.time,reason})
        else eligible.push(row)
      }
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,sameInput:eligible.map(r=>r.bar.time),excluded,
        native:compare(native,spec.titles,rows),all:compare(site,spec.titles,rows),aligned:compare(site,spec.titles,eligible)})
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for(const c of report.cases){
    console.log(c.id,c.native.compared,c.native.differences,c.aligned.compared,c.aligned.differences)
    assert.equal(c.native.differences,0,c.id)
    assert.equal(c.aligned.differences,0,c.id)
  }
  assert.equal(report.model.levels.length,13)
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
