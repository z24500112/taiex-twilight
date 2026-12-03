// Usage: node --experimental-strip-types scripts/pine-taiwan-ttm.cjs <preview> <site-inputs> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,checkMetadata,logRows,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-ttm-20261124.json'
const componentsName = 'pine-tv-taiwan-financial-components-20261125.json'
const siteName = 'pine-site-tsmc-financial-components-20261125.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function readCapture(spec,columns) {
  const {source,raw} = await captureFiles(spec)
  const messages = messagesFromCSV(raw.toString('utf8'))
  checkMetadata(messages,spec)
  const rows = logRows(messages,columns,spec.tag)
  const candles = Array.from(rows.values(),row=>row.candle)
  assert.equal(candles.length,spec.rows,spec.id)
  assert.equal(candles[0].time,spec.first,spec.id)
  assert.equal(candles.at(-1).time,spec.last,spec.id)
  assert.ok(candles.every((bar,i)=>i===0 || bar.time>=candles[i-1].closeTime),spec.id)
  return {spec,source,rows,candles}
}

function nativeObservations(sample) {
  const observations = {}
  for (const prefix of ['t','g','h']) {
    const observed = {alias:{},quarterSums:{B:{count:0,maxDifference:0},D:{count:0,maxDifference:0}}}
    for (const [time,{values}] of sample.rows) {
      for (const gaps of ['S','O'])
        record(observed.alias,gaps,time,values[prefix+'DTTM'+gaps],values[prefix+'ETTM'+gaps])
      for (const basis of ['B','D']) {
        const trailing = values[prefix+basis+'TTMS'], sum = values[prefix+basis+'SUM']
        if (trailing===null || sum===null) continue
        const summary = observed.quarterSums[basis]
        summary.count++
        summary.maxDifference = Math.max(summary.maxDifference,Math.abs(trailing-sum))
      }
    }
    assert.ok(!totals(Object.values(observed.alias)).differences,sample.spec.id+' '+prefix)
    for (const values of Object.values(observed.quarterSums)) {
      assert.ok(values.count && values.maxDifference<=0.00010001,sample.spec.id+' '+prefix)
      values.maxDifference = Number(values.maxDifference.toFixed(4))
    }
    observations[prefix] = observed
  }
  return observations
}

function activeInputs(series,key,closeTime) {
  const rolling = key.endsWith('SUM')
  const name = rolling ? key.slice(0,2)+'FQ' : key.slice(0,-1)
  return series[name].filter(point=>point.time<closeTime).slice(rolling?-4:-1)
}

async function replay(page,sample,chart,fixture,native,calendars,local) {
  const series = {...native,...local}
  const datasets = fixture.series.map(({name,ticker,field,period})=>({kind:'financial',ticker,field,period,
    dataset:{unit:'TWD/share',items:series[name]}}))
  const run = await executeChart(page,sample.source,chart,marketOf(sample.spec),false,[],[],datasets,'static',{},[],
    {logs:true,reads:true,calendars})
  const matched = {}, differentAmounts = {}, timing = {}, excluded = {chart:0,warmup:0,sourceTime:0}
  const result = {status:run.status,message:run.message,matched,differentAmounts,timing,excluded}
  if (run.status!=='model') return result
  const barByTime = new Map(chart.slice(1).map(bar=>[bar.time,bar]))
  // A filled financial value can precede the chart's first candle. The
  // script's valuewhen sums also need four visible gaps_on events in history.
  const rollingInputs = local ? new Set(Object.entries(local).filter(([name])=>/^t[BD]FQ$/.test(name))
    .flatMap(([,points])=>points.filter(point=>chart.some(bar=>bar.time<=point.time && point.time<bar.closeTime))
      .map(point=>point.time))) : null
  const observed = logRows(pineMessages(run.logs,/^TWEPTTM\|/),fixture.columns,sample.spec.tag)
  for (const [time,{candle,values}] of sample.rows) {
    if (!sameBar(candle,barByTime.get(time))) {
      excluded.chart++
      continue
    }
    const actual = observed.get(time)?.values
    for (const [key,want] of Object.entries(values)) {
      if (local && !key.startsWith('t')) continue
      const rolling = key.endsWith('SUM'), sparse = !rolling && key.endsWith('S')
      const requiredHistory = rolling ? 4 : local || !sparse ? 1 : 0
      const reference = activeInputs(native,key,candle.closeTime)
      const available = local ? activeInputs(series,key,candle.closeTime) : reference
      if (reference.length<requiredHistory || available.length<requiredHistory ||
        rolling && rollingInputs && !available.every(point=>rollingInputs.has(point.time))) {
        excluded.warmup++
        continue
      }
      if (reference.some((point,i)=>point.time!==available[i]?.time)) {
        excluded.sourceTime++
        continue
      }
      const sameAmounts = reference.every((point,i)=>sameNumericValue(point.value,available[i].value))
      const checks = sameAmounts ? matched : differentAmounts
      record(checks,key,time,want,actual?.[key])
      if (local && sparse) record(timing,key,time,want===null?0:1,
        actual===undefined ? undefined : actual[key]===null?0:1)
    }
  }
  return result
}

