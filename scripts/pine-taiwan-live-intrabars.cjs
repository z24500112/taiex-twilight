const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const {execFileSync} = require('node:child_process')
const {gunzipSync} = require('node:zlib')
const path = require('node:path')
const {executeChart, parseChartExport, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV, pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {marketOf, record, totals} = require('./pine-taiwan-earnings.cjs')

const fields = ['time','closeTime','open','high','low','close','volume']
const objectFields = ['time','closeTime','average','volume','size']
const plots = ['TWLIVE own count','TWLIVE peer count']
const flagNames = ['history','realtime','new','confirmed','last','lastConfirmedHistory']
const fixtureName = 'pine-tv-taiwan-live-intrabars-20261126.json'
const from = Date.parse('2026-11-26T09:00:00+08:00')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFileSync(path.join(replayInputs, file))
const inputNumber = value => {
  if (/^NaN?$/i.test(value)) return null
  assert.ok(value && Number.isFinite(Number(value)), value)
  return Number(value)
}

function parts(input, columns) {
  const values = input.split(',')
  assert.equal(columns.length,values.length,input)
  return Object.fromEntries(columns.map((key,i) => [key,inputNumber(values[i])]))
}

function candles(text, columns = fields) {
  return text ? text.split(';').map(value => parts(value,columns)) : []
}

function parseTape(messages) {
  return messages.map(message => {
    const [tag,clock,count,states,meta,bar,own,peer,objects,previous,single,...rest] = message.split('|')
    assert.ok(tag === 'TWLIVE' && !rest.length,message)
    const flags = states.split(',')
    assert.ok(flags.length === flagNames.length && flags.every(value => value === 'true' || value === 'false'), message)
    return {clock:inputNumber(clock), count:inputNumber(count),
      states:Object.fromEntries(flagNames.map((key,i) => [key,flags[i] === 'true'])),
      meta, bar:parts(bar,fields), own:candles(own), peer:candles(peer),
      objects:candles(objects,objectFields), previous:candles(previous,objectFields), single:parts(single,fields)}
  })
}

function parseDirect(messages) {
  return messages.map(message => {
    const [tag,clock,states,meta,price,...rest] = message.split('|')
    assert.ok(tag === 'TWMINLIVE' && !rest.length,message)
    const flags = states.split(',')
    assert.ok(flags.length === 4 && flags.every(flag => flag === 'true' || flag === 'false'),message)
    return {clock:inputNumber(clock), history:flags[0] === 'true', realtime:flags[1] === 'true',
      opened:flags[2] === 'true', confirmed:flags[3] === 'true', meta, bar:parts(price,fields)}
  })
}

const inputBar = row => ({
  time:Date.parse(row.start), closeTime:Date.parse(row.end),
  open:row.open, high:row.high, low:row.low, close:row.close,
  volume:row.missing ? null : row.volume, forming:row.forming, missing:row.missing, gapBefore:row.gap_before,
})
const marketFrame = (fixture,timeframe='5') => marketOf({...fixture,timeframe})
const keyOf = (symbol,frame) => symbol.split(':').at(-1) + '/' + frame
const normalized = raw => ({...raw, volume:raw.volume ?? NaN})
const sameCandle = (a,b) => !!a && !!b && fields.every(field => a[field] === b[field])
const sameCandles = (a,b) => a.length === b.length && a.every((row,i) => sameCandle(row,b[i]))
const children = (rows,bar) => rows.filter(row => row.time >= bar.time && row.closeTime <= bar.closeTime)

function loadSite(history, capture) {
  const input = Buffer.concat([history,Buffer.from('\n'),capture])
  const data = execFileSync('go',['run','./scripts/pine-taiwan-live-intrabar-inputs'],
    {input,encoding:'utf8',maxBuffer:32*1024*1024}).trimEnd().split(/\r?\n/).map(line => {
    const row = JSON.parse(line)
    return {observed_at:row.observed_at,response:row.datasets,
      datasets:Object.fromEntries(Object.entries(row.datasets).map(([key,bars]) => [key,bars.map(inputBar)]))}
  })
  const warmup = data.shift()
  assert.equal(warmup.observed_at,0)
  assert.ok(data.every((row,i) => i === 0 || row.observed_at > data[i-1].observed_at),'Site sample times must increase')
  return {warmup,observations:data}
}

async function replaySiteSubscription(site,fixture) {
  const {createPineFeed} = await import('../web/src/pine-feed.ts')
  const {mock} = require('node:test')
  const [before,after] = fixture.site.peerTransition.map(clock => site.observations.find(row => row.observed_at === clock))
  assert.ok(before && after,'Find the two independent site snapshots')
  const mainKey = keyOf(fixture.symbol,'5'), ownKey = keyOf(fixture.symbol,'1'), peerKey = keyOf(fixture.peer,'1')
  const parent = before.datasets[mainKey].at(-1)
  const nextParent = after.datasets[mainKey].at(-1)
  assert.ok(parent.forming && nextParent.forming && sameCandle(parent,nextParent))
  assert.ok(sameCandles(children(before.datasets[ownKey],parent),children(after.datasets[ownKey],parent)))
  const oldPeer = children(before.datasets[peerKey],parent)
  const newPeer = children(after.datasets[peerKey],parent)
  assert.ok(!sameCandles(oldPeer,newPeer),'Confirm the cross-stock candle changed')
  const date = '2026-11-26', market = marketFrame(fixture)
  const range = {from:parent.time,to:parent.closeTime-1,limit:5}
  const chart = [], arrivals = [], errors = []
  let quoteState = before
  const read = async url => {
    const path = new URL(url,'http://localhost')
    const ticker = path.pathname.split('/').at(-1)
    if (path.pathname.startsWith('/instruments/')) return {
      symbol:ticker,name:ticker,kind:'stock',market:'twse',
      pine_reference_price:site.warmup.datasets[ticker+'/1'].at(-1).close,
    }
    if (path.pathname.endsWith('/date')) return {date:null}
    assert.ok(path.pathname.startsWith('/realtime/candles/') &&
      path.searchParams.get('include_closing_auction') === 'false',url)
    const interval = path.searchParams.get('interval')
    return {items:quoteState.response[ticker+'/'+interval], server_time:new Date(quoteState.observed_at).toISOString()}
  }
  mock.timers.enable({apis:['Date','setInterval'],now:before.observed_at})
  const feed = createPineFeed(date,read,undefined,error => errors.push(error.message))
  const watch = feed.watchSeries(market,() => arrivals.push(watch.fetch(fixture.peer,'1',range)))
  try {
    feed.subscribe(market,bar => chart.push(bar))
    await new Promise(setImmediate)
    const initial = await watch.fetch(fixture.peer,'1',range)
    quoteState = after
    mock.timers.tick(after.observed_at-before.observed_at)
    await new Promise(setImmediate)
    const requests = await Promise.all(arrivals)
    const requested = requests.at(-1) ?? []
    const cleanBars = bars => bars.map(bar => Object.fromEntries(fields.map(key => [key,Number.isNaN(bar[key])?null:bar[key]])))
    const matched = chart.length === 1 && requests.length === 1 && sameCandles(oldPeer,cleanBars(initial)) &&
      sameCandles(newPeer,cleanBars(requested)) && !errors.length
    return {before:before.observed_at,after:after.observed_at,unchangedParent:parent,
      expectedPeer:[oldPeer,newPeer],observedPeer:[cleanBars(initial),cleanBars(requested)],
      chartUpdates:chart.length, notifications:requests.length, errors,matched}
  } finally {
    watch.stop()
    feed.destroy()
    mock.timers.reset()
  }
}

function forFeed(market, symbol, bars) {
  const ticker = symbol.split(':').at(-1)
  return {symbol,timeframe:'1',bars:bars.map(normalized),symbolInfo:{...market.symbolInfo,ticker,tickerid:symbol,
    mintick:symbol === market.symbol ? market.symbolInfo.mintick : 0.5}}
}

function compareBar(checks, label, time, expected, actual, keys=fields) {
  for (const key of keys) record(checks,label+'.'+key,time,expected[key],actual?.[key])
}

function compareArray(checks,label,time,expected,actual,keys) {
  record(checks,label+'.length',time,expected.length,actual?.length)
  for (const [i,value] of expected.entries()) compareBar(checks,label,time,value,actual?.[i],keys)
}

function compareFrame(checks,expected,actual,{checkHistory=true,checkSingle=true,site}={}) {
  const time = expected.bar.time
  if (!site) {
    record(checks,'meta',time,expected.meta,actual?.meta)
    record(checks,'iteration',time,expected.count,actual?.count)
    if (expected.states.realtime) record(checks,'timenow',time,expected.clock,actual?.clock)
    compareBar(checks,'state',time,expected.states,actual?.states,flagNames)
  }
  if (!site || site.parent) compareBar(checks,'parent',time,expected.bar,actual?.bar)
  if (!site || site.own) {
    compareArray(checks,'own',time,expected.own,actual?.own,fields)
    compareArray(checks,'objects',time,expected.objects,actual?.objects,objectFields)
    if (checkSingle) compareBar(checks,'single',time,expected.single,actual?.single)
  }
  if (!site || site.peer) compareArray(checks,'peer',time,expected.peer,actual?.peer,fields)
  if (checkHistory) compareArray(checks,'previous',time,expected.previous,actual?.previous,objectFields)
}

function merge(current, bars) {
  for (const bar of bars) current.set(bar.time,bar)
  return [...current.values()].sort((a,b) => a.time-b.time)
}

function nativeInputs(tape, warmup, market, fixture, selections, independent, chartTail) {
  const main = market.symbol, peer = fixture.peer
  const chart = new Map(), own = new Map(), cross = new Map()
  merge(chart,warmup[keyOf(main,'5')].filter(bar => bar.time < tape[0].bar.time))
  merge(own,warmup[keyOf(main,'1')].filter(bar => bar.time < tape[0].bar.time))
  merge(cross,warmup[keyOf(peer,'1')].filter(bar => bar.time < tape[0].bar.time))
  const initial = tape.filter(row => row.states.history)
  const live = tape.filter(row => row.states.realtime)
  assert.deepEqual(tape,[...initial,...live])
  const apply = row => {
    const previous = chart.get(row.bar.time)
    const selected = selections.get(row)
    const bar = selected?.parent?.bar ?? {...row.bar, forming:!row.states.confirmed}
    const bars = merge(chart,[bar]).map(normalized)
    // Keep only this execution's visible members of the forming parent.
    // A subsequent provider snapshot can remove or revise an intrabar.
    for (const feed of [own,cross]) for (const time of feed.keys()) {
      if (time >= row.bar.time && time < row.bar.closeTime) feed.delete(time)
    }
    const prior = independent.prior.get(row)
    const independentPrior = prior && !own.has(prior.bar.time) ? prior : undefined
    if (independentPrior) own.set(independentPrior.bar.time,independentPrior.bar)
    const feeds = [forFeed(market,main,merge(own,selected?.own?.bars ?? independent.matches.get(row) ?? row.own)),
      forFeed(market,peer,merge(cross,selected?.peer?.bars ?? row.peer))]
    const reason = sameCandle(previous,bar) && previous.forming === bar.forming ? 'secondary' : 'update'
    const singleComparable = [...own.values()].some(value => sameCandle(value,row.single)) ||
      Object.values(row.single).every(value => value === null)
    return {bars,feeds,reason,replayAt:row.clock,singleComparable,independentPrior}
  }
  assert.ok(initial.length,'Capture the initial chart history')
  const first = initial.map(apply).at(-1)
  if (chartTail.length) {
    assert.equal(live.length,0,'Extra history belongs to an initial chart load')
    first.bars.push(...chartTail.map(normalized))
  }
  const updates = live.map(apply)
  return {first,updates}
}

function corroborateOwn(tape, direct) {
  const minutes = Object.groupBy(direct,row => row.bar.time)
  const confirmed = Object.groupBy(direct.filter(row => row.confirmed),row => row.bar.closeTime)
  const matches = new Map(), prior = new Map()
  const unmatchedExamples = []
  const summary = {candles:0, matched:0, liveCandles:0, liveMatched:0, matchedFrames:0,
    matchedLiveFrames:0, lastDifferentClock:null}
  for (const row of tape) {
    if (row.states.realtime && row.states.new && !row.own.length) {
      // A separately confirmed minute can arrive before the new parent's array.
      const preceding = confirmed[row.bar.time]?.findLast(candidate => candidate.clock <= row.clock)
      if (preceding) prior.set(row,preceding)
    }
    const matched = []
    for (const candle of row.own) {
      const options = minutes[candle.time] ?? []
      const nearby = options.find(candidate => sameCandle(candidate.bar,candle))
      summary.candles++
      summary.liveCandles += Number(row.states.realtime)
      if (nearby) {
        matched.push(nearby.bar)
        summary.matched++
        summary.liveMatched += Number(row.states.realtime)
      } else {
        summary.lastDifferentClock = row.clock
        if (unmatchedExamples.length < 12) {
          const previous = options.findLast(candidate => candidate.clock <= row.clock)
          unmatchedExamples.push({parent:row.bar.time,clock:row.clock,requested:candle,
            direct:previous?.bar ?? null,directClock:previous?.clock ?? null})
        }
      }
    }
    if (matched.length && matched.length === row.own.length) {
      matches.set(row,matched)
      summary.matchedFrames++
      summary.matchedLiveFrames += Number(row.states.realtime)
    }
  }
  return {matches,prior,summary,unmatchedExamples}
}

function chooseSite(tape, site, fixture) {
  const parentKey = keyOf(fixture.symbol,'5')
  const laneKeys = {own:keyOf(fixture.symbol,'1'),peer:keyOf(fixture.peer,'1')}
  const selections = new Map()
  for (const row of tape) {
    const historical = row.bar.time < from
    const sources = historical ? [site.warmup] : site.observations
    const forming = !row.states.confirmed
    const match = {}
    for (const sample of sources) {
      const parent = sample.datasets[parentKey].find(bar => sameCandle(row.bar,bar) && bar.forming === forming)
      if (!parent) continue
      const clock = sample.observed_at || null
      match.parent ??= {bar:parent, clock}
      for (const [lane,key] of Object.entries(laneKeys)) {
        const bars = children(sample.datasets[key],parent)
        if (sameCandles(row[lane],bars)) match[lane] ??= {bars,clock}
      }
      if (!match.both && sameCandles(row.own,children(sample.datasets[laneKeys.own],parent)) &&
          sameCandles(row.peer,children(sample.datasets[laneKeys.peer],parent))) match.both = {clock}
      if (match.both) break
    }
    if (match.parent) selections.set(row,match)
  }
  return selections
}

function replayKey(row) {
  return row.bar.time + '/' + (row.states.realtime ? row.clock : 'history')
}

function deliveryShape(tape) {
  const summary = {initialForming:0,realtime:0,opened:0,confirmed:0,childUpdatesWithSameParent:0,
    peerOnlyWithSameParent:0,identicalQuotes:0}
  let previous
  for (const row of tape) {
    const {history,realtime,new:opened,confirmed} = row.states
    if (history && !confirmed) summary.initialForming++
    if (realtime) {
      summary.realtime++
      summary.opened += Number(opened)
      summary.confirmed += Number(confirmed)
      if (previous?.states.confirmed === confirmed && sameCandle(previous.bar,row.bar)) {
        const ownChanged = !sameCandles(previous.own,row.own)
        const peerChanged = !sameCandles(previous.peer,row.peer)
        if (ownChanged || peerChanged) summary.childUpdatesWithSameParent++
        if (!ownChanged && peerChanged) summary.peerOnlyWithSameParent++
        if (!ownChanged && !peerChanged) summary.identicalQuotes++
      }
    }
    previous = row
  }
  return summary
}

async function replayCase(page, capture, fixture, site, direct = []) {
  const {spec, source, tape, chartTail = []} = capture
  const market = marketFrame(fixture)
  const replacements = chooseSite(tape,site,fixture)
  const independent = corroborateOwn(tape,direct)
  const {first,updates} = nativeInputs(tape,site.warmup.datasets,market,fixture,replacements,independent,chartTail)
  const run = await executeChart(page,source,first.bars,market,false,plots,first.feeds,[],'live',{},updates.slice(),
    {logs:true,reads:true,replayStartAt:first.replayAt})
  const actual = parseTape(pineMessages(run.logs,/^TWLIVE\|/))
  const byDelivery = Object.groupBy(actual,replayKey)
  const checks = {}, sameSite = {}, matches = [], sourceSkew = [], independentPriorInputs = []
  const chartPlots = new Map(tape.map(row => [row.bar.time,row]))
  record(checks,'executions',tape[0].bar.time,tape.length,actual.length)
  const confirmedSiteParents = new Set()
  let update = 0
  let previousParent
  let currentParent = tape[0].bar.time
  for (const row of tape) {
    const time = row.bar.time
    if (time !== currentParent) {
      previousParent = currentParent
      currentParent = time
    }
    const actualRow = byDelivery[replayKey(row)]?.shift()
    const delivery = row.states.realtime ? updates[update++] : undefined
    const checkSingle = delivery?.singleComparable ?? true
    if (!checkSingle) sourceSkew.push({time,clock:row.clock,single:row.single,ownLast:row.own.at(-1) ?? null})
    if (delivery?.independentPrior) {
      const {clock,bar} = delivery.independentPrior
      independentPriorInputs.push({time,clock:row.clock,sourceClock:clock,bar})
    }
    compareFrame(checks,row,actualRow,{checkSingle})
    const site = replacements.get(row)
    if (site) {
      const flags = {parent:!!site.parent,own:!!site.own,peer:!!site.peer}
      compareFrame(sameSite,row,actualRow,{site:flags,checkSingle,checkHistory:confirmedSiteParents.has(previousParent)})
      matches.push({time,clock:row.clock,realtime:row.states.realtime,
        parent:site.parent.clock,own:site.own?.clock,peer:site.peer?.clock,all:site.both?.clock})
      if (flags.own && row.states.confirmed) confirmedSiteParents.add(time)
    }
  }
  const finalPlots = plots.map(title => new Map(run.plots[title]?.map(point => [point.time,point.value])))
  for (const [time,row] of chartPlots) {
    record(checks,'plot.own',time,row.objects.length,finalPlots[0].get(time))
    record(checks,'plot.peer',time,row.peer.length,finalPlots[1].get(time))
  }
  const deliveries = Object.values(byDelivery).reduce((n,rows) => n + rows.length,0)
  record(checks,'unexpectedDeliveries',tape[0].bar.time,0,deliveries)
  return {id:spec.id, version:spec.version, phase:spec.phase, source_sha256:capture.source_sha256, csv_sha256:spec.csv_sha256,
    status:run.status,message:run.message,reads:run.reads,rows:tape.length,delivery:deliveryShape(tape),
    siteMatches:matches,sourceSkew,independentPriorInputs,
    ...(spec.chart && {chart:{csv_sha256:spec.chart.csv_sha256,rows:spec.chart.rows,tail:chartTail}}),
    ...(direct.length && {independent:independent.summary,independentDifferences:independent.unmatchedExamples}),
    totals:totals(Object.values(checks)), checks,
    sameSite:{...totals(Object.values(sameSite)), checks:sameSite}}
}

function captureTape(spec, fixture) {
  const packed = read(spec.file)
  assert.equal(sha(packed),spec.packed_sha256,spec.file)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const program = fixture.sources[spec.version]
  const source = read(program.file).toString('utf8')
  assert.equal(sha(source),program.sha256,program.file)
  const tape = parseTape(messagesFromCSV(raw.toString('utf8')))
  assert.equal(tape.length,spec.rows,spec.id)
  const metadata = [spec.timeframe,fixture.symbol,fixture.timezone,fixture.session].join(',')
  assert.ok(tape.every(row => row.meta === metadata),spec.id)
  assert.deepEqual([tape[0].bar.time,tape.at(-1).bar.time,tape.filter(row => row.states.realtime).length],
    [spec.first,spec.last,spec.live],spec.id)
  const chartTail = spec.chart ? readChart(spec.chart,tape,Number(spec.timeframe)*60_000) : []
  return {spec, source, tape, chartTail, source_sha256:program.sha256}
}

function readChart(spec,tape,barDuration) {
  const packed = read(spec.file)
  assert.equal(sha(packed),spec.packed_sha256,spec.file)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const bars = parseChartExport(raw,[]).map(({bar}) => ({...bar, closeTime:bar.time+barDuration}))
  assert.equal(bars.length,spec.rows)
  assert.equal(bars.at(-1).time,spec.last)
  assert.ok(tape.every((row,i) => row.states.history && sameCandle(bars[i],row.bar)),spec.file)
  const tail = bars.slice(tape.length)
  assert.equal(tail[0]?.time,tape.at(-1).bar.closeTime)
  return tail
}

function readDirect(spec,fixture) {
  const program = fixture.sources[spec.source]
  assert.equal(sha(read(program.file)),program.sha256,program.file)
  const packed = read(spec.file)
  assert.equal(sha(packed),spec.packed_sha256,spec.file)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const tape = parseDirect(messagesFromCSV(raw.toString('utf8')))
  const metadata = [spec.timeframe,fixture.symbol,fixture.timezone,fixture.session,fixture.mintick].join(',')
  assert.ok(tape.every(row => row.meta === metadata),spec.id)
  assert.deepEqual([tape.length,tape[0].bar.time,tape.at(-1).bar.time,tape.filter(row => row.realtime).length],
    [spec.rows,spec.first,spec.last,spec.live],spec.id)
  return [spec.phase,tape]
}

function restartChanges(captures,version) {
  const live = captures.find(row => row.spec.version === version && row.spec.phase === 'live')
  const reload = captures.find(row => row.spec.version === version && row.spec.phase === 'reload')
  if (!live || !reload) return
  const final = new Map(live.tape.filter(row => row.bar.time >= from && row.states.realtime && row.states.confirmed)
    .map(row => [row.bar.time,row]))
  const changedInputs = [], changedOutputs = []
  for (const row of reload.tape) {
    const time = row.bar.time
    if (!row.states.history || !final.has(time)) continue
    const prior = final.get(time)
    const lanes = [sameCandle(prior.bar,row.bar),sameCandles(prior.own,row.own),sameCandles(prior.peer,row.peer)]
    const differences = ['parent','own','peer'].filter((_,i) => !lanes[i])
    if (differences.length) changedInputs.push({time,lanes:differences})
    const output = {}
    compareArray(output,'object',time,prior.objects,row.objects,objectFields)
    compareArray(output,'previous',time,prior.previous,row.previous,objectFields)
    compareBar(output,'single',time,prior.single,row.single)
    if (Object.values(output).some(check => check.differences)) {
      changedOutputs.push({time,fields:Object.keys(output).filter(field => output[field].differences)})
    }
  }
  return {version,confirmedInLive:final.size,changedInputs,changedOutputs}
}

function directSiteAudit(tape,site,fixture) {
  const frame = keyOf(fixture.symbol,'1')
  const warmup = site.warmup.datasets[frame]
  const result = {historical:0,historicalMatched:0,current:0,currentMatched:0,examples:[]}
  for (const {bar,realtime,confirmed,clock} of tape) {
    const historical = bar.time < from
    const kind = historical ? 'historical' : 'current'
    result[kind]++
    const candidates = historical ? warmup : site.observations.flatMap(frameState => frameState.datasets[frame]
      .filter(siteBar => siteBar.time === bar.time && siteBar.forming === !confirmed))
    if (candidates.some(siteBar => sameCandle(siteBar,bar))) result[kind+'Matched']++
    else if (result.examples.length < 12) result.examples.push({time:bar.time,clock,realtime,
      expected:bar,site:candidates.findLast(siteBar => siteBar.time === bar.time) ?? null})
  }
  return result
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output,'Usage: node scripts/pine-taiwan-live-intrabars.cjs <preview> <report>')
  const fixtureBytes = read(fixtureName)
  const fixture = JSON.parse(fixtureBytes)
  const {history,sampled,subscriptionBaseline} = fixture.site
  const siteHistory = read(history.file), sitePacked = read(sampled.file), siteSampled = gunzipSync(sitePacked)
  assert.equal(sha(siteHistory),history.sha256)
  assert.equal(sha(sitePacked),sampled.packed_sha256)
  assert.equal(sha(siteSampled),sampled.sha256)
  const siteBefore = read(subscriptionBaseline.file)
  assert.equal(sha(siteBefore),subscriptionBaseline.sha256)
  const site = loadSite(siteHistory,siteSampled)
  const captures = fixture.captures.map(spec => captureTape(spec,fixture))
  const direct = new Map(fixture.direct.map(spec => readDirect(spec,fixture)))
  const chooseDirect = spec => direct.get(spec.direct ?? spec.phase) ?? direct.get('live') ?? direct.get('premarket') ?? []
  const {diagnostic:expected} = fixture
  const program = fixture.sources[expected.source]
  const diagnosticSource = read(program.file).toString('utf8')
  assert.equal(sha(diagnosticSource),program.sha256)
  const restart = [5,6].map(version => restartChanges(captures,version)).filter(Boolean)
  const directSite = Object.fromEntries([...direct].map(([phase,tape]) => [phase,directSiteAudit(tape,site,fixture)]))
  const siteSubscription = await replaySiteSubscription(site,fixture)
  const priorSubscription = JSON.parse(siteBefore)
  for (const key of ['before','after','unchangedParent','expectedPeer']) assert.deepEqual(siteSubscription[key],priorSubscription[key],key)
  const feed_sha256 = sha(readFileSync(path.resolve(__dirname,'../web/src/pine-feed.ts'),'utf8').replaceAll('\r\n','\n'))

  await withPineBrowser(preview,async (page,runtime_sha256) => {
    const cases = []
    for (const capture of captures) {
      const row = await replayCase(page,capture,fixture,site,chooseDirect(capture.spec))
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,rows:row.rows,compared:row.totals,
        site:row.sameSite.compared,liveSite:row.siteMatches.filter(frame => frame.realtime).length,
        independent:row.independent,skew:row.sourceSkew.length,problem:row.message}))
    }
    const market = marketFrame(fixture)
    const warmup = site.warmup.datasets[keyOf(market.symbol,'5')].map(normalized)
    const run = await executeChart(page,diagnosticSource,warmup,market)
    const diagnostic = {source_sha256:program.sha256,expected,status:run.status,message:run.message,
      matched:run.status === 'diagnostic' && run.message?.includes(expected.message) && !run.rendered}
    const final = cases.filter(row => row.phase === 'live' || row.phase === 'reload')
    const liveMatches = final.flatMap(row => row.siteMatches.filter(frame => frame.realtime))
    const summary = {cases:cases.length,finalCases:final.length,
      executions:final.reduce((sum,row) => sum + row.rows,0),
      native:totals(final.map(row => row.totals)),
      sameSite:totals(final.map(row => row.sameSite)),
      sameSiteLiveFrames:Object.fromEntries(['parent','own','peer','all'].map(key => [key,liveMatches.filter(row => Object.hasOwn(row,key) && row[key] !== undefined).length])),
      timestampedSiteSnapshots:site.observations.length,matchedDiagnostic:diagnostic.matched,siteSubscription:siteSubscription.matched}
    const siteScope = site.observations.map(row => {
      const missing = Object.fromEntries(['2317/1','2330/1'].map(key => [key,row.datasets[key]
        .filter(bar => bar.missing).map(bar => bar.time)]))
      return {clock:row.observed_at,minutes:Object.fromEntries(Object.keys(missing).map(key => [key,row.datasets[key].length])),missing}
    })
    writeFileSync(output,JSON.stringify({runtime_sha256,feed_sha256,fixture:fixtureName, symbol:fixture.symbol, peer:fixture.peer,
      inputs:{fixture:sha(fixtureBytes),siteHistory:sha(siteHistory),siteSampled:sha(siteSampled)},
      summary,cases,restart,diagnostic,siteScope,directSite,
      siteSubscription,priorSubscription},null,2) + '\n')
  })
}

if (require.main === module) main().catch(error => {console.error(error);process.exitCode=1})
module.exports={parseTape,parseDirect,sameCandle,sameCandles,children,loadSite,from,replayCase}
