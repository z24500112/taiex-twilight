// node --experimental-strip-types scripts/pine-taiwan-volume-periods.cjs <preview> <report> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { siteFeedFromInputs } = require('./pine-taiwan-replay.cjs')

const fixtureName = 'pine-tv-taiwan-volume-periods-20261125.json'
const fields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const legacyFields = fields.filter(field => field !== 'closeTime')
const sha = data => createHash('sha256').update(data).digest('hex')
const read = file => readFile(join(replayInputs, file))
const byTime = bars => new Map(bars.map(bar => [bar.time, bar]))
const quote = (bar, cols = fields) => cols.map(field => bar?.[field])
const columns = (names, values) => Object.fromEntries(names.map((name, i) => [name, values[i]]))

function number(text) {
  if (text === 'NaN' || text === '∅') return null
  assert.ok(text && Number.isFinite(Number(text)), text)
  return Number(text)
}

function group(names, raw, delimiter = ',') {
  const cells = raw.split(delimiter).map(number)
  assert.equal(cells.length, names.length)
  return columns(names, cells)
}

function parseLogs(messages, spec) {
  const rows = new Map()
  for (const line of messages) {
    const [tag, inputs, values, requested, extra] = line.split('|')
    assert.deepEqual([tag, extra], ['TWPV', undefined], spec.id)
    const bar = group(fields, inputs)
    assert.ok(!rows.has(bar.time), spec.id)
    rows.set(bar.time, { bar, values: group(spec.fields, values), requested: group(spec.requested, requested) })
  }
  return rows
}

function parseDataWindow(lines, spec) {
  const rows = new Map()
  for (const line of lines) {
    const [date, o, h, l, c, ...values] = line.split('|')
    const time = Date.parse(date.replace("'26", '2026') + ' 09:00 GMT+0800')
    assert.ok(Number.isSafeInteger(time) && !rows.has(time), spec.id)
    const plotted = group(spec.fields, values.join('|'), '|')
    const bar = { time, open: number(o), high: number(h), low: number(l), close: number(c), volume: plotted.volume }
    rows.set(time, { bar, values: plotted })
  }
  return rows
}

async function checkedSource(manifest, id) {
  const spec = manifest.sources[id], bytes = await read(spec.file)
  assert.equal(sha(bytes), spec.sha256, id)
  assert.equal(bytes.toString().split('\n')[0], '//@version=' + spec.version)
  return { source: bytes.toString(), source_sha256: spec.sha256 }
}

async function nativeSample(manifest, spec) {
  const [program, packed] = await Promise.all([checkedSource(manifest, spec.program), read(spec.file)])
  assert.equal(sha(packed), spec.sha256, spec.id)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw), spec.raw_sha256, spec.id)
  const lines = raw.toString().trimEnd().split('\n')
  const rows = spec.format === 'data-window' ? parseDataWindow(lines, spec) : parseLogs(lines.map(line => {
    const m = /^\[([^\]]+)\]: (TWPV\|(\d+),.+)$/.exec(line)
    assert.ok(m && Date.parse(m[1]) === Number(m[3]), line)
    return m[2]
  }), spec)
  assert.equal(rows.size, spec.rows, spec.id)
  return { spec, rows, ...program }
}

async function historicalBars(proof, symbol, timeframe) {
  const spec = proof.captures.find(c => c.symbol === symbol && c.timeframe === timeframe && c.version === 6)
  assert.ok(spec?.format === 'pine-logs', symbol + ' ' + timeframe)
  const raw = gunzipSync(await read(spec.file))
  assert.equal(sha(raw), spec.csv_sha256, spec.file)
  const rows = messagesFromCSV(raw.toString()).filter(line => line.startsWith('TWM6|'))
    .map(line => group(fields, line.split('|')[1]))
  assert.equal(rows.length, spec.bars, spec.file)
  return { spec, rows }
}

