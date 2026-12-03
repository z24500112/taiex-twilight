// Usage: node --experimental-strip-types scripts/pine-taiwan-calendar-multiples.cjs <preview> <site-inputs> <report> [capture]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,checkMetadata,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')

const fixtureName = 'pine-tv-taiwan-calendar-multiples-20261124.json'
const calendarName = 'pine-site-calendar-multiples-20261124.json'
const candleFields = ['time','closeTime','open','high','low','close','volume']
const outputFields = [...candleFields,'known','arrival','projectedOpen','projectedClose']
const sha = data => createHash('sha256').update(data).digest('hex')
const day = time => new Date(time+28_800_000).toISOString().slice(0,10)
const replayStartAt = Date.parse('2026-11-24T12:00:00+08:00')

function fields(text,names) {
  const values = text.split(',')
  assert.equal(values.length,names.length)
  return Object.fromEntries(names.map((name,i)=>{
    const value = values[i]==='NaN' ? null : Number(values[i])
    assert.ok(values[i] && (value===null || Number.isFinite(value)),text)
    return [name,value]
  }))
}

function logRows(messages,frames) {
  const rows = new Map()
  for (const message of messages) {
    if (!message.startsWith('TWMP|')) continue
    const [,bar,...sources] = message.split('|')
    assert.equal(sources.length,frames.length)
    const candle = fields(bar,candleFields)
    assert.ok(candle.closeTime>candle.time && !rows.has(candle.time))
    const groups = Object.fromEntries(frames.map((frame,i)=>[frame,fields(sources[i],outputFields)]))
    rows.set(candle.time,{candle,groups})
  }
  return rows
}

async function capturesFor(fixture) {
  const captures = await Promise.all(fixture.captures.map(async spec=>{
    const {raw,source} = await captureFiles(spec)
    const result = {spec,source,raw}
    if (spec.format==='pine-logs') {
      const messages = messagesFromCSV(raw.toString('utf8'))
      checkMetadata(messages,spec)
      result.rows = logRows(messages,fixture.frames)
    }
    return result
  }))
  const daily = new Map(captures.filter(c=>c.spec.version===6 && c.spec.timeframe==='1D')
    .map(c=>[c.spec.symbol,c.rows]))
  for (const capture of captures) {
    const {spec} = capture
    if (!capture.rows) {
      const native = daily.get(spec.symbol)
      const parsed = parseChartExport(capture.raw,spec.columns,{allowExtra:true})
      assert.equal(parsed.length,spec.rows)
      assert.equal(parsed[0].bar.time,spec.first)
      assert.equal(parsed.at(-1).bar.time,spec.last)
      capture.rows = new Map()
      for (const {bar,values} of parsed) {
        const input = native.get(bar.time)?.candle
        const candle = {...bar,closeTime:input?.closeTime}
        if (!sameBar(candle,input)) continue
        assert.equal(values[0],candle.volume)
        const plots = Object.fromEntries(spec.columns.map((name,i)=>[name,values[i]]))
        capture.rows.set(candle.time,{candle,plots,groups:native.get(candle.time).groups})
      }
    } else {
      assert.equal(capture.rows.size,spec.rows)
      const keys = Array.from(capture.rows.keys())
      assert.equal(keys[0],spec.first)
      assert.equal(keys.at(-1),spec.last)
    }
    assert.ok(capture.rows.size)
  }
  return {captures,daily}
}

function ranges(daily,frames) {
  const expected = {}
  for (const frame of frames) {
    const groups = new Map()
    for (const {groups:row} of daily.values()) if (row[frame].time!==null) groups.set(row[frame].time,row[frame])
    expected[frame] = groups
  }
  return expected
}

async function makeFeed(createPineFeed,symbol,items,calendar,cutoff) {
  const code = symbol.split(':').at(-1), market = code==='2330' ? 'twse' : 'tpex'
  const read = async url=>{
    const {pathname,searchParams} = new URL(url,'http://localhost')
    if (pathname==='/instruments/'+code) return {symbol:code,name:code,market,kind:'stock'}
    if (pathname==='/prices/'+code) return {items}
    if (pathname==='/pine-calendar') return {items:calendar.filter(row=>row.date>=searchParams.get('from') && row.date<=searchParams.get('to'))}
    throw Error('Missing read source '+url)
  }
  return createPineFeed(cutoff,read)
}

