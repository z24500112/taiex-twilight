// Usage: node --experimental-strip-types scripts/pine-taiwan-ticker-context.cjs <preview> <report> [capture IDs...]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const path = require('node:path')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile = 'pine-tv-taiwan-ticker-context-20261124.json'
const inputsFile = 'pine-site-taiwan-ticker-context-20261124.json.gz'
const calendarFile = 'pine-site-calendar-multiples-20261124.json'
const cutoff = '2026-11-24'
const fields = ['time','closeTime','open','high','low','close','volume']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const day = time => new Date(time+28_800_000).toISOString().slice(0,10)
const encoded = (symbol,options) => '='+JSON.stringify({...options,symbol})
const chartID = spec => spec.chartAdjustment==='dividends' ? encoded(spec.symbol,{adjustment:'dividends'}) : spec.symbol
const codeOf = ticker => ticker.split(':').at(-1)

function candle(text) {
  const cells = text.split(',')
  assert.equal(cells.length,fields.length,text)
  return Object.fromEntries(cells.map((cell,i)=>{
    const value = cell==='NaN' ? null : Number(cell)
    assert.ok(cell && (value===null||Number.isFinite(value)),text)
    return [fields[i],value]
  }))
}

function logRows(messages,names) {
  const rows = new Map()
  for (const message of messages.filter(line=>line.startsWith('TWCTX|'))) {
    const [,main,...contexts] = message.split('|')
    const chart = candle(main)
    assert.ok(!rows.has(chart.time) && chart.closeTime>chart.time)
    assert.equal(contexts.length,names.length)
    rows.set(chart.time,{chart,contexts:Object.fromEntries(names.map((name,i)=>[name,candle(contexts[i])]))})
  }
  return rows
}

async function loadCaptures(fixture) {
  return Promise.all(fixture.captures.map(async spec=>{
    const {source,raw} = await captureFiles(spec)
    let rows
    if (spec.columns) {
      rows = new Map(parseChartExport(raw,spec.columns,{allowExtra:true}).map(({bar,values})=>
        [bar.time,{chart:{...bar,closeTime:bar.time+15_900_000},plots:Object.fromEntries(spec.columns.map((name,i)=>[name,values[i]]))}]))
    } else {
      const messages = messagesFromCSV(raw.toString('utf8'))
      rows = logRows(messages,fixture.names)
      const period = spec.version===5?'D':spec.timeframe
      const expected = ['TWCTXMETA',chartID(spec),period,spec.timezone,spec.session,spec.currency,spec.mintick].join('|')
      assert.deepEqual(messages.filter(line=>line.startsWith('TWCTXMETA|')),[expected],spec.id)
      assert.deepEqual(messages.filter(line=>line.startsWith('TWCTXIDS|')),['TWCTXIDS|'+spec.ids.join('|')],spec.id)
    }
    const times = Array.from(rows.keys())
    assert.deepEqual([rows.size,times[0],times.at(-1)],[spec.rows,spec.first,spec.last],spec.id)
    return {spec,source,rows}
  }))
}

function referenceFeeds(capture,names,contextOf) {
  const {spec,rows} = capture
  const contexts = new Map()
  for (const [i,symbol] of spec.ids.entries()) {
    const history = contexts.get(symbol) ?? new Map()
    for (const {contexts:row} of rows.values()) {
      const bar = row[names[i]]
      if (bar.time===null) continue
      const previous = history.get(bar.time)
      if (previous) assert.deepEqual(previous,bar,spec.id+' '+symbol)
      history.set(bar.time,bar)
    }
    contexts.set(symbol,history)
  }
  return Array.from(contexts,([symbol,history])=>{
    const base = contextOf(symbol).symbol
    const mintick = codeOf(base)==='2330' ? 5 : 0.05
    const symbolInfo = {...marketOf({...spec,symbol:base,mintick}).symbolInfo,tickerid:symbol}
    return {symbol,timeframe:spec.timeframe,symbolInfo,bars:Array.from(history.values()).sort((a,b)=>a.time-b.time)}
  })
}

function legacyFeeds(sample,reference) {
  const {spec} = sample
  const ids = [spec.symbol,...['none','splits','dividends'].map(adjustment=>encoded(spec.symbol,{adjustment}))]
  return ids.map(symbol=>{
    const source = reference.find(feed=>feed.symbol===symbol)
    assert.ok(source,symbol)
    // The legacy evaluator's provider adds an explicit regular-session key.
    if (symbol===spec.symbol) return {...source,bars:source.bars.filter(bar=>bar.time<=spec.last)}
    const {adjustment} = JSON.parse(symbol.slice(1))
    return {...source,symbol:'='+JSON.stringify({symbol:spec.symbol,session:'regular',adjustment}),
      bars:source.bars.filter(bar=>bar.time<=spec.last)}
  })
}

