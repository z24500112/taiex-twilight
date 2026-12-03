// Usage: node --experimental-strip-types scripts/pine-taiwan-trend-events.cjs <preview> <report> [baseline report | --baseline]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {marketOf,record,totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeedFromInputs} = require('./pine-taiwan-replay.cjs')
const {compilerEntries} = require('./pine-taiwan-format-types.cjs')

const fixture = 'pine-tv-taiwan-trend-events-20261125.json'
const siteFixture = 'pine-site-taiwan-trend-events-20261124.json.gz'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs,name))
const candleFields = ['time','closeTime','open','high','low','close','volume']
const endOfDay = day => Date.parse(day+'T23:59:59.999+08:00')

function differentCandle(a,b) {
  return candleFields.filter(key=>!sameNumericValue(a[key],b[key]))
}

async function loadSource(program) {
  const source = await read(program.file)
  assert.equal(sha(source),program.sha256,program.file)
  return source.toString('utf8')
}

async function loadSamples(manifest) {
  const samples = await Promise.all(manifest.captures.map(async spec=>{
    const [compressed,source] = await Promise.all([read(spec.file),loadSource(manifest.sources[spec.version])])
    const raw = gunzipSync(compressed)
    assert.equal(sha(raw),spec.csv_sha256,spec.file)
    const rows = parseChartExport(raw,spec.names,{allowExtra:true})
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
    const clock = spec.names.indexOf('TTE_TIME_CLOSE')
    if (clock>=0) for (const row of rows) {
      row.bar.closeTime = row.values[clock]
      assert.ok(Number.isSafeInteger(row.bar.closeTime) && row.bar.closeTime>row.bar.time,spec.id)
    }
    return {spec,source,rows,market:marketOf({...manifest,...spec}),prefix:[]}
  }))
  const clock = new Map(samples.find(row=>row.spec.id==='2330-1M-v6').rows.map(row=>[row.bar.time,row.bar.closeTime]))
  for (const {spec,rows} of samples.filter(row=>row.spec.version<=3)) for (const {bar} of rows) {
    bar.closeTime = clock.get(bar.time)
    assert.ok(bar.closeTime>bar.time,spec.id)
  }
  for (const sample of samples.filter(row=>row.spec.version===4||row.spec.version===5)) {
    const other = samples.find(row=>row.spec.timeframe===sample.spec.timeframe && row.spec.version===6)
    if (!other || other.spec.first>=sample.spec.first) continue
    const start = other.rows.findIndex(row=>row.bar.time===sample.spec.first)
    assert.ok(start>0 && other.rows.length-start===sample.rows.length,sample.spec.id)
    for (const [i,{bar}] of sample.rows.entries())
      assert.deepEqual(differentCandle(bar,other.rows[start+i].bar),[],sample.spec.id+' '+bar.time)
    sample.prefix=other.rows.slice(0,start)
    sample.prefixSource=other.spec.id
  }
  return samples
}

async function replay(page,sample,bars,calendars,matching,retainUnverified=false) {
  const {spec,source,market,rows} = sample
  const run = await executeChart(page,source,bars,market,false,spec.names,[],[],'static',{},[],{calendars})
  if (run.status!=='model') return {status:run.status,message:run.message}
  const checks = {}, unverified = {}
  for (const [j,name] of spec.names.entries()) {
    const points = new Map(run.plots?.[name]?.map(point=>[point.time,point.value]))
    for (const [i,{bar,values}] of rows.entries()) {
      const check = matching.has(i) ? checks : retainUnverified ? unverified : null
      if (check) record(check,name,bar.time,values[j],points.get(bar.time))
    }
  }
  return {status:run.status,totals:totals(Object.values(checks)),checks,
    ...(retainUnverified && {unverified:{totals:totals(Object.values(unverified)),checks:unverified}})}
}

function trendHistory(spec) {
  const phase = spec.names.indexOf('TTE_PHASE'), event = spec.names.indexOf('TTE_EVENT'), sparse = spec.names.indexOf('TTE_SPARSE')
  const reset = ()=>({bars:0,nonMissing:0,pairs:0,selected:0,events:0,selectedEvents:0,previousPresent:false})
  const sufficient = (state,values) => {
    const present=values[sparse]!==null, selected=values[phase]%3!==0
    state.bars++
    if(present){
      state.nonMissing++
      if(state.previousPresent)state.pairs++
    }
    state.previousPresent=present
    if(selected)state.selected++
    if(values[event]===1){
      state.events++
      if(selected)state.selectedEvents++
    }
    // Largest pivot width is six non-na samples. Four valid adjacent pairs
    // settle the longest trend. valuewhen uses up to the last three events.
    return state.bars>=6 && state.nonMissing>=6 && state.pairs>=4 && state.selected>=4 &&
      state.events>=3 && state.selectedEvents>=2
  }
  return {reset,sufficient}
}

function nativeMatch(sample,manifest) {
  const {rows,spec,prefix} = sample, history = trendHistory(spec), state = history.reset(), matching = new Set()
  const excluded = []
  const fromListing = spec.timeframe==='1M' && (prefix[0]??rows[0]).bar.time===manifest.monthly_origin
  for(const row of prefix)history.sufficient(state,row.values)
  const cutoff = Date.parse(manifest.captured_on+'T00:00:00+08:00')
  for(const [i,{bar,values}] of rows.entries()){
    const sufficient=history.sufficient(state,values)
    if(bar.closeTime>cutoff)excluded.push({time:bar.time,reason:'open-bar'})
    else if(!fromListing && !sufficient)excluded.push({time:bar.time,reason:'uncaptured-prehistory'})
    else matching.add(i)
  }
  return {matching,excluded}
}