async function priceInputs(dir,symbol,cutoff,hashes) {
  const file = symbol.split(':').at(-1)+'-days.csv'
  const bytes = await readFile(path.join(dir,file))
  hashes[file] = sha(bytes)
  return bytes.toString('utf8').trimEnd().split(/\r?\n/).slice(1).map(line=>line.split(','))
    .filter(([,date])=>date<=cutoff).map(([,date,open,high,low,close,volume,market])=>
      ({date,open:+open,high:+high,low:+low,close:+close,non_block_volume:volume===''?null:+volume,market}))
}

async function makeInputs(createPineFeed,symbol,rows,frames,calendar,siteDir,hashes) {
  const candles = Array.from(rows.values(),r=>r.candle)
  const first = candles[0].time, end = candles.at(-1).closeTime, cutoff = day(end)
  const market = symbol.startsWith('TPEX:')?'tpex':'twse'
  const items = candles.map(bar=>({date:day(bar.time),...bar,non_block_volume:bar.volume,market}))
  const [native,site] = await Promise.all([makeFeed(createPineFeed,symbol,items,calendar,cutoff),
    priceInputs(siteDir,symbol,cutoff,hashes).then(items=>makeFeed(createPineFeed,symbol,items,calendar,items.at(-1).date))])
  const expected = ranges(rows,frames)
  const chart = {}, datasets = {}
  try {
    for (const [name,feed] of Object.entries({native,site})) {
      chart[name] = await feed.loadRange({symbol,timeframe:'1D'},{})
      datasets[name] = await Promise.all(frames.map(async timeframe=>({symbol,timeframe,
        bars:await feed.loadRange({symbol,timeframe},{})})))
    }
  } finally {
    native.destroy()
    site.destroy()
  }
  return {first,end,expected,chart,datasets}
}

function comparePeriods(input) {
  const summary = {native:{},site:{},siteInputDifferences:{}}
  for (const [name,sources] of Object.entries(input.datasets)) {
    const first = input.chart[name][0].time, end = input.chart[name].at(-1).closeTime
    const byTime = new Map(input.chart[name].map(bar=>[bar.time,bar]))
    for (const {timeframe,bars} of sources) {
      const checks = summary[name][timeframe] = {}
      const distinct = Array.from(input.expected[timeframe].values())
      for (const group of distinct) {
        if (group.time<first || group.closeTime>end) continue
        const candles = input.chart.native.filter(b=>b.time>=group.time && b.closeTime<=group.closeTime)
        if (!candles.length || candles.some(b=>!sameBar(b,byTime.get(b.time)))) {
          const excluded = summary.siteInputDifferences[timeframe] ??= {count:0,examples:[]}
          excluded.count++
          if (excluded.examples.length<4) excluded.examples.push({time:group.time,closeTime:group.closeTime})
          continue
        }
        const actual = bars.find(bar=>bar.time<=candles[0].time && bar.closeTime>=candles[0].closeTime)
        for (const field of candleFields) record(checks,field,group.time,group[field],actual?.[field])
      }
    }
  }
  return summary
}

function comparable(input,group,field) {
  if (field.startsWith('projected')) return true
  if (group.time===null || group.time<input.first || group.closeTime>input.end) return false
  if (field==='known' && (group.known===null || group.known<input.first)) return false
  return true
}

