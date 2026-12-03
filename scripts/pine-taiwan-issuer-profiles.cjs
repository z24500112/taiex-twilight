// Replay both unmodified native scripts using only the archived site's instruments and candles.
const assert = require('node:assert/strict')
const {readFile, writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {record, totals} = require('./pine-taiwan-earnings.cjs')
const {messagesFromCSV, pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart, parseChartExport, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fields = {
  profile: ['tickerid', 'isin', 'description', 'sector', 'industry', 'currency'],
  candles: ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume'],
}
const prefixes = {profile:'TWPROFILE', candles:'TWREFBARS'}

async function capture(ref) {
  const packed = await input(ref.file)
  assert.equal(sha(packed), ref.packed_sha256, ref.file)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw), ref.csv_sha256, ref.file)
  const source = (await input(ref.program)).toString('utf8').replaceAll('\r\n', '\n').trimEnd()
  assert.equal(sha(source), ref.source_sha256, ref.program)
  return {source, raw}
}

function records(lines, prefix, width, count) {
  const days = new Map()
  for (const line of lines) {
    const [tag, date, ...securities] = line.split('~')
    assert.equal(tag, prefix)
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/)
    assert.ok(!days.has(date), date)
    assert.equal(securities.length, count)
    const values = securities.map(row=>row.split('|'))
    assert.ok(values.every(cells=>cells.length===width), date)
    days.set(date, values)
  }
  return days
}

async function issuerHistoryFeed(site, cutoff=site.captured) {
  const {createPineFeed} = await import('../web/src/pine-feed.ts')
  const stocks = new Map(site.instruments.map(stock=>[stock.symbol,stock]))
  return createPineFeed(cutoff, async path=>{
    const {pathname,searchParams} = new URL(path,'http://localhost')
    const [,resource,code] = pathname.split('/')
    if (resource==='realtime' && code==='quotes') return {items:[]}
    const stock = stocks.get(code)
    assert.ok(stock,path)
    if (resource==='instruments') {
      assert.equal(searchParams.get('date'),cutoff)
      const {bars,...listing} = stock
      return listing
    }
    assert.equal(resource,'prices')
    assert.equal(searchParams.get('end'),cutoff)
    assert.equal(searchParams.get('volume_basis'),'twse_non_block')
    return {items:stock.bars.filter(b=>b.date<=cutoff)}
  })
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-issuer-profiles-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const siteBytes = await input(spec.site.file)
  assert.equal(sha(siteBytes), spec.site.sha256)
  const site = JSON.parse(siteBytes)
  assert.equal(site.captured,spec.captured)
  assert.equal(site.through,spec.lastClosedDay)
  const stocks = new Map(site.instruments.map(stock=>[stock.symbol,stock]))
  const feed = await issuerHistoryFeed(site)
  try {
    const load = async symbol=>{
      const cfg = {symbol,timeframe:spec.timeframe,session:spec.session}
      const bars = await feed.loadRange(cfg,{})
      return {...cfg,bars,symbolInfo:await feed.lookupSymbolInfo(symbol)}
    }
    const chart = await load(spec.symbol)
    const contexts = await Promise.all(spec.symbols.map(load))
    for (const context of contexts) {
      const code = context.symbolInfo.ticker, listing = spec.listings.instruments[code]
      const stock = stocks.get(code)
      assert.ok(['listed_on','market','name'].every(key=>stock[key]===listing[key]),code)
      assert.equal(context.symbolInfo.isin,listing.isin,code)
    }
    const feeds = contexts.flatMap(context=>[context,{...context,timeframe:'D'}])
    const chartExport = parseChartExport((await capture(spec.captures.chart)).raw,['TW profile chart close'],{allowExtra:true,includeVolume:false})
    assert.equal(chartExport.length,spec.captures.chart.rows)
    const report = {fixture,fixture_sha256:sha(bytes),site:spec.site,
      profile_source_sha256:sha((await readFile(require.resolve('../web/src/pine-issuer-profiles.ts'),'utf8')).replaceAll('\r\n','\n')),
      asOf:site.captured,first:spec.firstClosedDay,last:site.through,symbols:spec.symbols,cases:{}}
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      // First verify the clock and the full OHLCV series of every requested instrument.
      for (const key of ['candles','profile']) {
        const ref=spec.captures[key], {source,raw}=await capture(ref)
        const names=fields[key], parse=lines=>records(lines,prefixes[key],names.length,spec.symbols.length)
        const expected=parse(messagesFromCSV(raw.toString('utf8')))
        assert.equal(expected.size,ref.rows)
        assert.equal([...expected.keys()][0],spec.firstClosedDay)
        assert.equal([...expected.keys()].at(-1),site.through)
        const title=key==='profile'?'TW profile chart close':'TW reference chart close'
        const run=await executeChart(page,source,chart.bars,chart,false,[title],feeds,[],'static',{},[],{logs:true,fullDiagnostic:true})
        assert.equal(run.status,'model',run.message)
        const actual=parse(pineMessages(run.logs,new RegExp('^'+prefixes[key]+'~')))
        assert.deepEqual([...actual.keys()],[...expected.keys()])
        const symbols={}, chartClose={}
        for (const [date,quotes] of expected) {
          const day=Date.parse(date+'T09:00:00+08:00')
          const exported=chartExport.find(row=>row.bar.time===day)
          const stored=chart.bars.find(bar=>bar.time===day)
          assert.ok(stored && exported && ['open','high','low','close'].every(k=>stored[k]===exported.bar[k]),date)
          const close=run.plots[title].find(point=>point.time===day)?.value
          record(chartClose,'close',date,exported.values[0],close)
          for (const [i,symbol] of spec.symbols.entries()) {
            const checks=symbols[symbol]??={}
            for(const [j,name] of names.entries()) {
              record(checks,name,date,quotes[i][j],actual.get(date)[i][j],(a,b)=>a===b)
            }
          }
        }
        const summary=totals(Object.values(symbols).flatMap(Object.values))
        report.cases[key]={program:ref.program,chartClose,symbols,totals:summary}
        assert.equal(summary.differences,0,JSON.stringify(symbols))
        assert.equal(chartClose.close.differences,0)
      }
    })
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(Object.fromEntries(Object.entries(report.cases).map(([k,row])=>[k,row.totals]))))
  } finally { feed.destroy() }
}
module.exports={issuerHistoryFeed}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
