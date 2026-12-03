// Usage: node --experimental-strip-types scripts/pine-taiwan-replay.cjs <preview-dist> <site-inputs> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV, pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const stem = 'pine-tv-taiwan-session-20261124'
const cutoff = '2026-11-23'
const intraday = ['1','5','10','15','30','60']
const higher = ['1D','1W','1M']
const priceFields = ['open','high','low','close','volume']
const fields = ['time','closeTime',...priceFields,'dailyClose','weeklyClose','monthlyClose',
  'requestDailyOpen','requestDailyClose','requestWeeklyOpen','requestWeeklyClose','requestMonthlyOpen','requestMonthlyClose']
const hash = data => createHash('sha256').update(data).digest('hex')

function parseClockMessages(messages) {
  const rows = new Map()
  for (const message of messages) {
    const cells = message.split('|')
    if (cells[0] !== 'TWCLK') continue
    assert.equal(cells.length, 19)
    const values = Object.fromEntries(fields.map((field, i) => {
      const cell = cells[i+1]
      const value = cell === 'NaN' || cell === 'na' ? null : Number(cell)
      assert.ok(value === null || Number.isFinite(value), cell)
      return [field, value]
    }))
    assert.ok(!rows.has(values.time), message)
    rows.set(values.time, {...values, realtime:cells[17] === 'true', confirmed:cells[18] === 'true'})
  }
  return rows
}

async function readInput(dir, file, evidence) {
  const raw = await readFile(path.join(dir, file))
  evidence[file] = hash(raw)
  return file.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
}

function csv(text) {
  return text.trimEnd().split(/\r?\n/).slice(1).map(line => line.split(','))
}

function difference(stats, field, time, expected, actual) {
  const item = stats[field] ??= {compared:0, differences:0}
  item.compared++
  if (actual === expected) return
  item.differences++
  item.first ??= {time,expected,actual:actual ?? null}
}

async function siteFeed(dir, source, dataHashes, createPineFeed) {
  return siteFeedFromInputs(file=>readInput(dir,file,dataHashes),source,createPineFeed)
}

async function siteFeedFromInputs(readSource, source, createPineFeed, analysisDate=cutoff) {
  const {symbol} = source
  const code = symbol.split(':').at(-1), market = code === '6488' ? 'tpex' : 'twse'
  const calendar = csv(await readSource('calendar.csv')).map(([date,open]) => ({date,
    open:open === 't' || open === 'f' ? open === 't' : null}))
  const days = csv(await readSource(code+'-days.csv')).map(([,date,open,high,low,close,volume,venue]) => ({date,
    open:Number(open),high:Number(high),low:Number(low),close:Number(close),non_block_volume:volume===''?null:Number(volume),market:venue}))
  let minutes
  const minuteData = () => minutes ??= readSource('minute-candles.json').then(JSON.parse)
  const read = async url => {
    const {pathname,searchParams} = new URL(url,'http://localhost')
    if (pathname.startsWith('/instruments/')) return {symbol:code,market,kind:'stock',name:code}
    if (pathname.startsWith('/prices/')) return {items:days.filter(row => row.date <= searchParams.get('end'))}
    if (pathname === '/pine-calendar') return {items:calendar.filter(row => row.date >= searchParams.get('from') && row.date <= searchParams.get('to'))}
    if (pathname.endsWith('/date')) return {date:null}
    if (pathname === '/realtime/candles/'+code) {
      assert.equal(searchParams.get('include_closing_auction'),'false')
      const candles=await minuteData()
      return {items:candles[code][searchParams.get('interval')].filter(row=>row.date <= searchParams.get('date'))}
    }
    throw Error('Missing replay resource '+url)
  }
  const feed = createPineFeed(analysisDate,read)
  const calendars = Object.groupBy(calendar,b=>b.date.slice(0,4))
  return {feed,calendars,baselineMinutes:async timeframe=>(await minuteData())[code+':baseline'][timeframe]??[]}
}

