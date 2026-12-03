const assert = require('node:assert/strict')
const {readFile,readdir,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input,sha,verified} = require('./pine-taiwan-market.cjs')
const {withPineBrowser} = require('./pine-test-browser.cjs')
const {readCapture,includeLookback,controlInputs,replayRegularMinutes} = require('./pine-taiwan-regular-minutes.cjs')

const fixture = 'pine-site-taiwan-trade-minutes-20261203-exchange.json'
const columns = ['time','time_close','open','high','low','close','volume','time[1]','volume[1]','time[3]',
  'ta.change(volume)','ta.mom(close,3)','ta.roc(close,3)','ta.sma(volume,3)']

// TradingView can revise historical intrabars. Compare by timestamp first so
// a newly reported minute does not masquerade as dozens of price revisions.
function nativeRevisions(before, after) {
  const result = {hosts:[],groups:[],added:[],removed:[],changed:[],shared:0,priceOrVolumeChanges:0}
  for (const h of after.hosts.values()) {
    const previous = before.hosts.get(h.bar.time)
    assert.ok(previous)
    if (before.lines[previous.i] !== after.lines[h.i]) result.hosts.push({before:before.lines[previous.i],after:after.lines[h.i]})
  }
  assert.equal(before.hosts.size,after.hosts.size)
  for (const [key,group] of after.groups) {
    const old = before.groups.get(key)
    assert.ok(old)
    const rows = new Map(old.rows.map((row,ordinal) => [row.bar.time,{row,ordinal}]))
    if (group.count !== old.count) result.groups.push({key,before:old.count,after:group.count})
    for (const [ordinal,row] of group.rows.entries()) {
      const prior = rows.get(row.bar.time), line = after.lines[row.i]
      if (!prior) { result.added.push({key,ordinal,line}); continue }
      rows.delete(row.bar.time)
      result.shared++
      const earlier = before.lines[prior.row.i]
      if (earlier === line) continue
      const left = earlier.split('|').slice(4), right = line.split('|').slice(4)
      assert.equal(right.length,columns.length)
      const changes = columns.flatMap((column,i) => left[i] === right[i] ? [] : [{column,before:left[i],after:right[i]}])
      if (columns.slice(0,7).some(c => changes.some(change => change.column === c))) result.priceOrVolumeChanges++
      result.changed.push({key,time:row.bar.time,beforeOrdinal:prior.ordinal,afterOrdinal:ordinal,changes})
    }
    for (const {row,ordinal} of rows.values()) result.removed.push({key,ordinal,line:before.lines[row.i]})
  }
  return result
}

async function loadAPI(ref, inputHash) {
  const raw = gunzipSync(await verified(ref))
  assert.equal(sha(raw),ref.response_sha256)
  const api = JSON.parse(raw)
  assert.equal(api.input_sha256,inputHash)
  return api
}

function changedCandles(without, verifiedAPI) {
  const result = []
  assert.deepEqual(Object.keys(without.responses),Object.keys(verifiedAPI.responses))
  for (const [url,payload] of Object.entries(verifiedAPI.responses)) {
    const previous = without.responses[url]
    if (!url.startsWith('/realtime/candles/')) { assert.deepEqual(previous,payload); continue }
    assert.equal(previous.items.length,payload.items.length)
    const changes = []
    for (const [i,b] of payload.items.entries()) {
      const {missing,gap_before,...bar} = b, {missing:wasMissing,gap_before:hadGap,...old} = previous.items[i]
      assert.deepEqual(bar,old)
      if (missing === wasMissing && gap_before === hadGap) continue
      assert.ok(b.source === 'official' && b.session === 'regular' && !(missing && !wasMissing) && !(gap_before && !hadGap))
      changes.push({start:b.start,missing:wasMissing && !missing,gapBefore:hadGap && !gap_before})
    }
    result.push({url,bars:payload.items.length,changes})
  }
  return result
}