function sourceInputs(sample,fixture,points) {
  return Array.from(sample.rows.values()).flatMap(({candle,values})=>fixture.series.flatMap(({name,siteKey})=>{
    const point = points[siteKey].findLast(point=>candle.time<=point.time && point.time<candle.closeTime)
    const site = point?.value??null, tradingView = values[name]
    if(site===null && tradingView===null)return []
    return [{name,time:candle.time,sourceTime:point?.time??null,site,tradingView,sameAmount:sameNumericValue(site,tradingView)}]
  }))
}

async function replayComponents(page,sample,chart,fixture,points,calendars) {
  const datasets = fixture.series.map(({siteKey,field,period,unit})=>({kind:'financial',ticker:fixture.ticker,field,period,
    dataset:{unit,items:points[siteKey]}}))
  const run = await executeChart(page,sample.source,chart,marketOf(sample.spec),false,[],[],datasets,'static',{},[],
    {logs:true,reads:true,calendars})
  const matched = {}, differentInputs = {}, excluded = []
  const result = {id:sample.spec.id,status:run.status,message:run.message,matched,differentInputs,excluded}
  if(run.status!=='model')return result
  const actual = logRows(pineMessages(run.logs,/^TWEPSINPUT\|/),fixture.columns,sample.spec.tag)
  const siteBars = new Map(chart.map(candle=>[candle.time,candle]))
  const inputs = new Map(sourceInputs(sample,fixture,points).map(check=>[check.time+'/'+check.name,check]))
  for(const [time,{candle,values}] of sample.rows) {
    const siteBar = siteBars.get(time)
    if(!sameBar(candle,siteBar)) {
      excluded.push({time,reason:siteBar?'different OHLCV or session timestamps':'site candle absent'})
      continue
    }
    for(const [name,expected] of Object.entries(values)) {
      const input=inputs.get(time+'/'+name)
      const checks=input?.sameAmount===false?differentInputs:matched
      record(checks,name,time,expected,actual.get(time)?.values[name])
    }
  }
  return result
}