async function replay(page, capture, source, dir, dataHashes, createPineFeed) {
  const {symbol,timeframe,file} = capture
  const raw = gunzipSync(await readFile(path.join(replayInputs,file)))
  assert.equal(hash(raw),capture.csv_sha256,file)
  const rawRows = parseClockMessages(messagesFromCSV(raw.toString('utf8')))
  assert.equal(rawRows.size,capture.bars,file)
  const {feed,calendars,baselineMinutes} = await siteFeed(dir,capture,dataHashes,createPineFeed)
  try {
    const config = {symbol,timeframe}
    const [bars,info,...feeds] = await Promise.all([
      feed.load({...config,bars:325}),feed.lookupSymbolInfo(symbol),
      ...higher.map(async frame=>({symbol,timeframe:frame,bars:await feed.loadRange({symbol,timeframe:frame},{})})),
    ])
    const minuteBaseline = intraday.includes(timeframe)?await baselineMinutes(timeframe):[]
    const base = new Map(minuteBaseline.filter(b=>b.session==='regular').map(b=>[Date.parse(b.start),b]))
    const inputComparison = {}, localClocks = {}, earlierClock = {}, rows = new Map(), inputDifferences = []
    const omittedBefore = bars[0]?.time ?? Infinity
    const ignored = {beforeSiteHistory:0, afterCutoff:0, sourceBarsMissing:0, unconfirmed:0, differentOHLCV:0}
    const siteBars = new Map(bars.map(bar=>[bar.time,bar]))
    for (const [time,reference] of rawRows) {
      if (time > Date.parse(cutoff+'T23:59:59+08:00')) {ignored.afterCutoff++;continue}
      if (!reference.confirmed || reference.realtime) {ignored.unconfirmed++;continue}
      if (time < omittedBefore) {ignored.beforeSiteHistory++;continue}
      const bar = siteBars.get(time)
      if (!bar) {ignored.sourceBarsMissing++;continue}
      difference(localClocks,'closeTime',time,reference.closeTime,bar.closeTime)
      if (intraday.includes(timeframe)) {
        difference(earlierClock,'closeTime',time,reference.closeTime,Date.parse(base.get(time)?.end) || null)
      } else {
        difference(earlierClock,'closeTime',time,reference.closeTime,bar.closeTime+300000)
      }
      const prices = {}
      for (const field of priceFields) {
        const actual=Number.isFinite(bar[field]) ? bar[field] : null, expected=reference[field]
        difference(inputComparison,field,time,expected,actual)
        if (actual !== expected) prices[field] = {expected,actual}
      }
      if (Object.keys(prices).length) {
        inputDifferences.push({time,prices})
        ignored.differentOHLCV++
        continue
      }
      rows.set(time,reference)
    }
    const run = await executeChart(page,source,bars,{...config,symbolInfo:info},false,[],feeds,[],'static',{},[],
      {logs:true,reads:true,calendars})
    const output = parseClockMessages(pineMessages(run.logs,/^TWCLK\|/))
    const runtime = {}
    if (run.status==='model') {
      for (const [time,reference] of rows) {
        for (const field of fields) difference(runtime,field,time,reference[field],output.get(time)?.[field])
      }
    }
    return {...capture, ignored, comparableBars:rows.size,inputComparison,inputDifferences,localClocks,earlierClock,
      runtime,status:run.status,message:run.message,replayRows:output.size,reads:run.reads}
  } finally {feed.destroy()}
}

async function main() {
  const [dist,dir,output] = process.argv.slice(2)
  assert.ok(dist && dir && output,'Pass a preview build, site inputs and report path')
  const {createPineFeed} = await import('../web/src/pine-feed.ts')
  const manifest = await readFile(path.join(replayInputs,stem+'.json'),'utf8')
  const fixture = JSON.parse(manifest)
  const source = (await readFile(path.join(replayInputs,fixture.pineFile),'utf8')).replaceAll('\r\n','\n').trimEnd()
  assert.equal(hash(source),fixture.source_sha256)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const dataHashes = {}, captures = []
    for (const capture of fixture.captures) {
      const result = await replay(page,capture,source,dir,dataHashes,createPineFeed)
      captures.push(result)
      console.log(JSON.stringify({symbol:result.symbol,timeframe:result.timeframe,status:result.status,message:result.message,
        comparableBars:result.comparableBars,clock:result.localClocks.closeTime,earlier:result.earlierClock.closeTime,
        inputs:Object.fromEntries(Object.entries(result.inputComparison).filter(([,r])=>r.differences).map(([k,r])=>[k,r.differences])),
        runtime:Object.fromEntries(Object.entries(result.runtime).filter(([,r])=>r.differences).map(([k,r])=>[k,r.differences]))}))
    }
    const sum = (items, key) => items.reduce((n, item) => n+(item?.[key] ?? 0),0)
    const clocks = captures.map(row=>row.localClocks.closeTime)
    const runtime = captures.flatMap(row=>Object.values(row.runtime))
    const summary = {
      captures:captures.length, nativeBars:sum(captures,'bars'), comparedCloses:sum(clocks,'compared'),
      previousCloseDifferences:sum(captures.map(row=>row.earlierClock.closeTime),'differences'),
      closeDifferences:sum(clocks,'differences'), matchedOHLCV:sum(captures,'comparableBars'),
      differentOHLCV:sum(captures.map(row=>row.ignored),'differentOHLCV'),
      runtimeComparisons:sum(runtime,'compared'),runtimeDifferences:sum(runtime,'differences'),
    }
    const report = {runtime_sha256,cutoff,manifest:stem+'.json',manifest_sha256:hash(manifest),dataHashes,captures,
      calendarSource:'Site observed trading calendar and saved exchange schedule',summary}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(summary))
    if (summary.closeDifferences || summary.runtimeDifferences || captures.some(c=>c.status!=='model' || !c.comparableBars))
      process.exitCode=1
  })
}

if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={siteFeed,siteFeedFromInputs}