function dailyVolumeChanges(original, current, facts) {
  const changed = []
  assert.deepEqual(Object.keys(original.responses),Object.keys(current.responses))
  for (const [route,payload] of Object.entries(current.responses)) {
    const prior = original.responses[route]
    if (!route.startsWith('/prices/')) { assert.deepEqual(prior,payload); continue }
    const symbol = route.split('/')[2].split('?')[0]
    const rows = prior.items
    assert.equal(rows.length,payload.items.length)
    for (const [i,b] of payload.items.entries()) {
      const {non_block_volume:after,volume_basis:basis,...raw} = b
      const {non_block_volume:before,volume_basis:oldBasis,...previous} = rows[i]
      assert.deepEqual(previous,raw)
      if (before === after && basis === oldBasis) continue
      const exchange = facts[symbol].find(r => r.date === b.date && r.market === b.market)
      assert.equal(b.date,current.cutoff)
      assert.ok(exchange && before === null && oldBasis === 'unverified' && basis === b.market+'_non_block')
      assert.equal(exchange.total,b.volume)
      assert.equal(after,exchange.total-exchange.single-exchange.basket)
      changed.push({symbol,...exchange,before,after})
    }
  }
  return changed
}

async function siteInputs(api,spec) {
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const feed = createPineFeed(api.cutoff,async route => {
    assert.ok(Object.hasOwn(api.responses,route),'Uncaptured site request '+route)
    return api.responses[route]
  })
  async function market(symbol,timeframe) {
    const config = {symbol,timeframe,session:spec.session}
    const bars = await feed.loadRange(config,{})
    return {...config,bars,symbolInfo:await feed.lookupSymbolInfo(symbol)}
  }
  try {
    const feeds = await Promise.all(spec.symbols.flatMap(s => spec.frames.map(tf => market(s,tf))))
    const hosts = new Map(await Promise.all([...new Set(spec.captures.map(c => c.symbol))].map(async s => [s,await market(s,spec.timeframe)])))
    const calendar = api.responses['/pine-calendar?from=2026-01-01&to=2026-12-31'].items
    return {feeds,hosts,calendars:Object.groupBy(calendar,r => r.date.slice(0,4))}
  } finally { feed.destroy() }
}