async function main() {
  const [dist,siteInputs,output] = process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const [raw,componentsRaw,localRaw,{createPineFeed}] = await Promise.all([
    readFile(path.join(replayInputs,fixtureName)),readFile(path.join(replayInputs,componentsName)),
    readFile(path.join(replayInputs,siteName)),import('../web/src/pine-feed.ts'),
  ])
  const fixture = JSON.parse(raw), components = JSON.parse(componentsRaw), local = JSON.parse(localRaw)
  const [captures,componentCaptures] = await Promise.all([fixture,components].map(f=>
    Promise.all(f.captures.map(spec=>readCapture(spec,f.columns)))))
  const clock = captures.find(sample=>sample.spec.id==='hour')
  const native = Object.fromEntries(fixture.series.map(({name})=>[name,Array.from(clock.rows.values())
    .filter(({values})=>values[name+'S']!==null).map(({candle,values})=>({time:candle.time,value:values[name+'S']}))]))
  const sourcePoints = fixture.series.filter(({name})=>name.startsWith('t')).flatMap(({name})=>local.points[name].flatMap(site=>{
    const expected = native[name].find(point=>point.time===site.time)
    if(!expected)return []
    return [{name,time:site.time,site:site.value,tradingView:expected.value,sameAmount:sameNumericValue(site.value,expected.value)}]
  }))
  const siteHashes = {}
  const sites = new Map()
  for(const symbol of new Set([clock.spec.symbol,...componentCaptures.map(sample=>sample.spec.symbol)]))
    sites.set(symbol,await siteFeed(siteInputs,{symbol},siteHashes,createPineFeed))
  const {feed,calendars} = sites.get(clock.spec.symbol)
  try {
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases = []
      for (const sample of captures) {
        const {spec,candles} = sample
        const observations = nativeObservations(sample)
        const archiveReplay = await replay(page,sample,candles,fixture,native,calendars)
        const siteBars = await feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})
        const siteReplay = await replay(page,sample,siteBars.filter(bar=>bar.time<=spec.last),fixture,native,calendars,local.points)
        cases.push({id:spec.id,timeframe:spec.timeframe,independentOfClock:sample!==clock,observations,archiveReplay,siteReplay})
        console.log(JSON.stringify({id:spec.id,native:totals(Object.values(archiveReplay.matched)),
          site:totals(Object.values(siteReplay.matched)),timing:totals(Object.values(siteReplay.timing)),
          differentAmounts:totals(Object.values(siteReplay.differentAmounts)),status:[archiveReplay.status,siteReplay.status]}))
      }
      const componentCases = []
      for(const sample of componentCaptures) {
        const {spec} = sample, source = sites.get(spec.symbol)
        const chart = await source.feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})
        componentCases.push(await replayComponents(page,sample,chart.filter(bar=>bar.time<=spec.last),
          components,local.points,source.calendars))
      }
      const componentChecks = sourceInputs(componentCaptures.find(sample=>sample.spec.id==='2330-1D'),components,local.points)
      const archive = group => totals(group.flatMap(c=>Object.values(c.archiveReplay.matched)))
      const site = key => totals(cases.flatMap(c=>Object.values(c.siteReplay[key])))
      const summary = {native:archive(cases.filter(c=>c.independentOfClock)),clockReplay:archive(cases.filter(c=>!c.independentOfClock)),
        site:site('matched'),siteTiming:site('timing'),siteAmountDifferences:site('differentAmounts'),
        siteComponents:totals(componentCases.flatMap(c=>Object.values(c.matched))),
        siteComponentDifferences:totals(componentCases.flatMap(c=>Object.values(c.differentInputs)))}
      const report = {runtime_sha256,fixture:fixtureName,fixture_sha256:sha(raw),clock:clock.spec.file,
        components:componentsName,components_sha256:sha(componentsRaw),componentChecks,componentCases,
        siteInput:siteName,site_sha256:sha(localRaw),siteHashes,sourcePoints,cutoffs:local.cutoffs,cases,summary}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      const {siteAmountDifferences,siteComponentDifferences,...verified} = summary
      if (cases.some(c=>c.archiveReplay.status!=='model'||c.siteReplay.status!=='model') ||
        componentCases.some(c=>c.status!=='model') ||
        Object.values(verified).some(row=>!row.compared||row.differences)) process.exitCode=1
    })
  } finally {
    for(const source of sites.values())source.feed.destroy()
  }
}

module.exports = {readCapture, replayComponents}
if (require.main === module) main().catch(error=>{console.error(error);process.exitCode=1})