async function replay(page,capture,names,feeds,lane='reference') {
  const {spec,source,rows} = capture
  const market = marketOf(spec)
  market.symbol = chartID(spec)
  market.symbolInfo.tickerid = market.symbol
  const bars = Array.from(rows.values(),row=>row.chart)
  const legacy = !!spec.columns
  const provider = spec.version===5 ? feeds.flatMap(feed=>[feed,{...feed,timeframe:'D'}]) : feeds
  const result = await executeChart(page,source,bars,market,false,spec.columns??[],provider,[],'static',{},[],
    {logs:!legacy,reads:true})
  const report = {lane,status:result.status,reads:result.reads,checks:{},ids:{}}
  if (result.status!=='model') return {...report,message:result.message}
  if (legacy) {
    const plots = Object.fromEntries(spec.columns.map(name=>[name,new Map(result.plots[name].map(p=>[p.time,p.value]))]))
    for (const [time,{plots:expected}] of rows) {
      for (const name of spec.columns) record(report.checks,name,time,expected[name],plots[name].get(time))
    }
  } else {
    const messages = pineMessages(result.logs,/^TWCTX/)
    const actual = logRows(messages,names)
    const ids = messages.find(line=>line.startsWith('TWCTXIDS|'))?.split('|').slice(1)??[]
    const metadata = messages.find(line=>line.startsWith('TWCTXMETA|'))
    const period = spec.version===5?'D':spec.timeframe
    report.metadata = {expected:['TWCTXMETA',chartID(spec),period,spec.timezone,spec.session,spec.currency,spec.mintick].join('|'),actual:metadata??null}
    for (const [i,name] of names.entries()) report.ids[name] = {expected:spec.ids[i],actual:ids[i]??null}
    for (const [time,row] of rows) {
      const found = actual.get(time)
      for (const field of fields) {
        record(report.checks,'chart.'+field,time,row.chart[field],found?.chart[field])
        for (const name of names) record(report.checks,name+'.'+field,time,row.contexts[name][field],found?.contexts[name][field])
      }
    }
  }
  report.totals = totals(Object.values(report.checks))
  return report
}

async function compareSite(createPineFeed,contextOf,spec,reference,input,calendar,splitNotices) {
  if (spec.timeframe==='60') return {reason:'缺少分割前後一年相同的本站分鐘成交序列'}
  const read = async url=>{
    const {pathname,searchParams} = new URL(url,'http://127.0.0.1')
    const code = decodeURIComponent(pathname.split('/').at(-1))
    if (pathname.startsWith('/instruments/')) return {symbol:code,name:code,market:'twse',
      kind:code==='0050'?'etf':'stock',pine_split_history:splitNotices.some(event=>event.symbol==='TWSE:'+code&&event.date<=cutoff)}
    if (pathname.startsWith('/prices/')) return {items:input.prices[code]}
    if (pathname.startsWith('/pine-calendar')) return {items:calendar.filter(row=>
      row.date>=searchParams.get('from') && row.date<=searchParams.get('to'))}
    if (pathname.startsWith('/pine-adjustments/') && ['default','splits'].includes(searchParams.get('mode'))) {
      return {items:splitNotices.filter(event=>event.symbol===code&&event.date>searchParams.get('from')
        && event.date<=searchParams.get('end') && event.published<=searchParams.get('end')).map(event=>
          ({date:event.date,price:event.denominator/event.numerator,volume:event.numerator/event.denominator}))}
    }
    throw Error('No independent site source '+url)
  }
  const feed = createPineFeed(cutoff,read)
  const audit = {}
  try {
    const modeNone = new Map(reference.filter(entry=>contextOf(entry.symbol).adjustment==='none' && contextOf(entry.symbol).chart==='standard')
      .map(entry=>[contextOf(entry.symbol).symbol,new Map(entry.bars.map(bar=>[bar.time,bar]))]))
    for (const {symbol,timeframe,bars} of reference) {
      const ctx = contextOf(symbol)
      if (ctx.chart!=='standard'||ctx.adjustment==='dividends'||ctx.adjustment==='splits'&&codeOf(ctx.symbol)!=='0050') continue
      const raw = modeNone.get(ctx.symbol)
      if (!raw) continue
      const readBars = (id)=>feed.loadRange({symbol:id,timeframe},{})
      const [independent,source,standard] = await Promise.all([readBars(symbol),readBars(encoded(ctx.symbol,{adjustment:'none'})),readBars(ctx.symbol)])
      const site = new Map(independent.map(bar=>[bar.time,bar]))
      const localRaw = new Map(source.map(bar=>[bar.time,bar]))
      const checks = {}, unavailable = []
      for (const expected of bars) {
        // Weekly and monthly context timestamps can include a regular
        // confirmation versus an extended close on that same trading date.
        const native = raw.get(expected.time), sameInput = native && sameBar(native,localRaw.get(expected.time))
        if (!sameInput) {unavailable.push(expected.time);continue}
        for (const field of fields) record(checks,field,expected.time,expected[field],site.get(expected.time)?.[field])
      }
      const splitDate = splitNotices.find(event=>event.symbol==='TWSE:'+codeOf(ctx.symbol))?.date
      const before = site.get(Array.from(raw.keys()).find(time=>day(time)==='2025-06-10'))
      audit[symbol] = {checks,totals:totals(Object.values(checks)),inputsUnmatched:unavailable.length,
        examples:unavailable.slice(0,4),...(splitDate&&before&&{lastBeforeSplit:{date:day(before.time),close:before.close,volume:before.volume}}),
        siteHistory:standard.length}
    }
  } finally {
    feed.destroy()
  }
  return audit
}