async function matchedInputs(manifest, hashes) {
  const [packed, archive, { createPineFeed }] = await Promise.all([
    read(manifest.site.file), read(manifest.history.file), import('../web/src/pine-feed.ts'),
  ])
  const raw = gunzipSync(packed)
  assert.equal(sha(packed), manifest.site.sha256)
  assert.equal(sha(raw), manifest.site.raw_sha256)
  assert.equal(sha(archive), manifest.history.sha256)
  hashes.site = sha(packed)
  hashes.nativeHistory = sha(archive)
  const site = JSON.parse(raw), prior = JSON.parse(archive)
  assert.equal(site.cutoff, manifest.closedThrough)
  for (const [name, hash] of Object.entries(manifest.site.files))
    assert.equal(sha(site.files[name]), hash, name)
  const projections = [
    [manifest.symbol, '1W', '2021-11-08', 259],
    [manifest.symbol, '1M', '2021-12-01', 59],
    [manifest.requestedSymbol, '1M', '2021-12-01', 59],
  ]
  const byFrame = new Map()
  let calendars
  for (const [symbol, timeframe, begin, count] of projections) {
    const { spec, rows } = await historicalBars(prior, symbol, timeframe)
    assert.deepEqual([spec.timezone, spec.session, spec.currency], [manifest.timezone, manifest.session, manifest.currency])
    const from = Date.parse(begin + 'T00:00:00+08:00')
    const expected = rows.filter(bar => bar.time >= from)
    assert.equal(expected.length, count, symbol + ' ' + timeframe)
    const { feed, calendars: recordedCalendars } = await siteFeedFromInputs(
      async name => site.files[name], { symbol }, createPineFeed, site.cutoff,
    )
    try {
      calendars ??= recordedCalendars
      const market = { symbol, timeframe, session: manifest.session,
        symbolInfo: { ...await feed.lookupSymbolInfo(symbol), mintick: spec.mintick } }
      const actual = (await feed.loadRange(market, {}))
        .filter(bar => bar.time >= from && bar.time <= expected.at(-1).time && !bar.forming)
      assert.deepEqual(actual.map(bar => quote(bar)), expected.map(bar => quote(bar)), symbol + ' ' + timeframe)
      byFrame.set(symbol + '/' + timeframe, { market, bars: actual, indexed: byTime(actual) })
    } finally {
      feed.destroy()
    }
  }
  return { byFrame, calendars }
}

function verifySampleInputs(sample, local, reference) {
  const cols = sample.spec.format === 'data-window' ? legacyFields : fields
  for (const [time, row] of sample.rows) {
    assert.deepEqual(quote(row.bar, cols), quote(local.indexed.get(time), cols), sample.spec.id + ' chart input ' + time)
    if (row.requested) {
      const req = row.requested
      const received = reference.bars.findLast(bar => bar.closeTime <= row.bar.closeTime)
      assert.deepEqual(quote(received), [req.xt, req.xe, req.xo, req.xh, req.xl, req.xc, req.xv],
        sample.spec.id + ' requested input ' + time)
    }
  }
}

