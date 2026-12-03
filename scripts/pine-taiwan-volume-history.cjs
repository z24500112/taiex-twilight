// node --experimental-strip-types scripts/pine-taiwan-volume-history.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {marketOf, record, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {readCaptures, openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')
const {readReference} = require('./pine-taiwan-peer-prices.cjs')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')

const fixtureName = 'pine-tv-taiwan-volume-history-20261126.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const index = bars => ({bars, positions:new Map(bars.map((bar,i) => [bar.time,i]))})
// TradingView exported all six programs at their declared precision of ten decimal places.
const equalExport = (actual,expected) => actual === expected ||
  Number.isFinite(actual) && Number.isFinite(expected) && Number(actual.toFixed(10)) === expected

async function readOutput(fixture, spec) {
  const columns = spec.versions.flatMap(version => fixture.programs[version].columns)
  const rows = await capture({...spec, columns})
  return {columns, rows}
}

async function compareRepeat(fixture, spec, main) {
  const alternate = await readOutput(fixture, spec)
  const positions = alternate.columns.map(column => main.columns.indexOf(column))
  assert.ok(positions.every(i => i >= 0))
  const primary = new Map(main.rows.map(row => [row.bar.time,row]))
  const audit = {file:spec.file, overlap:0, differentQuotes:0, compared:0, differences:0, examples:[]}
  for (const row of alternate.rows) {
    const previous = primary.get(row.bar.time)
    if (!previous) continue
    audit.overlap++
    if (!sameOHLC(row.bar,previous.bar)) audit.differentQuotes++
    for (const [i,position] of positions.entries()) {
      audit.compared++
      if (row.values[i] === previous.values[position]) continue
      audit.differences++
      if (audit.examples.length < 6) audit.examples.push({time:row.bar.time, column:alternate.columns[i],
        primary:previous.values[position], repeat:row.values[i]})
    }
  }
  return audit
}

function inputAudit(native, site) {
  const audit = {matched:0, absent:0, forming:0, different:0, fields:{}, examples:[]}
  for (const bar of native.bars) {
    const other = site.bars[site.positions.get(bar.time)]
    if (!other) { audit.absent++; continue }
    if (other.forming) { audit.forming++; continue }
    const changed = fields.filter(key => bar[key] !== other[key])
    if (!changed.length) { audit.matched++; continue }
    audit.different++
    for (const key of changed) audit.fields[key] = (audit.fields[key] ?? 0) + 1
    if (audit.examples.length < 6) audit.examples.push({time:bar.time, fields:changed,
      native:changed.map(key => bar[key]), site:changed.map(key => other[key])})
  }
  return audit
}

async function peerFeeds(fixture, feed, cutoff) {
  const reference = await readReference(fixture.peerInputs)
  const {native} = await readCaptures(reference)
  const markets = {}, feeds = {native:[], site:[]}, audit = {}
  const symbol = fixture.peer, symbolInfo = await feed.lookupSymbolInfo(symbol)
  for (const period of ['D','W']) {
    const timeframe = '1' + period
    const [quotes, site] = await Promise.all([capture(fixture.peerClocks[timeframe]),
      feed.loadRange({symbol,timeframe,session:fixture.session},{})])
    const older = native.get(symbol + '/' + timeframe)
    const bars = quotes.map(({bar,values:[closeTime,volume]}) => ({...bar,closeTime,volume}))
      .filter(bar => bar.closeTime <= cutoff)
    markets[period] = {native:index(bars), site:index(site), first:bars[0].time, last:bars.at(-1).closeTime}
    const prior = Array.from(older.rows.values(), item => item.candle)
    audit[period] = {site:inputAudit(markets[period].native,markets[period].site),
      earlierExport:inputAudit(markets[period].native,index(prior))}
    for (const alias of [period,timeframe]) {
      feeds.native.push({symbol,timeframe:alias,bars,symbolInfo:older.market.symbolInfo})
      feeds.site.push({symbol,timeframe:alias,bars:site,symbolInfo})
    }
  }
  return {markets,feeds,audit}
}