function compareCashDividendFormula(capture,input) {
  const {spec,rows} = capture
  if (!spec.ids || spec.timeframe!=='1D') return
  const code = codeOf(spec.symbol)
  const daily = new Map(input.prices[code].map(row=>[row.date,row]))
  const nativeBars = Array.from(rows.values(),row=>row.contexts.noneID)
  const events = input.actions[code].filter(row=>row.dataset==='TaiwanStockDividendResult' && row.date<=cutoff)
    .map(({date,payload})=>{
      const {stock_and_cache_dividend:amount,before_price:siteReference} = payload
      assert.equal(payload.stock_or_cache_dividend,'息')
      assert.ok(amount>=0 && siteReference>amount)
      const nativeReference = nativeBars.findLast(bar=>bar.time!==null&&day(bar.time)<date)?.close??null
      return {date,amount,siteReference,nativeReference}
    })
  const checks = {}, matchedInputs = {}
  const differentInputs = events.filter(e=>e.siteReference!==e.nativeReference)
  const coefficient = (amount,price) => Math.round((1-amount/price)*1e8)/1e8
  let maxDifference = 0
  for (const [time,{contexts}] of rows) {
    const date = day(time), raw = daily.get(date)
    const {noneID,splitID,divID} = contexts
    if (!raw || ['open','high','low','close'].some(field=>raw[field]!==noneID[field]) || raw.non_block_volume!==noneID.volume) continue
    let ratio = 1
    for (const {date:effective,amount,siteReference} of events) {
      if (effective<=date) continue
      ratio *= coefficient(amount,siteReference)
    }
    const exactEventInputs = differentInputs.every(event=>event.date<=date)
    for (const field of ['open','high','low','close']) {
      const actual = splitID[field]*ratio
      record(checks,field,time,divID[field],actual)
      if(exactEventInputs)record(matchedInputs,field,time,divID[field],actual)
      maxDifference = Math.max(maxDifference,Math.abs(actual-divID[field]))
    }
  }
  return {siteActions:events.length,checks,maxDifference,inputDifferences:differentInputs,
    totals:totals(Object.values(checks)),sameInputTotals:totals(Object.values(matchedInputs))}
}

async function main() {
  const [dist,output,...select] = process.argv.slice(2)
  assert.ok(dist&&output,'Pass the Pine preview and report destination')
  const [raw,priceInputs,calendarBytes,splitBytes,{createPineFeed},{pineTickerContext}] = await Promise.all([
    ...[fixtureFile,inputsFile,calendarFile].map(file=>readFile(path.join(replayInputs,file))),
    readFile('internal/httpapi/pine_split_notices.json'),import('../web/src/pine-feed.ts'),import('../web/src/pine-tickers.ts'),
  ])
  const fixture = JSON.parse(raw), input = JSON.parse(gunzipSync(priceInputs)), calendar = JSON.parse(calendarBytes)
  const samples = await loadCaptures(fixture)
  const reference = new Map(samples.filter(s=>s.spec.ids).map(sample=>
    [sample.spec.id,referenceFeeds(sample,fixture.names,pineTickerContext)]))
  const report = {reference_sha256:sha(raw),site_prices_sha256:sha(priceInputs),site_calendar_sha256:sha(calendarBytes),
    split_notices_sha256:sha(splitBytes),cutoff,captures:[]}
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256 = hash
    for (const sample of samples) {
      const {spec} = sample
      if (select.length&&!select.includes(spec.id))continue
      const feeds = reference.get(spec.id)??legacyFeeds(sample,reference.get('0050-day-v6'))
      const browser = await replay(page,sample,fixture.names,feeds)
      const site = spec.ids ? await compareSite(createPineFeed,pineTickerContext,spec,feeds,input,calendar,JSON.parse(splitBytes)) : null
      const cashDividendFormula = compareCashDividendFormula(sample,input)
      report.captures.push({id:spec.id,rows:spec.rows,browser,site,cashDividendFormula})
      console.log(spec.id,browser.status,JSON.stringify(browser.totals??browser.message))
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
    }
  })
}

if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