async function main() {
  const [dist,file] = process.argv.slice(2)
  assert.ok(dist && file,'Usage: pine-taiwan-minute-evidence.cjs DIST REPORT')
  const raw = await input(fixture), exchange = JSON.parse(raw)
  const manifest = JSON.parse(await verified(exchange.base))
  const spec = JSON.parse(await verified(manifest.native))
  assert.equal(spec.through,manifest.cutoff)
  const source = Object.fromEntries(await Promise.all(Object.entries(spec.sources).map(async ([k,ref]) => [k,(await verified(ref)).toString('utf8')])))
  const rawInput = await verified(manifest.inputs)
  const [beforeAPI,afterAPI,beforeExchange,priorAPI] = await Promise.all(
    [exchange.api['without-evidence'],exchange.api.verified,manifest.api.verified,exchange.previousMinuteAPI.verified].map(ref => loadAPI(ref,sha(rawInput))))
  const previous = JSON.parse(await verified(exchange.previousExchange))
  assert.deepEqual(previous.api,exchange.previousMinuteAPI)
  assert.deepEqual(afterAPI.verifiedUntil,priorAPI.verifiedUntil)
  const changedSampled=[]
  for(const [url,payload] of Object.entries(priorAPI.responses)){
    const latest=afterAPI.responses[url]
    if(!url.startsWith('/realtime/candles/0050?')){assert.deepEqual(latest,payload);continue}
    const byTime=new Map(latest.items.map(b=>[b.start,b]))
    const changes=payload.items.filter(b=>JSON.stringify(b)!==JSON.stringify(byTime.get(b.start)))
    assert.ok(changes.every(b=>b.source==='sampled'))
    changedSampled.push({url,changes:changes.map(b=>({before:b,after:byTime.get(b.start)??null}))})
  }
  const blockDays = JSON.parse(gunzipSync(await verified(exchange.exchangeDays)))
  const beforeReport = JSON.parse(gunzipSync(await verified(exchange.beforeReport)))
  assert.deepEqual(beforeReport.inputs,manifest.inputs)
  assert.equal(beforeReport.fixture_sha256,exchange.base.sha256)
  const old = JSON.parse(await verified(spec.previous))
  assert.deepEqual(old.source,spec.sources.original)
  const capture = ref => readCapture(ref,{...spec,dates:spec.dates[ref.source]})
  const original = spec.captures.find(r => r.source === 'original')
  const prior = old.captures.find(r => r.symbol === original.symbol)
  const history = await capture(spec.lookback)
  const backend = await Promise.all(['internal/httpapi/datasets.go','internal/realtime/model.go',
    'internal/store/migrations/025_recovery_evidence.sql','internal/store/migrations/032_historical_minute_ticks.sql',
    'internal/store/migrations/046_stock_minute_volume_evidence.sql'].map(async name => ({
      file:name,sha256_lf:sha((await readFile(path.resolve(__dirname,'../../..',name),'utf8')).replaceAll('\r\n','\n'))})))
  const report = {fixture,fixture_sha256:sha(raw),base:exchange.base,native:manifest.native,repeat:manifest.repeat,
    inputs:manifest.inputs,api:exchange.api,backend,beforeReport:exchange.beforeReport,official:exchange.official,
    previousVolumeReport:exchange.previousVolumeReport,changedSampled,
    dailyVolume:dailyVolumeChanges(beforeExchange,priorAPI,blockDays),
    nativeRevisions:{before:prior.file,after:original.file,beforeThrough:old.through,afterThrough:spec.through,
      ...nativeRevisions(await readCapture(prior,old),await capture(original))},
    verifiedUntil:afterAPI.verifiedUntil,candleChanges:changedCandles(beforeAPI,afterAPI),cases:[]}
  const chunks = (await readdir(path.join(dist,'assets'))).filter(name => /^PineWorkspace-[\w-]+\.js$/.test(name))
  assert.equal(chunks.length,1)
  report.renderer_sha256 = sha(await readFile(path.join(dist,'assets',chunks[0])))
  const [priorFeed,site] = await Promise.all([siteInputs(beforeAPI,spec),siteInputs(afterAPI,spec)])
  await withPineBrowser(dist,async (page,hash) => {
    report.runtime_sha256=hash
    for (const ref of [...spec.captures,manifest.repeat]) {
      const native = await capture(ref)
      includeLookback(native,history,manifest.historyDates[ref.source])
      const host = site.hosts.get(ref.symbol), control = controlInputs(native,site.feeds)
      const run = (bars,feeds) => replayRegularMinutes(page,source[ref.source],native,bars,host,feeds,site.calendars)
      const oracle = await run(control.bars,control.feeds)
      const before = await run(priorFeed.hosts.get(ref.symbol).bars,priorFeed.feeds)
      const after = await run(host.bars,site.feeds)
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,control:oracle,withoutEvidence:before,site:after})
      console.log(ref.id,[oracle,before,after].map(r => [r.status,r.sameInputs,r.differences.length,r.message ?? '']))
    }
  })
  await writeFile(file,JSON.stringify(report)+'\n')
  for (const [i,ref] of [...spec.captures,manifest.repeat].entries()) {
    const r = report.cases[i]
    assert.equal(r.control.sameInputs,ref.rows,ref.id)
    assert.equal(r.control.output_sha256,sha(JSON.stringify((await capture(ref)).lines)),ref.id)
    for (const scope of [r.control,r.withoutEvidence,r.site]) {
      assert.equal(scope.status,'model',scope.message)
      assert.equal(scope.requests.length,spec.symbols.length*spec.frames.length)
      assert.ok(scope.sameInputs>0 && !scope.differences.length,'See preserved differences for '+ref.id)
    }
  }
}

if (require.main===module) main().catch(e=>{console.error(e);process.exitCode=1})