async function loadRevision(fixture, prices, cutoff) {
  const packed = await input(fixture.siteRevision.file)
  assert.equal(sha(packed),fixture.siteRevision.packed_sha256)
  const updated = JSON.parse(gunzipSync(packed))
  assert.equal(updated.cutoff,fixture.cutoff)
  assert.equal(updated.symbol,'TWSE:2330')
  const original = prices['2330']
  const etf = await readReference(fixture.peerRevision)
  assert.equal(etf.symbol,'TWSE:00662')
  assert.deepEqual(etf.prices.map(p => p.date),[fixture.cutoff])
  assert.equal(etf.cutoff,fixture.cutoff)
  assert.deepEqual(updated.prices.map(p => p.date),original.map(p => p.date))
  const changes = []
  for (const [i,prior] of original.entries()) {
    const row = updated.prices[i]
    for (const key of Object.keys(prior)) {
      if (row[key] !== prior[key]) changes.push({symbol:updated.symbol,date:prior.date,field:key,previous:prior[key],current:row[key]})
    }
  }
  // Only the last daily bar changed. November and its last captured week are still open at the cutoff.
  const etfPrices = prices['00662'].map(prior => {
    if (prior.date !== fixture.cutoff) return prior
    const row = etf.prices[0]
    for (const key of Object.keys(prior)) {
      if (row[key] !== prior[key]) changes.push({symbol:etf.symbol,date:prior.date,field:key,previous:prior[key],current:row[key]})
    }
    return row
  })
  assert.deepEqual(changes.map(c => [c.symbol,c.date,c.field]),
    [updated.symbol,etf.symbol].map(symbol => [symbol,fixture.cutoff,'non_block_volume']))
  const {feed} = await openHaltReplayFeed(fixture,{stockPrices:updated.prices,etfPrices})
  try {
    const [bars,peer] = await Promise.all([feed.loadRange({symbol:fixture.symbol,timeframe:'1D',session:fixture.session},{}),
      peerFeeds(fixture,feed,cutoff)])
    return {market:index(bars),peer,details:{stock:fixture.siteRevision,etf:fixture.peerRevision,
      observed:{stock:updated.observed,etf:etf.observed},changes,minute:updated.minute,cases:[]}}
  } finally { feed.destroy() }
}

// Compare consecutive bars in each input array. Matching the endpoint alone can hide a missing session.
function historyReason(market, time, depth, onSite) {
  const n = market.native.positions.get(time), s = market.site.positions.get(time)
  if (n === undefined || n < depth) return 'native history unavailable'
  if (!onSite) return
  if (s === undefined || s < depth) return 'site history unavailable'
  for (let back = 0; back <= depth; back++) {
    const other = market.site.bars[s-back]
    if (other.forming) return 'forming site bar'
    if (!sameBar(market.native.bars[n-back],other)) return back ? 'different preceding site bar' : 'different site bar'
  }
}