function siteMatch(sample,bars,cutoff) {
  const {rows,spec} = sample, matching = new Set(), inputDifferences = []
  const byTime = new Map(bars.map((bar,index)=>[bar.time,{bar,index}]))
  const history = trendHistory(spec), ignored = {afterCutoff:0,unavailable:0,differentCandle:0,priorHistory:0}
  let state=history.reset(), previous=-2, sameBars=0
  for (const [i,{bar,values}] of rows.entries()) {
    const local = byTime.get(bar.time)
    const different = local && differentCandle(bar,local.bar)
    if (bar.closeTime>cutoff || !local || different.length || previous+1!==local.index) state=history.reset()
    previous=local?.index??-2
    if (bar.closeTime>cutoff){ignored.afterCutoff++;continue}
    if (!local || different.length) {
      ignored[local?'differentCandle':'unavailable']++
      if (inputDifferences.length<8) inputDifferences.push({time:bar.time,different:different??['time'],native:bar,site:local?.bar??null})
      continue
    }
    sameBars++
    if (history.sufficient(state,values)) matching.add(i)
    else ignored.priorHistory++
  }
  return {matching,sameBars,ignored,inputDifferences}
}

async function main() {
  const [preview,out,baselinePath] = process.argv.slice(2)
  assert.ok(preview&&out,'Pass a preview build and report path')
  const recordingBaseline = baselinePath==='--baseline'
  const [raw,siteBytes] = await Promise.all([read(fixture),read(siteFixture)])
  const manifest = JSON.parse(raw), siteSnapshot = JSON.parse(gunzipSync(siteBytes))
  assert.equal(siteSnapshot.cutoff,'2026-11-23')
  const [samples,{createPineFeed}] = await Promise.all([loadSamples(manifest),import('../web/src/pine-feed.ts')])
  const siteInput = async name => {
    const item=siteSnapshot.files[name]
    assert.equal(typeof item,'string',name)
    return item
  }
  const {feed,calendars} = await siteFeedFromInputs(siteInput,samples[0].spec,createPineFeed)
  try {
    const site = new Map()
    for (const timeframe of new Set(samples.map(row=>row.spec.timeframe))) site.set(timeframe,
      await feed.loadRange({symbol:'TWSE_DLY:2330',timeframe},{}))
    await withPineBrowser(preview,async(page,runtime_sha256)=>{
      const cases = []
      for (const sample of samples) {
        const {spec,rows,prefix,prefixSource} = sample, bars = site.get(spec.timeframe)
        const {matching:nativeMatching,excluded:nativeExcluded} = nativeMatch(sample,manifest)
        const native = await replay(page,sample,[...prefix,...rows].map(row=>row.bar),calendars,nativeMatching,true)
        const {matching,sameBars,ignored,inputDifferences} = siteMatch(sample,bars,endOfDay(siteSnapshot.cutoff))
        const onSite = matching.size ? await replay(page,sample,bars,calendars,matching) : {status:'inputs-missing'}
        const result = {id:spec.id,version:spec.version,timeframe:spec.timeframe,native,nativeExcluded,
          nativePrefix:prefixSource && {capture:prefixSource,bars:prefix.length},
          site:{matching:matching.size,sameBars,ignored,inputDifferences,...onSite}}
        cases.push(result)
        const summary = row=>row.checks?Object.fromEntries(Object.entries(row.checks).filter(([,check])=>check.differences)
          .map(([key,check])=>[key.slice(4),[check.differences,check.examples[0]]])):row
        console.log(JSON.stringify({id:spec.id,native:summary(native),site:summary(onSite),sameBars,matching:matching.size}))
      }
      const diagnostics = []
      for (const expected of manifest.diagnostics) {
        const sample = samples.find(row=>row.spec.version===expected.version)
        const source = await loadSource(expected.program)
        const run = await executeChart(page,source,sample.rows.slice(-4).map(row=>row.bar),sample.market)
        const actual = {status:run.status,phase:run.prepared?'runtime':'compile',message:run.message??null}
        actual.first = compilerEntries(actual.message??'')[0]
        const matched = run.status==='diagnostic' && actual.phase==='compile' && actual.first?.message===expected.message &&
          (expected.line===undefined || actual.first.line===expected.line && actual.first.column===expected.column)
        diagnostics.push({expected,actual,matched})
        console.log(JSON.stringify({version:expected.version,...actual,matched}))
      }
      const summary = {native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
        nativeUnverified:totals(cases.flatMap(row=>row.native.unverified?[row.native.unverified.totals]:[])),
        site:totals(cases.flatMap(row=>row.site.totals?[row.site.totals]:[])),
        sameSiteBars:cases.reduce((sum,row)=>sum+row.site.matching,0),diagnostics:diagnostics.filter(row=>row.matched).length}
      const before = !recordingBaseline && baselinePath && JSON.parse(await readFile(baselinePath,'utf8'))
      const baseline = before && {runtime_sha256:before.runtime_sha256,summary:before.summary,
        cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site.totals??row.site.status})),
        diagnostics:before.diagnostics}
      await writeFile(out,JSON.stringify({runtime_sha256,manifest:fixture,manifest_sha256:sha(raw),
        siteInputs:{file:siteFixture,sha256:sha(siteBytes),cutoff:siteSnapshot.cutoff},summary,cases,diagnostics,baseline},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(!recordingBaseline && (summary.native.differences || summary.site.differences || summary.diagnostics!==manifest.diagnostics.length ||
        cases.some(row=>!row.native.totals?.compared || !row.site.matching)))process.exitCode=1
    })
  } finally {feed.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
