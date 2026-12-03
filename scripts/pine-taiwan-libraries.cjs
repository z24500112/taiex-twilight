// Usage: node --experimental-strip-types scripts/pine-taiwan-libraries.cjs <preview> <report> [minute API test log] [baseline report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { captureFiles, marketOf, record, totals } = require('./pine-taiwan-earnings.cjs')
const { parseLogs: parseIntrabars, siteArchive } = require('./pine-taiwan-lower-timeframes.cjs')
const { auditRows } = require('./pine-taiwan-zigzag-inputs.cjs')

const manifest = 'pine-tv-taiwan-library-20261124.json'
const priceFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const relativeFields = ['cumulative', 'weeklyCumulative', 'timeframeOverload', 'anchorOverload', 'nonCumulative',
  'independentClose', 'weeklyAverage', 'relativeVolume']
const taFields = ['emaDynamic', 'emaOther', 'donchianHigh', 'donchianLow', 'donchianMid', 'currentVolume',
  'volumeAverage', 'volumeRatio', 'stepVolume', 'stepAverage', 'stepRatio', 'up', 'down', 'delta',
  'dailyOpen', 'dailyHigh', 'dailyLow', 'dailyClose', 'weeklyOpen', 'weeklyHigh', 'weeklyLow', 'weeklyClose']
const searchFields = ['target', 'exact', 'leftmost', 'rightmost', 'withNaExact', 'withNaLeftmost', 'withNaRightmost',
  'emptyExact', 'emptyLeftmost', 'emptyRightmost', 'intLeftmost', 'intRightmost']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))

// Replace complete, independently logged half-hour windows. A minute present
// in only one native snapshot must not leak into the other snapshot's replay.
async function nativeMinuteRevisions() {
  const revisions = []
  for (const [name, format] of [['inputs','ZZ30'], ['revisions','ZZ3BAR']]) {
    const file = 'pine-tv-taiwan-zigzag-' + name + '-20261126.json'
    const fixture = JSON.parse(await read(file))
    assert.deepEqual([fixture.symbol, fixture.session, fixture.timeframe, fixture.adjustDividends],
      ['TWSE_DLY:2330','regular','30',false])
    const ref = fixture.minuteAudit ?? fixture.logs
    const raw = gunzipSync(await read(ref.file))
    assert.equal(sha(raw), ref.csv_sha256)
    const {groups} = auditRows(messagesFromCSV(raw.toString('utf8')), format)
    const parents = [...groups.values()]
    const minutes = parents.flatMap(parent => parent.minutes)
    assert.deepEqual([groups.size, minutes.length, parents[0].bar.time, parents.at(-1).bar.time],
      [ref.parents, ref.minutes, fixture.first, fixture.last])
    revisions.push({file: ref.file, sha256: ref.csv_sha256, parents, minutes})
  }
  return revisions
}

function numericRow(raw, fields) {
  const values = raw.split(',').map(cell => cell === 'NaN' ? null : Number(cell))
  assert.equal(values.length, fields.length)
  assert.ok(values.every(value => value === null || Number.isFinite(value)))
  return Object.fromEntries(fields.map((field, i) => [field, values[i]]))
}

function parse(logs, family) {
  const tag = family === 'ta' ? 'TWLIB' : family === 'relative' ? 'TWRV' : 'TWSEARCH'
  const fields = family === 'ta' ? taFields : family === 'relative' ? relativeFields : searchFields
  let metadata
  const rows = new Map()
  for (const log of logs) {
    const [kind, ...parts] = log.split('~')
    if (kind === tag + 'META') {
      assert.equal(metadata, undefined)
      metadata = parts
    } else if (kind === tag) {
      assert.equal(parts.length, 3)
      const bar = numericRow(parts[1], priceFields)
      const index = Number(parts[0])
      assert.ok(Number.isSafeInteger(index) && bar.closeTime > bar.time && !rows.has(bar.time))
      rows.set(bar.time, { index, bar, values: numericRow(parts[2], fields) })
    }
  }
  return { metadata, rows }
}

async function replay(page, sample, libraries, bars, calendars, { same = () => true, feeds = [] } = {}) {
  const { spec, source, native } = sample
  const market = marketOf({ ...spec, currency: 'TWD', mintick: spec.symbol.endsWith(':2330') ? 5 : 0.05 })
  const outcome = await executeChart(page, source, bars, market, false, [], feeds, [], 'static', {}, [], { libraries, calendars, logs: true, reads: true })
  if (outcome.status !== 'model') return { status: outcome.status, message: outcome.message, reads: outcome.reads }
  const parsed = parse(pineMessages(outcome.logs, /^TW(?:RV|SEARCH|LIB)(?:META)?~/), spec.family)
  const checks = {}, settings = {}
  record(settings, 'metadata', spec.last, native.metadata.join('~'), parsed.metadata?.join('~'))
  for (const [time, row] of native.rows) {
    if (!same(row)) continue
    const actual = parsed.rows.get(time)
    const values = actual && { ...actual.bar, ...actual.values }
    record(checks, 'bar_index', time, row.index, actual?.index)
    for (const [field, value] of Object.entries({ ...row.bar, ...row.values })) {
      record(checks, field, time, value, values?.[field])
    }
  }
  return { status: 'model', totals: totals(Object.values(checks)), rows: parsed.rows.size, checks, settings, reads: outcome.reads }
}

