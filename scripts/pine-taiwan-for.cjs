// Usage: node --experimental-strip-types scripts/pine-taiwan-for.cjs <preview> <report> [minute API test log] [baseline report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart, parseChartExport, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {captureFiles, marketOf, record, totals} = require('./pine-taiwan-earnings.cjs')
const {siteArchive} = require('./pine-taiwan-lower-timeframes.cjs')

const fixture = 'pine-tv-taiwan-for-20261125.json'
const candle = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const legacyPlots = ['TWFor_count', 'TWFor_sum', 'TWFor_last', 'TWFor_downPath', 'TWFor_downLast', 'TWFor_missingLast']
const loopValues = ['growingCount', 'growingSum', 'growingLast', 'growingTrace', 'downPath', 'downLast',
  'controlLast', 'controlTrace', 'missingLast', 'missingTrace', 'seriesNaLast', 'nested']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))

function cells(raw, fields, strict) {
  const values = raw.split(',').map(cell => {
    if (cell === 'NaN') return null
    const value = Number(cell)
    if (cell && Number.isFinite(value)) return value
    assert.ok(!strict, `Invalid native value ${JSON.stringify(cell)}`)
    return cell
  })
  assert.equal(values.length, fields.length)
  return Object.fromEntries(fields.map((field, i) => [field, values[i]]))
}

function parseLogs(messages, strict = true) {
  let metadata
  const rows = []
  for (const message of messages) {
    if (message.startsWith('TWFORMETA~')) {
      assert.equal(metadata, undefined)
      metadata = message.split('~').slice(1)
    } else if (message.startsWith('TWFOR~')) {
      const [, index, quote, results] = message.split('~')
      const bar = cells(quote, candle, strict)
      assert.ok(bar.closeTime > bar.time && (!rows.length || rows.at(-1).bar.time < bar.time))
      rows.push({index:Number(index), bar, values:cells(results, loopValues, strict)})
    }
  }
  return {metadata, rows}
}

async function replay(page, sample, bars, calendars, compare = () => true) {
  const {spec, source, native, modern} = sample
  const plots = modern ? ['growingSum'] : legacyPlots
  const run = await executeChart(page, source, bars, marketOf(spec), false, plots, [], [], 'static', {}, [], {calendars, logs:modern})
  if (run.status !== 'model') return {status:run.status, message:run.message}

  const outputs = {}, checks = {}, plotByTime = {}
  for (const title of plots) plotByTime[title] = new Map(run.plots[title].map(point => [point.time, point.value]))
  const replayed = modern ? parseLogs(pineMessages(run.logs, /^TWFOR(?:META)?~/), false) : undefined
  const byTime = new Map(replayed?.rows.map(row => [row.bar.time, row]))
  if (modern) record(checks, 'metadata', spec.first, native.metadata.join('~'), replayed.metadata?.join('~'))
  for (const expected of native.rows.filter(compare)) {
    const {time} = expected.bar
    if (modern) {
      const actual = byTime.get(time)
      record(checks, 'bar_index', time, expected.index, actual?.index)
      for (const [field, value] of Object.entries(expected.bar)) record(checks, field, time, value, actual?.bar[field])
      for (const [field, value] of Object.entries(expected.values)) record(outputs, field, time, value, actual?.values[field])
    }
    for (const title of plots) record(outputs, 'plot.' + title, time, expected.values[title], plotByTime[title].get(time))
  }
  return {status:run.status, totals:totals(Object.values(outputs)), outputs, context:totals(Object.values(checks)), checks}
}

function inputsFor(sample, lookup) {
  const {spec, native, modern} = sample
  const bars = lookup.get(`2330-${spec.timeframe}`).filter(bar => bar.time >= spec.first && bar.time <= spec.last)
  const byTime = new Map(bars.map((bar, index) => [bar.time, {bar,index}]))
  const matches = new Set(), checks = {}
  for (const {bar, index} of native.rows) {
    const actual = byTime.get(bar.time)
    const fields = Object.keys(bar)
    for (const field of fields) record(checks, field, bar.time, bar[field], actual?.bar[field])
    if (modern) record(checks, 'bar_index', bar.time, index, actual?.index)
    if (actual && (!modern || index === actual.index) && fields.every(field => sameNumericValue(bar[field], actual.bar[field]))) {
      matches.add(bar.time)
    }
  }
  // Only the legacy barssince(close < 0) expressions read prior bars. No
  // preceding event exists in either complete replay window for this input.
  assert.ok(bars.every(bar => bar.close > 0) && native.rows.every(({bar}) => bar.close > 0))
  return {bars, matches, checks}
}

async function replayShort(page, sample, bars, calendars) {
  const {spec, source, expected, native} = sample
  const run = await executeChart(page, source, bars, marketOf(spec), false, [], [], [], 'static', {}, [], {calendars,logs:true})
  if (run.status !== 'model') return {status:run.status,message:run.message}
  const actual = pineMessages(run.logs, /^TWFOR(?:STATE|DIAG(?:VAL)?)~/)
  const checks = {}
  for (const [i, message] of expected.entries()) {
    const index = Number(message.split('~')[message.startsWith('TWFORDIAG~') ? 2 : 1])
    record(checks, message.split('~')[0], native.rows[index].bar.time, message, actual[i])
  }
  return {status:run.status, rows:actual.length, totals:totals(Object.values(checks)), checks}
}