function compare(run, lane, columns, output, chart, peers, cutoff) {
  const result = {status:run.status, checks:{}, excluded:{}, excludedByColumn:{}}
  if (run.status !== 'model') return {...result,message:run.message}
  const positions = new Map(output.columns.map((name,i) => [name,i]))
  for (const name of columns) {
    const [version,period,field] = name.split('_')
    const depth = field.endsWith('2') ? 2 : field.endsWith('1') || ['delta','ratio','rise'].includes(field) ? 1 : 0
    const valueColumn = positions.get(name)
    const clockColumns = Array.from({length:depth+1}, (_,i) => positions.get([version,period,'time'+i].join('_')))
    const points = new Map(run.plots[name]?.map(point => [point.time, point.value]))
    const onSite = lane === 'site'
    for (const {bar,values} of output.rows) {
      const main = chart.native.bars[chart.native.positions.get(bar.time)]
      let reason = main.closeTime > cutoff ? 'after analysis cutoff' : historyReason(chart,bar.time,period === 'C' ? depth : 0,onSite)
      if (!reason && period !== 'C') {
        const peer = peers[period], time = values[clockColumns[0]]
        if (main.time < peer.first || main.closeTime > peer.last) reason = 'outside peer input export'
        else {
          reason = historyReason(peer,time,depth,onSite)
          if (!reason) {
            const position = peer.native.positions.get(time)
            // Each requested input timestamp was exported by the unmodified native script.
            if (clockColumns.some((col,i) => peer.native.bars[position-i].time !== values[col]))
              reason = 'native peer history differs from its direct export'
          }
        }
      }
      if (reason) {
        result.excluded[reason] = (result.excluded[reason] ?? 0) + 1
        const exclusions = result.excludedByColumn[name] ??= {}
        exclusions[reason] = (exclusions[reason] ?? 0) + 1
        continue
      }
      assert.ok(points.has(bar.time),'Missing output point ' + name + ' ' + bar.time)
      record(result.checks,name,bar.time,values[valueColumn],points.get(bar.time),equalExport)
    }
  }
  result.totals = totals(Object.values(result.checks))
  return result
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const bytes = await input(fixtureName), fixture = JSON.parse(bytes)
  const cutoff = Date.parse(fixture.cutoff + 'T23:59:59.999+08:00')
  const sources = {}
  for (const [version,program] of Object.entries(fixture.programs)) {
    const code = await input(program.file)
    assert.equal(sha(code),program.sha256)
    sources[version] = code.toString('utf8')
  }
  const {feed,hashes,prices} = await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const {markets,feeds,audit} = await peerFeeds(fixture,feed,cutoff)
    const revision = await loadRevision(fixture,prices,cutoff)
    const reference = await readReference(fixture.chartInputs)
    const report = {fixture:fixtureName,fixture_sha256:sha(bytes),cutoff:fixture.cutoff,site_sha256:hashes,
      plotPrecision:10,peerInputs:audit, chartInputs:{}, revision:revision.details, repeats:[], cases:[]}
    await withPineBrowser(preview, async (page,runtime) => {
      report.runtime_sha256 = runtime
      for (const spec of fixture.captures) {
        const {timeframe} = spec, market = marketOf({...fixture,timeframe})
        const [output,earlier,site,symbolInfo] = await Promise.all([readOutput(fixture,spec),
          capture(reference.captures.find(c => c.timeframe === timeframe).clock),
          feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{}),feed.lookupSymbolInfo(fixture.symbol)])
        const volumeColumn = output.columns.indexOf('VQ6_C_volume0'), endColumn = output.columns.indexOf('VQ6_C_end')
        const bars = output.rows.map(({bar,values}) => {
          const volume = values[volumeColumn], closeTime = values[endColumn]
          assert.ok(Number.isSafeInteger(closeTime) && closeTime > bar.time && Number.isFinite(volume))
          return {...bar,volume,closeTime}
        })
        const chart = {native:index(bars), site:index(site)}
        const closed = index(bars.filter(bar => bar.closeTime <= cutoff))
        report.chartInputs[timeframe] = {site:inputAudit(closed,chart.site),
          earlierExport:inputAudit(closed,index(earlier.map(({bar,values:[closeTime,volume]}) => ({...bar,closeTime,volume}))))}
        for (const repeat of fixture.repeats.filter(c => c.timeframe === timeframe))
          report.repeats.push(await compareRepeat(fixture,repeat,output))
        const replayBars = {native:closed.bars,site:site.filter(bar => bar.time >= bars[0].time && bar.closeTime <= cutoff)}
        for (const [v,program] of Object.entries(fixture.programs)) {
          const sample = {version:Number(v),timeframe}
          for (const lane of ['native','site']) {
            const run = await executeChart(page,sources[v],replayBars[lane],lane === 'site' ? {...market,symbolInfo} : market,
              false,program.columns,feeds[lane],[],'static',{},[],{fullDiagnostic:true})
            sample[lane] = compare(run,lane,program.columns,output,chart,markets,cutoff)
          }
          if (timeframe === '1D') {
            const last = closed.bars.at(-1)
            assert.equal(new Date(last.time).toISOString().slice(0,10),fixture.cutoff)
            assert.ok(sameBar(last,revision.market.bars[revision.market.positions.get(last.time)]))
            const revisedBars = revision.market.bars.filter(b => b.time >= bars[0].time && b.closeTime <= cutoff)
            const run = await executeChart(page,sources[v],revisedBars,{...market,symbolInfo},false,program.columns,
              revision.peer.feeds.site,[],'static',{},[],{fullDiagnostic:true})
            const changed = {...output,rows:output.rows.filter(r => r.bar.time === last.time)}
            const result = compare(run,'site',program.columns,changed,{native:chart.native,site:revision.market},revision.peer.markets,cutoff)
            report.revision.cases.push({version:Number(v),timeframe,time:last.time,...result})
          }
          report.cases.push(sample)
          console.log(v,timeframe,JSON.stringify([sample.native.totals ?? sample.native.message,sample.site.totals ?? sample.site.message]))
        }
      }
    })
    report.summary = Object.fromEntries(['native','site'].map(lane => [lane,{
      models:report.cases.filter(c => c[lane].status === 'model').length,
      ...totals(report.cases.flatMap(c => Object.values(c[lane].checks)))
    }]))
    report.revision.summary = totals(report.revision.cases.flatMap(c => Object.values(c.checks)))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
    const missingColumns = report.cases.some(c => ['native','site'].some(lane =>
      fixture.programs[c.version].columns.some(name => !(c[lane].checks[name]?.compared > 0))))
    if (Object.values(report.summary).some(s => s.differences || s.models !== report.cases.length) || missingColumns ||
      report.revision.cases.some(c => c.status !== 'model' || !c.checks['VQ'+c.version+'_D_volume0']?.compared) ||
      report.revision.summary.differences || report.repeats.some(r => !r.overlap || r.differentQuotes || r.differences)) process.exitCode = 1
  } finally { feed.destroy() }
}

module.exports = {index,readOutput,compareRepeat,inputAudit,peerFeeds,equalExport}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