async function replay(page,sample,input,frames,calendars) {
  const {spec,source,rows} = sample
  const isLegacy = spec.version<5
  const bars = isLegacy ? input.chart.native : Array.from(rows.values(),r=>r.candle)
  const plots = isLegacy ? spec.columns : []
  const run = await executeChart(page,source,bars,marketOf(spec),false,plots,input.datasets.native,[],'static',{},[],
    {logs:!isLegacy,reads:true,calendars,replayStartAt})
  const result = {status:run.status,message:run.message,checks:{},projectedCloses:{},excluded:{bounds:0,first:0},
    prepared:run.prepared,reads:run.reads?.length,
    ...(run.status!=='model' && {readTypes:Object.fromEntries(Object.entries(Object.groupBy(run.reads??[],r=>r.join('/')))
      .map(([key,values])=>[key,values.length]))})}
  if (run.status!=='model') return result
  const logs = isLegacy ? undefined : logRows(pineMessages(run.logs,/^TWMP\|/),frames)
  const byPlot = Object.fromEntries(plots.map(title=>[title,new Map(run.plots[title]?.map(p=>[p.time,p.value]))]))
  for (const [time,{groups,plots:values}] of rows) {
    if (time===bars[0].time) { result.excluded.first++; continue }
    for (const frame of frames) {
      const group = groups[frame], prefix = 'MP'+spec.version+'_'+frame+'_'
      const checks = result.checks[frame] ??= {}
      if (isLegacy) {
        for (const [key,want] of Object.entries(values).filter(([name])=>name.startsWith(prefix))) {
          const tag=key.slice(prefix.length), field=tag==='T'&&spec.version>=3?'known':tag
          if (!comparable(input,group,field)) { result.excluded.bounds++; continue }
          record(checks,tag,time,want,byPlot[key].get(time))
        }
      } else {
        for (const field of outputFields) {
          if (!comparable(input,group,field)) { result.excluded.bounds++; continue }
          const actual = logs.get(time)?.groups[frame]?.[field]
          if (field==='projectedClose' && group.projectedClose>input.end) {
            record(result.projectedCloses,frame,time,group.projectedClose,actual)
          } else record(checks,field,time,group[field],actual)
        }
      }
    }
  }
  return result
}

function brief(checks) {
  const items = Object.values(checks).flatMap(frame=>Object.values(frame))
  return totals(items)
}

async function main() {
  const [dist,siteDir,output,selected] = process.argv.slice(2)
  assert.ok(dist && siteDir && output,'Pass a preview directory, site price snapshots and report destination')
  const [raw,calendarBytes,{createPineFeed}] = await Promise.all([readFile(path.join(replayInputs,fixtureName)),
    readFile(path.join(replayInputs,calendarName)),import('../web/src/pine-feed.ts')])
  const fixture = JSON.parse(raw), calendar = JSON.parse(calendarBytes)
  const calendars = Object.groupBy(calendar,row=>row.date.slice(0,4))
  const {captures,daily} = await capturesFor(fixture)
  const samples = selected ? captures.filter(c=>c.spec.id===selected) : captures
  assert.ok(samples.length,'No capture for '+selected)
  const hashes = {}
  const inputs = new Map(await Promise.all(Array.from(daily,async([symbol,rows])=>
    [symbol,await makeInputs(createPineFeed,symbol,rows,fixture.frames,calendar,siteDir,hashes)])))
  const sourcePeriods = Object.fromEntries(Array.from(inputs,([symbol,input])=>[symbol,comparePeriods(input)]))
  for (const [symbol,scope] of Object.entries(sourcePeriods)) console.log(JSON.stringify({symbol,periods:brief(scope.native),site:brief(scope.site)}))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases = []
    for (const capture of samples) {
      const {spec} = capture
      const started = Date.now()
      const result = await replay(page,capture,inputs.get(spec.symbol),fixture.frames,calendars)
      cases.push({id:spec.id,version:spec.version,timeframe:spec.timeframe,rows:capture.rows.size,...result})
      const failures = Object.entries(result.checks).flatMap(([frame,items])=>Object.entries(items)
        .filter(([,check])=>check.differences).map(([k,c])=>[frame,k,c.differences,c.examples[0]]))
      console.log(JSON.stringify({id:spec.id,status:result.status,message:result.message,prepared:result.prepared,reads:result.reads,readTypes:result.readTypes,
        elapsed:Date.now()-started,totals:brief(result.checks),failures:failures.slice(0,5)}))
    }
    const summary = {replay:totals(cases.map(c=>brief(c.checks))),projectedCloses:totals(cases.flatMap(c=>Object.values(c.projectedCloses))),
      computed:totals(Object.values(sourcePeriods).map(s=>brief(s.native))),
      site:totals(Object.values(sourcePeriods).map(s=>brief(s.site)))}
    const report = {runtime_sha256,fixture:fixtureName,fixture_sha256:sha(raw),calendar:calendarName,
      calendar_sha256:sha(calendarBytes),siteHashes:hashes,closures:calendar.filter(c=>c.multi_day_open),sourcePeriods,cases,summary}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(summary))
    if (cases.some(c=>c.status!=='model') || summary.projectedCloses.differences ||
      [summary.replay,summary.computed,summary.site].some(s=>!s.compared || s.differences)) process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
