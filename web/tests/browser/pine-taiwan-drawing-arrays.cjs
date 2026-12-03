// node --experimental-strip-types web/tests/browser/pine-taiwan-drawing-arrays.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,sha,verified,siteMarkets} = require('./pine-taiwan-market.cjs')
const {executeChart,parseChartExport,compareChartSeries,withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-drawing-arrays-20261128.json'

async function nativeExport(ref) {
  const packed = await input(ref.file), csv = gunzipSync(packed)
  assert.equal(sha(packed),ref.packed_sha256)
  assert.equal(sha(csv),ref.csv_sha256)
  return csv
}

const minuteFields = ['time','closeTime','open','high','low','close','volume']
function minuteDifferences(native, site) {
  const indexed = rows=>new Map(rows.map(bar=>[bar.time,bar]))
  const left=indexed(native),right=indexed(site),diffs=[]
  for(const time of [...new Set([...left.keys(),...right.keys()])].sort((a,b)=>a-b)) {
    const a=left.get(time),b=right.get(time)
    if(!a || !b) diffs.push({time,field:'minute',native:a??null,site:b??null})
    else for(const field of minuteFields.slice(1)) if(a[field]!==b[field])
      diffs.push({time,field,native:a[field],site:b[field]})
  }
  return diffs
}

function childOutputs(bars) {
  let clock=0,price=0,gaps=0
  const mix=(acc,v)=>(acc*257+v)%1000003
  bars.forEach((b,i)=>{
    for(const v of [b.time/60000,b.closeTime/60000,b.volume]) clock=mix(clock,Math.trunc(v))
    for(const k of ['open','high','low','close']) price=mix(price,Math.round(b[k]*100))
    if(i)gaps+=(b.time-bars[i-1].closeTime)/60000
  })
  return [bars.length,bars[0]?.time??null,bars.at(-1)?.closeTime??null,bars[0]?.open??null,
    bars.length?Math.max(...bars.map(b=>b.high)):null,bars.length?Math.min(...bars.map(b=>b.low)):null,
    bars.at(-1)?.close??null,bars.reduce((sum,b)=>sum+b.volume,0),gaps,clock,price]
}

async function replay(page, source, market, bars, ref, rows, eligible, feeds=[]) {
  const run = await executeChart(page,source,bars,market,false,ref.columns,feeds,[],'static',{},[],
    {seriesTitles:true,fullDiagnostic:true})
  if(run.status!=='model') return {status:run.status,diagnostic:run.message}
  assert.deepEqual(run.seriesTitles,ref.columns)
  const outputs = {}, matchedInputs = {}
  const compare = (points,rows,i)=>({...compareChartSeries(points,rows,i,(a,b)=>a===b),
    replay_sha256:sha(JSON.stringify(points.map(p=>[p.time,p.value])))})
  for (const [i,title] of ref.columns.entries()) {
    const points = run.plots[title]
    assert.equal(points?.length,rows.length,title)
    outputs[title] = compare(points,rows,i)
    if (eligible.size < rows.length)
      matchedInputs[title] = compare(points.filter(p=>eligible.has(p.time)),rows.filter(r=>eligible.has(r.bar.time)),i)
  }
  return {status:run.status,outputs,...(eligible.size < rows.length && {matchedInputs})}
}

function totals(checks) {
  return {compared:checks.reduce((s,c)=>s+c.compared,0),differences:checks.reduce((s,c)=>s+c.differences,0)}
}

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const manifest = await input(fixture), spec = JSON.parse(manifest)
  const minutes = gunzipSync(await verified(spec.minuteAPI))
  assert.equal(sha(minutes),spec.minuteAPI.response_sha256)
  const minuteReceipt = JSON.parse(minutes)
  assert.equal(minuteReceipt.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minuteReceipt.cutoff,spec.through)
  const periods = [...new Set(spec.captures.map(c=>c.timeframe??spec.timeframe))]
  const markets = await siteMarkets(spec,spec.site,undefined,periods.map(timeframe=>({symbol:spec.chart,timeframe})),
    {minutes:{2330:minuteReceipt.minutes},calendar:JSON.parse(await verified(spec.calendar)),allowForming:true})
  const marketByPeriod = new Map(markets.map(m=>[m.timeframe,m]))
  const report = {fixture,fixture_sha256:sha(manifest),site:spec.site,chart:spec.chart,timeframe:spec.timeframe,
    session:spec.session,through:spec.through,minuteAPI:spec.minuteAPI.sha256,calendar:spec.calendar.sha256,cases:[]}
  const originals = new Map()
  const minuteCaptures=[]
  for(const ref of spec.minuteSources) {
    assert.equal(sha(await input(ref.source)),ref.source_sha256)
    const rows=parseChartExport(await nativeExport(ref),['Plot',...ref.columns],{includeVolume:false})
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
    assert.ok(rows.every(({bar,values},i)=>values[0]===null && values[1]===bar.time+60000 &&
      Number.isSafeInteger(values[2]) && values[3]===rows[0].values[3]+i && values[4]===0))
    minuteCaptures.push(rows)
  }
  const [recent,history] = minuteCaptures
  assert.deepEqual(history.slice(-recent.length),recent,'recent and extended TradingView minute exports differ')
  const nativeMinutes=history.map(({bar,values})=>({...bar,closeTime:values[1],volume:values[2],forming:false}))
  const siteMinutes=marketByPeriod.get('1').bars
  const minuteDiffs=minuteDifferences(nativeMinutes,siteMinutes.filter(b=>b.time>=nativeMinutes[0].time && b.time<=nativeMinutes.at(-1).time))
  report.minuteComparison={nativeBars:nativeMinutes.length,repeatedBars:recent.length,first:nativeMinutes[0].time,
    last:nativeMinutes.at(-1).time,differences:minuteDiffs}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256 = hash
    for (const ref of spec.captures) {
      const source = await input(ref.source), csv = await nativeExport(ref)
      assert.equal(sha(source),ref.source_sha256)
      if (ref.repeatOf) assert.deepEqual(csv,originals.get(ref.repeatOf),'native output changed upon switching back')
      originals.set(ref.id,csv)
      const exported = parseChartExport(csv,[...ref.columns,'Plot',...ref.extraColumns??[]],{includeVolume:false})
      assert.equal(exported.length,ref.exported??ref.rows)
      assert.ok(exported.every(row=>row.values[ref.columns.length]===null),'unrelated study output must stay empty')
      const rows = exported.slice(-ref.rows)
      if(ref.extraColumns) assert.ok(rows.every(({values},i)=>
        values.at(-4)===values[0] && values.at(-3)===values[1] &&
        values.at(-2)===rows[0].values.at(-2)+i && values.at(-1)===0),'second study must see identical bars')
      assert.ok(exported.slice(0,exported.length-ref.rows).every(row=>row.values.slice(0,ref.columns.length).every(v=>v===null)))
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
      assert.deepEqual(ref.columns.slice(0,3),['Chart end','Share volume','Bar ordinal'])
      assert.ok(rows.every(({values},i)=>values[2]===i),'unavailable preceding history')
      const timeframe = ref.timeframe??spec.timeframe, market = marketByPeriod.get(timeframe)
      const bars = market.bars.slice(-ref.rows)
      assert.equal(bars.length,ref.rows)
      const confirmed = ref.columns.indexOf('Confirmed')
      const inputDiffs = []
      const nativeBars = rows.map(({bar,values},i)=>{
        const expected = {...bar,closeTime:values[0],volume:values[1],forming:confirmed>=0 && values[confirmed]===0}
        for(const [field,value] of Object.entries(expected)) {
          if(bars[i][field]!==value) inputDiffs.push({time:bar.time,field,native:value,site:bars[i][field]})
        }
        return expected
      })
      const matchingPrefix = inputDiffs.length ? rows.findIndex(row=>row.bar.time===inputDiffs[0].time) : rows.length
      const result = {id:ref.id,timeframe,bars:ref.rows,source_sha256:ref.source_sha256,csv_sha256:ref.csv_sha256,
        first:ref.first,last:ref.last,inputDiffs,matchingPrefix}
      const all = new Set(rows.map(r=>r.bar.time)), nativeFeeds=[],siteFeeds=[]
      let eligible = new Set(rows.slice(0,matchingPrefix).map(r=>r.bar.time))
      if(ref.lowerTimeframe) {
        const nativeFeed={...market,timeframe:'1',bars:nativeMinutes}
        nativeFeeds.push(nativeFeed)
        siteFeeds.push(marketByPeriod.get('1'))
        eligible=new Set()
        result.children=rows.map(({bar,values})=>{
          const start=bar.time,end=values[0]
          assert.ok(start>=nativeMinutes[0].time && end<=nativeMinutes.at(-1).closeTime)
          const children=nativeMinutes.filter(b=>b.time>=start && b.time<end)
          const controls=childOutputs(children)
          const mismatched=controls.flatMap((value,j)=>value===values[3+j]?[]:[{title:ref.columns[3+j],chart:value,request:values[3+j]}])
          const differentInputs=minuteDiffs.filter(row=>row.time>=start && row.time<end).length
          if(!differentInputs && !mismatched.length && !inputDiffs.some(d=>d.time===start))eligible.add(start)
          return {time:start,count:children.length,differentInputs,mismatched}
        })
      }
      result.eligible=[...eligible]
      result.native = await replay(page,source.toString('utf8'),market,nativeBars,ref,rows,all,nativeFeeds)
      result.site = await replay(page,source.toString('utf8'),market,bars,ref,rows,eligible,siteFeeds)
      report.cases.push(result)
    }
  })
  report.totals = {native:totals(report.cases.flatMap(c=>Object.values(c.native.outputs??{}))),
    site:totals(report.cases.flatMap(c=>Object.values(c.site.outputs??{}))),
    sameInputs:totals(report.cases.flatMap(c=>Object.values(c.site.matchedInputs??c.site.outputs??{}))),
    chartInputDifferences:new Set(report.cases.flatMap(c=>c.inputDiffs.map(d=>[c.timeframe,d.time,d.field].join('/')))).size,
    minuteInputDifferences:minuteDiffs.length}
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
  console.log(report.totals)
  if(report.cases.some(c=>c.site.status!=='model'||c.native.status!=='model')||
    report.totals.native.differences || report.totals.site.differences || report.totals.chartInputDifferences ||
    report.totals.minuteInputDifferences || report.cases.some(c=>c.children?.some(child=>child.mismatched.length)))process.exitCode=1
}
main().catch(error=>{console.error(error);process.exitCode=1})
