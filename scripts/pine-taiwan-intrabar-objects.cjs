// Usage: node --experimental-strip-types scripts/pine-taiwan-intrabar-objects.cjs <preview> <report> <site-api-receipt> [baseline-report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const path = require('node:path')
const {messagesFromCSV, pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {captureFiles, record, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {parseLogs} = require('./pine-taiwan-lower-timeframes.cjs')
const {loadStrategyInputs} = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-intrabar-objects-20261126.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const quoteFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const lanes = ['own', 'peer']
const titles = {own:'BID Own count', peer:'BID Peer count'}

function number(value) {
  if (/^NaN?$/i.test(value)) return null
  assert.ok(value !== '' && Number.isFinite(Number(value)), value)
  return Number(value)
}

function quote(parts) {
  assert.equal(parts.length, quoteFields.length)
  return Object.fromEntries(quoteFields.map((field, i) => [field, number(parts[i])]))
}

function chartRow(parts) {
  const [frame, symbol, timezone, session, ...fields] = parts
  return {frame, symbol, timezone, session, bar:quote(fields)}
}

function parseRows(messages) {
  const rows = new Map()
  for (const message of messages) {
    const [type, ...rest] = message.split('~')
    if (type === 'BIDB') {
      const row = chartRow(rest)
      const {bar} = row
      assert.ok(!rows.has(bar.time), message)
      rows.set(bar.time, {...row, lanes:{}})
      continue
    }
    const [lane, time, ...fields] = rest
    const row = rows.get(number(time))
    assert.ok(row && lanes.includes(lane), message)
    if (type === 'BIDG') {
      assert.ok(!row.lanes[lane] && fields.length === 2, message)
      row.lanes[lane] = {rawCount:number(fields[0]), count:number(fields[1]), raw:[], objects:[]}
      continue
    }
    const group = row.lanes[lane]
    assert.ok(group, message)
    if (type === 'BIDR') group.raw.push(quote(fields))
    else if (type === 'BIDV') {
      assert.equal(fields.length, 10, message)
      const [symbol, size, average] = fields.slice(7)
      group.objects.push({...quote(fields.slice(0,7)), symbol, size:number(size), average:number(average)})
    } else if (type === 'BIDP') {
      assert.equal(group.previous, undefined, message)
      group.previous = fields.length === 1 && fields[0] === 'empty' ? null : quote(fields)
    } else assert.fail(message)
  }
  return rows
}

function checkChart(rows, spec, fixture) {
  const times = [...rows.keys()]
  assert.deepEqual([times.length, times[0], times.at(-1)], [spec.bars, spec.first, spec.last], spec.id)
  for (const [i, row] of [...rows.values()].entries()) {
    const frame = spec.version === 5 && spec.timeframe === '1D' ? 'D' : spec.timeframe
    assert.deepEqual([row.frame, row.symbol, row.timezone, row.session], [frame, fixture.symbol, fixture.timezone, fixture.session])
    assert.ok(i === 0 || row.bar.time > times[i-1], spec.id)
  }
}

function checkCapture(rows, spec, fixture) {
  checkChart(rows, spec, fixture)
  for (const [i, row] of [...rows.values()].entries()) {
    for (const lane of lanes) {
      const group = row.lanes[lane]
      assert.deepEqual([group.raw.length, group.objects.length], [group.rawCount, group.count], spec.id + '/' + lane)
      assert.equal(group.previous !== undefined, i > 0, spec.id + '/' + lane)
    }
  }
}

function parseNested(messages) {
  const rows = new Map()
  for (const message of messages) {
    const [type, ...rest] = message.split('~')
    if (type === 'BINB') {
      const row = chartRow(rest)
      assert.ok(!rows.has(row.bar.time), message)
      rows.set(row.bar.time, {...row, objects:[]})
      continue
    }
    const [time, ...fields] = rest
    const row = rows.get(number(time))
    assert.ok(row, message)
    if (type === 'BINR') {
      assert.equal(row.raw, undefined, message)
      row.raw = quote(fields)
    } else if (type === 'BINN') {
      assert.equal(row.block, undefined, message)
      assert.ok(fields.length === 3 || fields.length === 1 && fields[0] === 'na', message)
      row.block = fields.length === 1 ? null : {time:number(fields[0]), closeTime:number(fields[1]), count:number(fields[2])}
    } else if (type === 'BINV') {
      assert.equal(fields.length, 9, message)
      row.objects.push({...quote(fields.slice(0,7)), size:number(fields[7]), average:number(fields[8])})
    } else if (type === 'BINP') {
      assert.equal(row.previous, undefined, message)
      assert.ok(fields.length === 2 || fields.length === 1 && fields[0] === 'na', message)
      row.previous = fields.length === 1 ? null : {time:number(fields[0]), count:number(fields[1])}
    } else assert.fail(message)
  }
  return rows
}

function compareQuote(checks, label, time, expected, actual) {
  for (const field of quoteFields) record(checks, label + '.' + field, time, expected[field], actual?.[field])
}

function childBars(dataset, parent) {
  return dataset.filter(bar => bar.closeTime > parent.time && bar.closeTime <= parent.closeTime)
}

function compareInput(checks, label, time, expected, actual) {
  record(checks, label + '.count', time, expected.length, actual.length)
  const other = new Map(actual.map(bar => [bar.time,bar]))
  for (const native of expected) compareQuote(checks, label, time, native, other.get(native.time))
  return expected.length === actual.length && expected.every((bar, i) => sameBar(bar, actual[i]))
}

function compareObject(checks, label, time, expected, actual, fields) {
  compareQuote(checks, label, time, expected, actual)
  for (const field of fields) record(checks, label + '.' + field, time, expected[field], actual?.[field])
}

function compareGroup(checks, lane, time, expected, actual, plot) {
  record(checks, lane + '.rawCount', time, expected.rawCount, actual?.rawCount)
  record(checks, lane + '.count', time, expected.count, actual?.count)
  record(checks, lane + '.plot', time, expected.count, plot)
  record(checks, lane + '.rawLength', time, expected.raw.length, actual?.raw.length)
  record(checks, lane + '.objectLength', time, expected.objects.length, actual?.objects.length)
  for (const [i, bar] of expected.raw.entries()) compareQuote(checks, lane + '.raw', time, bar, actual?.raw[i])
  for (const [i, value] of expected.objects.entries()) {
    compareObject(checks, lane + '.object', time, value, actual?.objects[i], ['symbol','size','average'])
  }
}

function comparePrevious(checks, lane, time, expected, actual) {
  if (expected === undefined) return
  const label = lane + '.previous'
  if (expected === null) record(checks, label, time, null, actual)
  else compareQuote(checks, label, time, expected, actual)
}

async function compare(page, spec, source, rows, chart, feeds, market, calendars) {
  const run = await executeChart(page, source, chart, market, false, Object.values(titles), feeds,
    [], 'static', {}, [], {logs:true, reads:true, calendars})
  const actual = parseRows(pineMessages(run.logs, /^BID[BGRVP]~/))
  const chartIndex = new Map(chart.map(bar => [bar.time,bar]))
  const plotIndex = Object.fromEntries(lanes.map(lane => [lane, new Map(run.plots[titles[lane]]?.map(point => [point.time,point.value]))]))
  const childFrame = spec.timeframe === '15' ? '5' : '1D'
  const datasets = {
    own:feeds.find(feed => feed.symbol === market.symbol && feed.timeframe === childFrame).bars,
    peer:feeds.find(feed => feed.symbol === spec.peer && feed.timeframe === childFrame).bars,
  }
  const inputs = {}, outputs = {}, sameInput = {}, previousMatched = {}
  const groups = {bars:rows.size, exactChart:0, own:0, peer:0, ownPrevious:0, peerPrevious:0, ownEmpty:0, peerEmpty:0}
  const inputDifferences = []
  record(outputs, 'chart.rows', spec.first, rows.size, actual.size)
  for (const [time, expected] of rows) {
    const localBar = chartIndex.get(time)
    const found = actual.get(time)
    compareQuote(inputs, 'chart', time, expected.bar, localBar)
    const chartMatched = sameBar(expected.bar, localBar)
    groups.exactChart += Number(chartMatched)
    compareQuote(outputs, 'chart', time, expected.bar, found?.bar)
    for (const field of ['frame','symbol','timezone','session'])
      record(outputs, 'chart.' + field, time, expected[field], found?.[field])
    for (const lane of lanes) {
      const group = expected.lanes[lane], other = found?.lanes[lane], plot = plotIndex[lane].get(time)
      const child = childBars(datasets[lane], expected.bar)
      const feedMatched = compareInput(inputs, lane, time, group.raw, child)
      const matched = chartMatched && feedMatched
      if (!feedMatched) {
        const expectedTimes = new Set(group.raw.map(bar => bar.time)), actualTimes = new Set(child.map(bar => bar.time))
        inputDifferences.push({lane, time, nativeCount:group.raw.length, replayCount:child.length,
          missing:group.raw.filter(bar => !actualTimes.has(bar.time)).map(bar => bar.time),
          additional:child.filter(bar => !expectedTimes.has(bar.time)).map(bar => bar.time),
          changed:group.raw.filter(bar => actualTimes.has(bar.time) &&
            !sameBar(bar, child.find(candle => candle.time === bar.time))).map(bar => bar.time)})
      }
      compareGroup(outputs, lane, time, group, other, plot)
      comparePrevious(outputs, lane, time, group.previous, other?.previous)
      if (matched) {
        groups[lane]++
        groups[lane + 'Empty'] += Number(group.count === 0)
        compareGroup(sameInput, lane, time, group, other, plot)
      }
      if (chartMatched && previousMatched[lane] && group.previous !== undefined) {
        groups[lane + 'Previous']++
        comparePrevious(sameInput, lane, time, group.previous, other?.previous)
      }
      previousMatched[lane] = matched
    }
  }
  return {status:run.status, message:run.message, reads:run.reads, groups, inputDifferences,
    inputs:{...totals(Object.values(inputs)), checks:inputs},
    outputs:{...totals(Object.values(outputs)), checks:outputs},
    sameInput:{...totals(Object.values(sameInput)), checks:sameInput}}
}

function compareBlock(checks, time, expected, actual, plot) {
  compareQuote(checks, '30m.raw', time, expected.raw, actual?.raw)
  record(checks, 'block.present', time, expected.block !== null, actual && actual.block !== null)
  if (expected.block === null) return
  for (const field of ['time', 'closeTime', 'count'])
    record(checks, 'block.' + field, time, expected.block[field], actual?.block?.[field])
  record(checks, 'block.plot', time, expected.block.count, plot)
  record(checks, 'block.children', time, expected.objects.length, actual?.objects.length)
  for (const [i, value] of expected.objects.entries())
    compareObject(checks, 'block.child', time, value, actual?.objects[i], ['size','average'])
}

function compareBlockHistory(checks, time, expected, actual) {
  if (expected === undefined) return
  if (expected === null) record(checks, 'previous', time, null, actual)
  else for (const field of ['time','count']) record(checks, 'previous.' + field, time, expected[field], actual?.[field])
}

async function compareNested(page, spec, source, rows, chart, feeds, market, calendars, archives) {
  const title = 'BIN Count'
  const run = await executeChart(page, source, chart, market, false, [title], feeds,
    [], 'static', {}, [], {logs:true, reads:true, calendars})
  const actual = parseNested(pineMessages(run.logs, /^BIN[BRNVP]~/))
  const chartIndex = new Map(chart.map(bar => [bar.time,bar]))
  const plots = new Map(run.plots[title]?.map(point => [point.time,point.value]))
  const [small, high] = ['5','30'].map(frame => feeds.find(feed => feed.timeframe === frame && feed.symbol === market.symbol).bars)
  const nativeParents = new Map(archives.get('2330-30').map(bar => [bar.time,bar]))
  const nativeChildren = archives.get('2330-5')
  const inputs = {}, independent = {}, outputs = {}, sameInput = {}
  const groups = {bars:rows.size, exactChart:0, exact:0, previous:0, fiveChildren:0, sixChildren:0}
  let previousMatched = false
  record(outputs, 'chart.rows', spec.first, rows.size, actual.size)
  for (const [time, expected] of rows) {
    const bar = chartIndex.get(time)
    const found = actual.get(time)
    const raw = expected.raw
    const nativeParent = nativeParents.get(raw.time)
    const localParent = high.find(row => row.time === raw.time)
    const child = childBars(nativeChildren, raw)
    assert.ok(nativeParent && child.length > 0, spec.id)
    compareQuote(independent, '30m', time, raw, nativeParent)
    compareInput(independent, '5m', time, child, expected.objects)
    compareQuote(inputs, 'chart', time, expected.bar, bar)
    compareQuote(inputs, '30m', time, nativeParent, localParent)
    const childMatched = compareInput(inputs, '5m', time, child, childBars(small, raw))
    const independentMatched = sameBar(raw, nativeParent) && child.length === expected.objects.length &&
      child.every((bar, i) => sameBar(bar, expected.objects[i]))
    const chartMatched = sameBar(expected.bar, bar)
    const matched = chartMatched && independentMatched && sameBar(nativeParent, localParent) && childMatched
    groups.exactChart += Number(chartMatched)
    compareQuote(outputs, 'chart', time, expected.bar, found?.bar)
    for (const field of ['frame','symbol','timezone','session'])
      record(outputs, 'chart.' + field, time, expected[field], found?.[field])
    compareBlock(outputs, time, expected, found, plots.get(time))
    compareBlockHistory(outputs, time, expected.previous, found?.previous)
    if (matched) {
      groups.exact++
      groups.fiveChildren += Number(expected.block?.count === 5)
      groups.sixChildren += Number(expected.block?.count === 6)
      compareBlock(sameInput, time, expected, found, plots.get(time))
    }
    if (chartMatched && previousMatched && expected.previous !== undefined) {
      groups.previous++
      compareBlockHistory(sameInput, time, expected.previous, found?.previous)
    }
    previousMatched = matched
  }
  return {status:run.status, message:run.message, reads:run.reads, groups,
    inputs:{...totals(Object.values(inputs)), checks:inputs},
    independent:{...totals(Object.values(independent)), checks:independent},
    outputs:{...totals(Object.values(outputs)), checks:outputs},
    sameInput:{...totals(Object.values(sameInput)), checks:sameInput}}
}

function logResult({id, status, message, groups, inputs, outputs, sameInput, independent}) {
  console.log(JSON.stringify({id, status, message, groups,
    inputDifferences:inputs.differences, outputDifferences:outputs.differences, independentDifferences:independent?.differences,
    sameInputDifferences:sameInput.differences, sameInputChecks:sameInput.compared}))
}

async function main() {
  const [dist, output, receipt, baselinePath] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass the preview, report and site API receipt')
  const {native:fixture, site, market, calendars, inputs, ticker} = await loadStrategyInputs(fixtureName, receipt)
  assert.equal(fixture.symbol, market.symbol)
  const feeds = [fixture.symbol, fixture.peer].flatMap(symbol => {
    const ticker = symbol.split(':').at(-1)
    return (symbol === fixture.symbol ? ['1D','D','5','30'] : ['1D','D','5']).map(timeframe => ({
      symbol, timeframe, symbolInfo:site.info.get(ticker),
      bars:site.lookup.get(ticker + '-' + (timeframe === 'D' ? '1D' : timeframe)),
    }))
  })
  const loadCapture = async (spec, parse, check) => {
    const program = fixture.sources[spec.source]
    const packed = await readFile(path.join(replayInputs, spec.file))
    assert.equal(sha(packed), spec.packed_sha256, spec.file)
    const {source, raw} = await captureFiles({...spec, program})
    const messages = messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length, spec.rows, spec.id)
    const rows = parse(messages)
    check(rows, spec, fixture)
    return {spec:{...spec, peer:fixture.peer}, source, rows, source_sha256:program.sha256}
  }
  const [captures, nested, independent] = await Promise.all([
    Promise.all(fixture.captures.map(spec => loadCapture(spec, parseRows, checkCapture))),
    Promise.all(fixture.nested.map(spec => loadCapture(spec, parseNested, checkChart))),
    Promise.all(Object.entries(fixture.independent).map(async ([key, spec]) => {
      const packed = await readFile(path.join(replayInputs, spec.file))
      const raw = gunzipSync(packed)
      assert.equal(sha(packed), spec.packed_sha256, spec.file)
      assert.equal(sha(raw), spec.csv_sha256, spec.file)
      const {chart, metadata} = parseLogs(messagesFromCSV(raw.toString('utf8')))
      const [ticker, timeframe] = key.split('-')
      assert.deepEqual(metadata.slice(0,4), ['TWSE_DLY:' + ticker, timeframe, fixture.timezone, fixture.session])
      return [key, [...chart.values()].map(row => row.raw)]
    })),
  ])
  const archives = new Map(independent)

  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], nativePeerCases = []
    for (const {spec, source, rows, source_sha256} of captures) {
      const {id, version, timeframe, first, last, csv_sha256, packed_sha256} = spec
      const chart = site.lookup.get(ticker + '-' + timeframe).filter(bar => bar.time >= first && bar.time <= last)
      const replay = await compare(page, spec, source, rows, chart, feeds, {...market, timeframe}, calendars)
      const result = {id, version, timeframe, csv_sha256, packed_sha256, source_sha256, ...replay}
      logResult(result)
      cases.push(result)
      if (timeframe === '15') {
        const nativeFeeds = feeds.map(feed => feed.symbol === fixture.peer && feed.timeframe === '5'
          ? {...feed, bars:archives.get('3321-5')} : feed)
        const reference = {id, version, timeframe, ...await compare(page, spec, source, rows, chart, nativeFeeds,
          {...market, timeframe}, calendars)}
        nativePeerCases.push(reference)
        logResult({...reference, id:id + '-native-peer'})
      }
    }
    const nestedCases = []
    for (const {spec, source, rows, source_sha256} of nested) {
      const {id, version, mode, timeframe, last, warmupFrom, csv_sha256, packed_sha256} = spec
      const chart = site.lookup.get(ticker + '-' + timeframe).filter(bar => bar.time >= warmupFrom && bar.time <= last)
      const replay = await compareNested(page, spec, source, rows, chart, feeds, {...market, timeframe}, calendars, archives)
      const result = {id, version, mode, timeframe, csv_sha256, packed_sha256, source_sha256, ...replay}
      logResult(result)
      nestedCases.push(result)
    }
    const diagnostics = []
    for (const spec of fixture.diagnostics) {
      const program = fixture.sources[spec.source]
      const source = (await readFile(path.join(replayInputs, program.file), 'utf8')).replaceAll('\r\n','\n').trimEnd()
      assert.equal(sha(source), program.sha256, spec.id)
      const bars = site.lookup.get(ticker + '-' + spec.timeframe).slice(-20)
      const run = await executeChart(page, source, bars, {...market, timeframe:spec.timeframe}, false, [], feeds)
      const matched = run.status === 'diagnostic' && /request\.security_lower_tf\(\).*expression.*不能直接回傳集合/.test(run.message) &&
        /Type array<float> cannot be used in request\.security_lower_tf ['"]expression['"] argument/.test(spec.message)
      const row = {id:spec.id, version:spec.version, timeframe:spec.timeframe, source_sha256:program.sha256,
        native:{category:spec.category, code:spec.code, message:spec.message}, ...run, matched}
      console.log(JSON.stringify(row))
      diagnostics.push(row)
    }
    const summary = {cases:cases.length, nestedCases:nestedCases.length,
      exactInputs:cases.filter(row => !row.inputs.differences).length,
      exactNestedInputs:nestedCases.filter(row => !row.inputs.differences && !row.independent.differences).length,
      sameInput:totals([...cases, ...nestedCases].map(row => row.sameInput)),
      nativePeer:totals(nativePeerCases.map(row => row.sameInput)),
      matchedDiagnostics:diagnostics.filter(row => row.matched).length}
    const prior = baselinePath && JSON.parse(await readFile(baselinePath, 'utf8'))
    const baseline = prior && {runtime_sha256:prior.runtime_sha256, summary:prior.summary,
      diagnostics:prior.diagnostics.map(row => ({id:row.id, status:row.status, matched:row.matched}))}
    await writeFile(output, JSON.stringify({runtime_sha256, inputs,
      symbol:fixture.symbol, peer:fixture.peer, summary, ...(baseline && {baseline}),
      cases, nestedCases, nativePeerCases, diagnostics}, null, 2) + '\n')
  })
}

main().catch(error => {console.error(error); process.exitCode = 1})