async function replay(page, sample, local, reference, calendars) {
  const { spec, source, source_sha256, rows } = sample
  const legacy = spec.format === 'data-window'
  const titles = legacy ? spec.fields.map(field => 'Period ' + field) : ['VWMA fixed']
  const feeds = legacy ? [] : [{ ...reference.market, bars: reference.bars }]
  const result = await executeChart(page, source, local.bars, local.market, false, titles, feeds, [], 'static', {}, [],
    { calendars, logs: !legacy, reads: !legacy })
  const state = { id: spec.id, version: spec.version, source_sha256, timeframe: spec.timeframe,
    comparedBars: rows.size, historyBars: local.bars.length, status: result.status,
    prepared: result.prepared, message: result.message, reads: result.reads }
  if (result.status !== 'model') return state
  const checks = {}, plots = new Map(titles.map(title => [title, byTime(result.plots[title] ?? [])]))
  if (legacy) {
    for (const [time, row] of rows) for (const field of spec.fields)
      record(checks, 'plot.' + field, time, row.values[field], plots.get('Period ' + field).get(time)?.value)
  } else {
    const actual = parseLogs(pineMessages(result.logs, /^TWPV\|/), spec)
    for (const time of actual.keys()) if (!rows.has(time)) record(checks, 'log.unexpected', time, false, true)
    for (const [time, row] of rows) {
      const found = actual.get(time)
      record(checks, 'log.present', time, true, !!found)
      for (const field of fields) record(checks, 'log.' + field, time, row.bar[field], found?.bar[field])
      for (const field of spec.fields) record(checks, 'value.' + field, time, row.values[field], found?.values[field])
      for (const field of spec.requested) record(checks, 'request.' + field, time, row.requested[field], found?.requested[field])
      record(checks, 'plot.fixed', time, row.values.fixed, plots.get('VWMA fixed').get(time)?.value)
    }
  }
  return { ...state, checks, totals: totals(Object.values(checks)) }
}

async function main() {
  const [dist, reportFile, previous] = process.argv.slice(2)
  assert.ok(dist && reportFile, 'Pass a Pine preview and report path')
  const bytes = await read(fixtureName), manifest = JSON.parse(bytes), inputs = { native: sha(bytes) }
  const [{ byFrame, calendars }, samples, badSources] = await Promise.all([
    matchedInputs(manifest, inputs),
    Promise.all(manifest.captures.map(spec => nativeSample(manifest, spec))),
    Promise.all(manifest.diagnostics.map(async spec => ({ ...spec, ...await checkedSource(manifest, spec.id) }))),
  ])
  const cases = [], rejections = []
  const reference = byFrame.get(manifest.requestedSymbol + '/1M')
  const primary = frame => byFrame.get(manifest.symbol + '/' + frame)
  for (const sample of samples) verifySampleInputs(sample, primary(sample.spec.timeframe), reference)
  const before = previous && previous !== '--baseline' ? JSON.parse(await readFile(previous, 'utf8')) : undefined
  if (before) assert.deepEqual(before.inputs, inputs, 'Baseline and current inputs')
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    for (const sample of samples) {
      const row = await replay(page, sample, primary(sample.spec.timeframe), reference, calendars)
      cases.push(row)
      console.log(JSON.stringify({ id: row.id, status: row.status, totals: row.totals, message: row.message,
        differences: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences)
          .map(([field, check]) => [field, check.differences, check.examples[0]]) }))
    }
    for (const { source, ...spec } of badSources) {
      const { bars, market } = primary('1M')
      const result = await executeChart(page, source, bars, market)
      const expected = '第 ' + spec.line + ' 行，第 ' + spec.column + ' 欄：Pine Script v' + spec.version +
        ' Error at @L' + spec.line + ':C' + (spec.column - 1) + ': ' + spec.message
      const sameRejection = result.status === 'diagnostic' && !result.prepared && !result.rendered && result.message === expected
      const row = { ...spec, status: result.status, prepared: result.prepared, rendered: result.rendered,
        actual: result.message, sameRejection }
      rejections.push(row)
      console.log(JSON.stringify(row))
    }
    const summary = { ...totals(cases.flatMap(array => array.totals ? [array.totals] : [])),
      captures: cases.length, matched: cases.filter(row => row.totals?.compared && !row.totals.differences).length,
      rejected: rejections.filter(row => row.sameRejection).length,
      inputs: Object.fromEntries([...byFrame].map(([k, v]) => [k, v.bars.length])) }
    const passed = summary.matched === cases.length && summary.rejected === rejections.length
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary }
    await writeFile(reportFile, JSON.stringify({ fixture: fixtureName, runtime_sha256, inputs, baseline, cases, rejections, summary, passed }, null, 2) + '\n')
    console.log(JSON.stringify({ summary, passed }))
    if (!passed && previous !== '--baseline') process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