async function main() {
  const [preview, report, receipt, baselinePath] = process.argv.slice(2)
  assert.ok(preview && report, 'Pass the preview and report paths')
  const rawManifest = await read(fixture), manifest = JSON.parse(rawManifest)
  const inputs = {native:sha(rawManifest)}
  const samples = await Promise.all(manifest.captures.map(async spec => {
    const program = manifest.sources[spec.program]
    const {raw, source} = await captureFiles({...spec, program})
    const modern = spec.fileKind === 'Pine Logs'
    const native = modern ? parseLogs(messagesFromCSV(raw.toString('utf8'))) : {
      rows:parseChartExport(raw, legacyPlots, {allowExtra:true}).map(({bar,values}) => ({bar,
        values:Object.fromEntries(legacyPlots.map((title, i) => [title, values[i]]))})),
    }
    const {rows} = native
    assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [spec.rows,spec.first,spec.last], spec.id)
    if (modern) {
      assert.deepEqual(native.metadata, spec.metadata)
      assert.ok(rows.every((row, i) => row.index === i))
    }
    return {spec, source, native, modern}
  }))
  const calendarBytes = await read('pine-site-calendar-multiples-20261124.json')
  const calendar = JSON.parse(calendarBytes), calendars = Object.groupBy(calendar, row => row.date.slice(0,4))
  inputs.calendar = sha(calendarBytes)
  const site = receipt && await siteArchive(JSON.parse(await read('pine-tv-taiwan-lower-timeframes-20261124.json')), receipt, inputs, calendar,
    {fullDaily:true})
  const referenceOf = name => {
    const reference = samples.find(({spec}) => spec.id === name)
    assert.ok(reference,name)
    return reference
  }
  await withPineBrowser(preview, async (page, runtime_sha256) => {
    const cases = []
    for (const sample of samples) {
      const {spec, native} = sample
      const parity = await replay(page, sample, native.rows.map(row => row.bar), calendars)
      let siteParity
      if (site) {
        const {bars, matches, checks} = inputsFor(sample, site.lookup)
        siteParity = {bars:bars.length, matching:matches.size, inputs:checks,
          ...await replay(page, sample, bars, calendars, ({bar}) => matches.has(bar.time))}
      }
      cases.push({id:spec.id, native:parity, site:siteParity})
      console.log(JSON.stringify({id:spec.id, native:parity.totals ?? parity,
        site:siteParity && {matching:siteParity.matching, ...(siteParity.totals ?? {status:siteParity.status,message:siteParity.message})}}))
    }
    const shortCases = []
    for (const spec of manifest.shortCaptures) {
      const {raw, source} = await captureFiles({...spec,program:manifest.sources[spec.program]})
      const reference = referenceOf(spec.reference)
      const rows = reference.native.rows.slice(-spec.times.length).map((row,index) => ({...row,index}))
      assert.deepEqual(rows.map(row=>row.bar.time),spec.times,spec.id)
      const sample = {...reference, source, native:{rows}, expected:messagesFromCSV(raw.toString('utf8')),
        spec:{...reference.spec,first:spec.times[0],last:spec.times.at(-1)}}
      const native = await replayShort(page, sample, rows.map(row=>row.bar), calendars)
      let siteParity
      if (site) {
        const {bars,matches,checks} = inputsFor(sample,site.lookup)
        siteParity = {matching:matches.size,inputs:checks,...(matches.size === rows.length ?
          await replayShort(page,sample,bars,calendars) : {status:'inputs'})}
      }
      shortCases.push({id:spec.id,native,site:siteParity})
      console.log(JSON.stringify({id:spec.id,native:native.totals ?? native,site:siteParity?.totals ?? siteParity?.status}))
    }
    const diagnostics = []
    for (const spec of manifest.diagnostics) {
      const sample = referenceOf(spec.reference ?? '2330-1D-v6')
      const program = manifest.sources[spec.program]
      const source = (await read(program.file)).toString('utf8').replaceAll('\r\n','\n').trimEnd()
      assert.equal(sha(source), program.sha256)
      const run = await executeChart(page, source, sample.native.rows.slice(-3).map(row => row.bar), marketOf(sample.spec))
      const diagnostic = {id:spec.id, status:run.status, prepared:run.prepared, message:run.message ?? null, expected:spec,
        matched:run.status === 'diagnostic' && run.prepared === (spec.type === 'runtime') && run.message.includes(spec.message)}
      diagnostics.push(diagnostic)
      console.log(JSON.stringify(diagnostic))
    }
    const summary = {
      native:totals(cases.flatMap(row => row.native.totals ? [row.native.totals] : [])),
      site:totals(cases.flatMap(row => row.site?.totals ? [row.site.totals] : [])),
      shortNative:totals(shortCases.flatMap(row => row.native.totals ? [row.native.totals] : [])),
      shortSite:totals(shortCases.flatMap(row => row.site?.totals ? [row.site.totals] : [])),
      diagnostics:diagnostics.filter(row => row.matched).length,
    }
    const previous = baselinePath && JSON.parse(await readFile(baselinePath,'utf8'))
    const baseline = previous ? {runtime_sha256:previous.runtime_sha256, summary:previous.summary,
      cases:previous.cases.map(row => ({id:row.id,native:row.native.totals ?? row.native,site:row.site?.totals})),
      shortCases:previous.shortCases,diagnostics:previous.diagnostics} : undefined
    await writeFile(report, JSON.stringify({runtime_sha256,inputs,summary,cases,shortCases,diagnostics,baseline},null,2)+'\n')
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