async function main() {
  const [preview, report, receipt, baselinePath] = process.argv.slice(2)
  assert.ok(preview && report, 'Pass the preview and report paths')
  const manifestBytes = await read(manifest), fixture = JSON.parse(manifestBytes)
  const info = fixture.sources[fixture.library]
  const source = (await read(info.file)).toString('utf8').replaceAll('\r\n', '\n').trimEnd()
  assert.equal(sha(source), info.sha256)
  const libraries = [{ author: info.author, name: info.name, version: info.version, source }]
  const relative = JSON.parse(await read('pine-tv-taiwan-relative-v3-20261127.json'))
  const ta = await read(relative.publicTa.file)
  assert.equal(sha(ta), relative.publicTa.sha256)
  const v3 = await readFile(path.join(__dirname, '../internal/httpapi/pine_libraries/RelativeValue-3-compat.pine'), 'utf8')
  libraries.push({author: 'TradingView', name: 'ta', version: 14, source: ta.toString('utf8')},
    {author: 'TradingView', name: 'RelativeValue', version: 3, source: v3})
  const samples = await Promise.all(fixture.captures.map(async spec => {
    const { raw, source } = await captureFiles({ ...spec, program: fixture.sources[spec.program] })
    const native = parse(messagesFromCSV(raw.toString('utf8')), spec.family)
    const rows = [...native.rows.values()]
    assert.deepEqual(native.metadata, spec.metadata)
    assert.deepEqual([rows[0].bar.time, rows.at(-1).bar.time, rows.length], [spec.first, spec.last, spec.rows], spec.id)
    assert.ok(rows.every(({ index, bar }, i) => index === i && (!i || rows[i - 1].bar.closeTime <= bar.time)))
    return { spec, source, native }
  }))
  const evidence = { native: sha(manifestBytes), library: info.sha256, ta14: sha(ta), relativeValue3: sha(v3), nativeMinutes: {} }
  const beforeBytes = await read('pine-site-taiwan-ta14-20261127-before.json')
  const ta14Before = JSON.parse(beforeBytes)
  for (const key of ['native','ta14','relativeValue3']) assert.equal(ta14Before.inputs[key], evidence[key])
  evidence.ta14Before = sha(beforeBytes)
  const calendarBytes = await read('pine-site-calendar-multiples-20261124.json')
  const calendar = JSON.parse(calendarBytes), calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  evidence.calendar = sha(calendarBytes)
  const lower = JSON.parse(await read('pine-tv-taiwan-lower-timeframes-20261124.json'))
  const site = receipt && await siteArchive(lower, receipt, evidence, calendar,
    { fullDaily: true })
  const cases = []
  const revisions = await nativeMinuteRevisions()
  await withPineBrowser(preview, async (page, runtime_sha256) => {
    for (const sample of samples) {
      const { spec, native } = sample
      if (spec.family === 'ta') {
        const symbol = spec.symbol.split(':').at(-1)
        const minute = lower.captures.find(row => row.symbol === symbol && row.frame === '1' && row.version === 6)
        const {raw} = await captureFiles({...minute, program: lower.sources[minute.version]})
        const child = parseIntrabars(messagesFromCSV(raw.toString('utf8')))
        const minutes = [...child.chart.values()].map(row => row.raw)
        assert.deepEqual([minutes.length, minutes[0].time, minutes.at(-1).time], [minute.bars, minute.first, minute.last])
        evidence.nativeMinutes[symbol] = minute.csv_sha256
        const chart = [...native.rows.values()].map(row => row.bar)
        const feed = bars => [{symbol: spec.symbol, timeframe: '1', bars, symbolInfo: marketOf({...spec, currency:'TWD', mintick:symbol==='2330'?5:0.05}).symbolInfo}]
        const result = await replay(page, sample, libraries, chart, calendars, {feeds: feed(minutes)})
        const detail = {native: result}
        if (symbol === '2330') {
          detail.minuteRevisions = []
          for (const revision of revisions) {
            const inWindow = bar => revision.parents.some(parent => bar.time >= parent.bar.time && bar.time < parent.bar.closeTime)
            const merged = [...minutes.filter(bar => !inWindow(bar)), ...revision.minutes].sort((a,b) => a.time-b.time)
            assert.ok(merged.every((bar,i) => !i || merged[i-1].closeTime <= bar.time))
            const replayed = await replay(page, sample, libraries, chart, calendars, {feeds: feed(merged)})
            detail.minuteRevisions.push({file:revision.file, sha256:revision.sha256, replacedParents:revision.parents.length,
              replacedMinutes:minutes.filter(inWindow).length, suppliedMinutes:revision.minutes.length, replay:replayed})
          }
        }
        if (site) {
          const local = site.lookup.get(symbol + '-' + spec.timeframe).filter(bar => bar.time >= spec.first && bar.time <= spec.last)
          const localMinutes = site.lookup.get(symbol + '-1')
          const quoteEqual = (a, b) => !!a && !!b && priceFields.every(key => sameNumericValue(a[key], b[key]))
          // The imported volume functions calculate inside the requested context.
          // Record differences in the warm-up data as well as the main chart.
          const audit = (expected, actual) => {
            const mismatch = expected.findIndex((bar, i) => !quoteEqual(bar, actual[i]))
            const prefix = mismatch < 0 ? Math.min(expected.length, actual.length) : mismatch
            return {expected: expected.length, actual: actual.length, prefix, ...(prefix < Math.max(expected.length, actual.length) && {
              firstNative: expected[prefix] ?? null, firstSite: actual[prefix] ?? null,
            })}
          }
          const parentAudit = audit(chart, local)
          const childAudit = audit(minutes, localMinutes.filter(bar => bar.time >= minute.first && bar.time <= minute.last))
          detail.site = {parents: parentAudit, requestedMinutes: childAudit,
            replay: await replay(page, sample, libraries, local, calendars, {feeds: feed(localMinutes)})}
        }
        const prior = ta14Before.cases.find(row => row.id === spec.id)
        assert.equal(prior?.status, 'diagnostic')
        assert.equal(prior.message, 'Undeclared identifier "tickPosVol"')
        cases.push({id: spec.id, status: result.status === 'model' ? 'replayed' : result.status, ta14: detail})
        console.log(spec.id, JSON.stringify({native: result.totals ?? result, site: detail.site?.replay.totals}))
        continue
      }
      const bars = [...native.rows.values()].map(row => row.bar)
      const parity = await replay(page, sample, libraries, bars, calendars)
      let siteParity
      if (site) {
        const chart = site.lookup.get(`${spec.symbol.split(':').at(-1)}-${spec.timeframe}`)
          .filter(bar => bar.time >= spec.first && bar.time <= spec.last)
        const equalPrefix = bars.findIndex((bar, i) => !chart[i] || priceFields.some(field => !sameNumericValue(chart[i][field], bar[field])))
        const matching = equalPrefix === -1 ? bars.length : equalPrefix
        const checked = matching ? await replay(page, sample, libraries, chart, calendars, { same: row => row.index < matching }) : { status: 'inputs' }
        const quote = bar => bar ? Object.fromEntries(priceFields.map(field => [field, bar[field]])) : null
        const firstDifferent = equalPrefix < 0 ? undefined : {
          index: equalPrefix, native: quote(bars[equalPrefix]), site: quote(chart[equalPrefix]),
        }
        siteParity = { matching, chartRows: chart.length, firstDifferent, ...checked }
      }
      cases.push({ id: spec.id, native: parity, site: siteParity })
      console.log(JSON.stringify({ id: spec.id, native: parity.totals ?? parity, site: siteParity && [siteParity.matching, siteParity.totals] }))
    }
    const summary = {
      native: totals(cases.flatMap(row => row.native?.totals ? [row.native.totals] : [])),
      site: totals(cases.flatMap(row => row.site?.totals ? [row.site.totals] : [])),
    }
    let baseline
    if (baselinePath) {
      const before = JSON.parse(await readFile(baselinePath, 'utf8'))
      assert.equal(before.inputs.native, evidence.native)
      for (const sample of samples.filter(row => row.spec.family !== 'ta')) {
        const found = cases.find(row => row.id === sample.spec.id)
        assert.equal(found?.native?.status, 'model', found?.native?.message ?? sample.spec.id)
        assert.equal(found.native.rows, sample.spec.rows)
        assert.equal(found.native.settings.metadata.differences, 0)
        assert.equal(found.native.totals.differences, 0)
        if (found.site?.matching) {
          assert.equal(found.site.status, 'model', found.site.message)
          assert.equal(found.site.totals.differences, 0)
        }
      }
      baseline = { runtime_sha256: before.runtime_sha256, cases: before.cases.map(row => ({ id: row.id, status: row.native?.status ?? row.status,
        message: row.native?.message, differences: row.native?.totals?.differences })) }
    }
    await writeFile(report, JSON.stringify({ runtime_sha256, inputs: evidence, cases, summary, baseline }, null, 2) + '\n')
    if (baselinePath) {
      for (const {spec} of samples.filter(sample => sample.spec.family === 'ta')) {
        const {ta14} = cases.find(row => row.id === spec.id)
        // The first 11/26 minute audit reproduces the TSMC parent study.
        // Keep the other snapshots in the report, including all mismatches.
        const matched = spec.symbol === 'TWSE_DLY:2330' ? ta14.minuteRevisions[0].replay : ta14.native
        assert.equal(matched.status, 'model', matched.message)
        assert.equal(matched.rows, spec.rows)
        assert.equal(matched.settings.metadata.differences, 0)
        assert.equal(matched.totals.compared, spec.rows * (1 + priceFields.length + taFields.length))
        assert.equal(matched.totals.differences, 0, spec.id)
      }
    }
    console.log(JSON.stringify(summary))
  })
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
module.exports = { parse, replay }
