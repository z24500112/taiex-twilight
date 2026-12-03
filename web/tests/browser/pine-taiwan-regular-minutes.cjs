const assert = require('node:assert/strict')
const {readFile, readdir, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, openSiteFeed} = require('./pine-taiwan-market.cjs')
const {siteData} = require('./pine-taiwan-resolution-units.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-regular-minutes-20261129.json'
const historyFixture = 'pine-tv-taiwan-regular-minutes-20261129-lookback.json'
const marketFixture = 'pine-tv-taiwan-momentum-20261129.json'
const minuteFixture = 'pine-site-taiwan-momentum-20261129-minute-sources.json'
const coverageFixture = 'pine-site-taiwan-regular-minutes-20261129-coverage.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const key = (symbol,frame) => symbol + '/' + frame
const dateOf = time => new Date(time + 8 * 3600_000).toISOString().slice(0,10)

function barFrom(parts) {
  const values = parts.slice(0,fields.length).map(Number)
  assert.ok(values.length === fields.length && values.every(Number.isFinite))
  assert.ok(values[0] < values[1])
  return Object.fromEntries(fields.map((field,i) => [field,values[i]]))
}

function reference(lines, spec, ref) {
  const hosts = new Map(), groups = new Map(), series = new Map()
  let host, group
  for (const [i,line] of lines.entries()) {
    const [kind,...parts] = line.split('|')
    if (kind === 'MHD') {
      assert.deepEqual(parts.slice(0,2),[ref.symbol,spec.timeframe])
      const bar = barFrom(parts.slice(2))
      host = {i,bar,groups:[]}
      assert.ok(!hosts.has(bar.time))
      hosts.set(bar.time,host)
      continue
    }
    const [stamp,symbol,frame] = parts, market = key(symbol,frame)
    assert.equal(Number(stamp),host.bar.time)
    if (kind === 'MGR') {
      assert.equal(parts.length,4)
      group = {i,market,count:Number(parts[3]),rows:[],host:host.bar}
      assert.ok(!groups.has(stamp + '/' + market))
      groups.set(stamp + '/' + market,group)
      host.groups.push(group)
      if (!series.has(market)) series.set(market,[])
    } else {
      assert.equal(kind,'MBR')
      assert.equal(parts.length,17)
      assert.equal(group.market,market)
      const bars = series.get(market), bar = barFrom(parts.slice(3))
      assert.ok(bar.time >= host.bar.time && bar.closeTime <= host.bar.closeTime)
      assert.ok(!bars.length || bars.at(-1).bar.time < bar.time)
      const row = {i,bar,previous:Number(parts[10]),previousVolume:Number(parts[11]),third:Number(parts[12]),index:bars.length}
      group.rows.push(row)
      bars.push(row)
    }
  }
  assert.deepEqual([...hosts.keys()].map(dateOf),spec.dates)
  const markets = spec.symbols.flatMap(symbol => spec.frames.map(frame => key(symbol,frame)))
  for (const h of hosts.values()) assert.deepEqual(h.groups.map(g => g.market),markets)
  for (const g of groups.values()) assert.equal(g.count,g.rows.length)
  assert.equal(groups.size,ref.groups)
  return {hosts,groups,series}
}

function indexBars(bars) {
  const byTime = new Map(bars.map((bar,i) => [bar.time,i]))
  assert.equal(byTime.size,bars.length)
  return {bars,byTime}
}

async function readCapture(ref,spec) {
  const csv = gunzipSync(await verified(ref))
  assert.equal(sha(csv),ref.csv_sha256)
  const lines = messagesFromCSV(csv.toString('utf8'))
  assert.equal(lines.length,ref.rows)
  return {lines,...reference(lines,spec,ref)}
}

function includeLookback(target, history, days) {
  for (const [market,rows] of target.series) {
    const prior = history.series.get(market).filter(row => !days || days.includes(dateOf(row.bar.time)))
    const combined = [...rows,...prior].sort((a,b) => a.bar.time - b.bar.time)
    combined.forEach((row,i) => {
      assert.ok(!i || combined[i-1].bar.time < row.bar.time)
      row.index = i
    })
    target.series.set(market,combined)
  }
}

function unequalFields(native, bar) {
  if (!bar) return ['absent']
  if (bar.forming || bar.missing) return [bar.forming ? 'forming' : 'missing']
  return fields.filter(name => bar[name] !== native[name])
}

function windowIssue(row, ordinal, native, feed, intrabars) {
  const position = feed.byTime.get(row.bar.time)
  if (position === undefined) return 'absent'
  const mismatched = unequalFields(row.bar,feed.bars[position])
  if (mismatched.length) return mismatched.join('+')
  if (intrabars[ordinal]?.time !== row.bar.time) return 'array position'
  // The first three bars after a gap between exports can read a previous
  // uncaptured day. Use TradingView's reported time[1] links to prove the
  // whole chain, including overnight. Never derive a price from ta.* results.
  for (let n = 1; n <= 3; n++) {
    const prior = native[row.index - n], next = native[row.index - n + 1]
    if (!prior || prior.bar.time !== next.previous ||
        n === 3 && prior.bar.time !== row.third) return 'uncaptured lookback'
    assert.equal(next.previousVolume,prior.bar.volume)
    if (unequalFields(prior.bar,feed.bars[position - n]).length) return 'different lookback'
  }
  return null
}

// Child records are compared at their emitted array positions. Looking up
// their prices by timestamp alone would hide a reversed or shifted array.
function indexedOutput(lines) {
  const records = new Map()
  let time, group = 0, ordinal = 0, header = ''
  for (const line of lines) {
    const parts = line.split('|')
    let key
    if (parts[0] === 'MHD') {
      time = parts[3]
      group = 0
      key = time
    } else if (parts[0] === 'MGR') {
      assert.equal(parts[1],time)
      header = time + '/' + group++
      ordinal = 0
      key = header
    } else {
      assert.equal(parts[1],time)
      key = header + '/' + ordinal++
    }
    assert.ok(!records.has(key),'Duplicate emitted position ' + key)
    records.set(key,line)
  }
  return records
}

function appendRange(ranges, i) {
  const last = ranges.at(-1)
  if (last && last[1] === i - 1) last[1] = i
  else ranges.push([i,i])
}

function compare(native, expected, actual, hostBars, feeds) {
  const result = {rows:actual.lines.length,status:actual.status,...(actual.message && {message:actual.message}),
    requests:actual.requests,output_sha256:sha(JSON.stringify(actual.lines)),sameInputs:0,
    matched:{host:0,group:0,intrabar:0},eligible:[],excluded:{},differences:[],groups:[]}
  const observations = indexedOutput(actual.lines)
  const host = indexBars(hostBars), markets = new Map(feeds.map(f => [key(f.symbol,f.timeframe),indexBars(f.bars)]))
  function check(i, kind, reason, position) {
    if (reason) {
      appendRange(result.excluded[reason] ??= [],i)
      return
    }
    result.sameInputs++
    appendRange(result.eligible,i)
    const line = expected[i], observed = observations.get(position)
    if (observed === line) result.matched[kind]++
    else result.differences.push({i,expected:line,actual:observed ?? null})
  }
  for (const h of native.hosts.values()) {
    const hostFields = unequalFields(h.bar,host.bars[host.byTime.get(h.bar.time)])
    const hostIssue = hostFields.length ? 'host ' + hostFields.join('+') : null
    check(h.i,'host',hostIssue,String(h.bar.time))
    for (const [groupIndex,g] of h.groups.entries()) {
      const position = h.bar.time + '/' + groupIndex
      const feed = markets.get(g.market), series = native.series.get(g.market)
      const intrabars = feed.bars.filter(b => b.time >= h.bar.time && b.time < h.bar.closeTime)
      const sameTimes = intrabars.length === g.count && intrabars.every((bar,i) =>
        bar.time === g.rows[i].bar.time && bar.closeTime === g.rows[i].bar.closeTime)
      check(g.i,'group',hostIssue ?? (sameTimes ? null : 'group time grid'),position)
      let current = 0, eligible = 0
      for (const [ordinal,row] of g.rows.entries()) {
        if (!unequalFields(row.bar,feed.bars[feed.byTime.get(row.bar.time)]).length) current++
        const issue = hostIssue ?? windowIssue(row,ordinal,series,feed,intrabars)
        if (!issue) eligible++
        check(row.i,'intrabar',issue,position+'/'+ordinal)
      }
      result.groups.push({date:dateOf(h.bar.time),market:g.market,native:g.count,local:intrabars.length,sameTimes,current,eligible})
    }
  }
  assert.equal(result.sameInputs + Object.values(result.excluded).flat().reduce((s,[a,b]) => s+b-a+1,0),expected.length)
  return result
}

function controlInputs(native, feeds) {
  return {bars:[...native.hosts.values()].map(h => h.bar),
    feeds:feeds.map(f => ({...f,bars:native.series.get(key(f.symbol,f.timeframe)).map(row => row.bar)}))}
}

async function replayRegularMinutes(page, source, native, bars, host, feeds, calendars) {
  const r = await executeChart(page,source,bars,host,false,[],feeds,[],'static',{},[],{
    logs:true,reads:true,fullDiagnostic:true,calendars})
  const actual = {status:r.status,message:r.message,lines:pineMessages(r.logs,/^M(?:HD|GR|BR)\|/),
    requests:[...new Set((r.reads ?? []).filter(([resource]) => resource === 'bars').map(([,symbol,tf]) => key(symbol,tf)))]}
  return compare(native,native.lines,actual,bars,feeds)
}

async function main() {
  const [dist,file] = process.argv.slice(2)
  assert.ok(dist && file,'Usage: pine-taiwan-regular-minutes.cjs DIST REPORT')
  const [bytes,historyBytes,marketBytes,minuteBytes,coverageBytes] = await Promise.all(
    [fixture,historyFixture,marketFixture,minuteFixture,coverageFixture].map(input))
  const spec = JSON.parse(bytes), market = JSON.parse(marketBytes), minute = JSON.parse(minuteBytes)
  const historySpec = JSON.parse(historyBytes)
  assert.deepEqual(historySpec.parent,{file:fixture,sha256:sha(bytes)})
  for (const k of ['frames','symbols','through','layout','session','timeframe']) assert.deepEqual(historySpec[k],spec[k])
  await verified(historySpec.source)
  const history = await readCapture(historySpec.capture,historySpec)
  const coverage = JSON.parse(coverageBytes)
  assert.equal(coverage.through,spec.through)
  const dates = [...spec.dates,...historySpec.dates].sort()
  for (const symbol of spec.symbols) {
    const stock = symbol.split(':').at(-1)
    assert.deepEqual(coverage.rows.filter(row => row.symbol === stock).map(row => row.date),dates)
  }
  assert.equal(market.through,spec.through)
  const response = gunzipSync(await verified(minute.response)), api = JSON.parse(response)
  assert.equal(sha(response),minute.response.response_sha256)
  assert.equal(api.input_sha256,sha(await verified(minute.inputs)))
  assert.equal(api.cutoff,spec.through)
  const source = (await verified(spec.source)).toString('utf8'), site = await siteData(market)
  const extra = await openSiteFeed(market,market.additionalPrices,null,{
    calendar:Object.values(site.calendars).flat(),minutes:api.minutes,adjustments:api.adjustments})
  async function load(symbol,timeframe) {
    if (!spec.symbols.includes(symbol)) return site.market(symbol,timeframe)
    const config = {symbol,timeframe,session:spec.session}
    return {...config,symbolInfo:await extra.lookupSymbolInfo(symbol),bars:await extra.loadRange(config,{})}
  }
  const report = {fixture,fixture_sha256:sha(bytes),lookback:{file:historyFixture,sha256:sha(historyBytes)},
    market:{file:marketFixture,sha256:sha(marketBytes)},minutes:{file:minuteFixture,sha256:sha(minuteBytes)},
    coverage:{file:coverageFixture,sha256:sha(coverageBytes)},cases:[]}
  try {
    const assets = path.join(dist,'assets'), chunks = (await readdir(assets)).filter(f => /^PineWorkspace-[\w-]+\.js$/.test(f))
    assert.equal(chunks.length,1)
    report.renderer_sha256 = sha(await readFile(path.join(assets,chunks[0])))
    const feeds = await Promise.all(spec.symbols.flatMap(symbol => spec.frames.map(tf => load(symbol,tf))))
    await withPineBrowser(dist,async(page,hash) => {
      report.runtime_sha256 = hash
      for (const ref of spec.captures) {
        const native = await readCapture(ref,spec)
        includeLookback(native,history)
        const host = await load(ref.symbol,spec.timeframe)
        const controls = controlInputs(native,feeds)
        const control = await replayRegularMinutes(page,source,native,controls.bars,host,controls.feeds,site.calendars)
        const local = await replayRegularMinutes(page,source,native,host.bars,host,feeds,site.calendars)
        report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,control,site:local})
        console.log(ref.id, 'native OHLCV',control.status,control.sameInputs,control.differences.length,control.message ?? '',
          'site OHLCV',local.status,local.sameInputs,local.differences.length,local.message ?? '')
      }
    })
  } finally {extra.destroy();site.close()}
  await writeFile(file,JSON.stringify(report)+'\n')
  assert.ok(report.cases.every((c,i) => c.control.sameInputs === spec.captures[i].rows &&
    [c.control,c.site].every(r => r.status === 'model' &&
    r.requests.length === spec.symbols.length * spec.frames.length && r.sameInputs && !r.differences.length)),
  'See the preserved report for differences on the same inputs')
}

if (require.main === module) main().catch(error => {console.error(error);process.exitCode = 1})
module.exports = {readCapture,includeLookback,controlInputs,replayRegularMinutes}
