// node --experimental-strip-types scripts/pine-taiwan-vwap.cjs <preview> <report> <API receipt> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { reportFeed } = require('./pine-taiwan-hour-data.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-vwap-20261125.json'
const barFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const legacyTitles = { bare: 'Legacy VWAP bare', source: 'Legacy VWAP source', volume: 'Legacy VWAP volume' }
const contextTitles = { named: 'Context VWAP named', previous: 'Context VWAP previous', daily: 'Context VWAP daily', volume: 'Context VWAP volume' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFile(join(replayInputs, file))
const byTime = bars => new Map(bars.map(bar => [bar.time, bar]))
const stamp = date => Date.parse(date + 'T00:00:00+08:00')
const quote = (bar, fields = barFields) => fields.map(field => bar?.[field])

function value(text) {
  if (text === 'NaN' || text === '∅') return null
  const parsed = Number(text)
  assert.ok(text && Number.isFinite(parsed), 'Unexpected Pine log value ' + text)
  return parsed
}

function parseMessages(messages, spec) {
  const rows = new Map()
  for (const message of messages) {
    const [tag, head, tail, extra] = message.split('|')
    const inputs = head.split(',').map(value), outputs = tail.split(',').map(value)
    assert.deepEqual([tag, inputs.length, outputs.length, extra], [spec.tag, barFields.length, spec.fields.length, undefined])
    const bar = Object.fromEntries(barFields.map((field, i) => [field, inputs[i]]))
    const fields = Object.fromEntries(spec.fields.map((field, i) => [field, outputs[i]]))
    assert.ok(!rows.has(bar.time), spec.id + ' duplicate bar ' + bar.time)
    rows.set(bar.time, { bar, fields })
  }
  return rows
}

function parseDataWindow(lines, spec) {
  const rows = new Map()
  const columns = spec.fields.filter(field => field !== 'volume')
  for (const line of lines) {
    const [date, clock, o, h, l, c, v, ...outputs] = line.split('|')
    const time = Date.parse(date.replace("'26", '2026') + ' ' + clock + ' GMT+0800')
    assert.ok(Number.isSafeInteger(time) && !rows.has(time), line)
    assert.equal(outputs.length, columns.length, spec.id)
    const bar = { time, open: value(o), high: value(h), low: value(l), close: value(c), volume: value(v) }
    const fields = Object.fromEntries(columns.map((field, i) => [field, value(outputs[i])]))
    rows.set(time, { bar, fields: { ...fields, volume: bar.volume } })
  }
  return rows
}

async function original(fixture, spec) {
  const program = fixture.sources[spec.id]
  const source = await read(program.file)
  assert.equal(sha(source), program.sha256, spec.id)
  const expectedHeader = spec.id === 'legacy-implicit' ? /^study\(/ : new RegExp('^//@version=' + program.version + '\\n')
  assert.match(source.toString(), expectedHeader)
  return { source: source.toString(), source_sha256: program.sha256 }
}

async function captured(fixture, spec) {
  const [program, packed] = await Promise.all([original(fixture, spec), read(spec.file)])
  assert.equal(sha(packed), spec.sha256, spec.id)
  const raw = gunzipSync(packed)
  assert.equal(sha(raw), spec.raw_sha256, spec.id)
  const lines = raw.toString().trimEnd().split('\n')
  const rows = spec.kind.startsWith('legacy') ? parseDataWindow(lines, spec) : parseMessages(lines.map(line => {
    const m = /^\[([^\]]+)\]: (.*)$/.exec(line)
    assert.ok(m, line)
    const eventTime = spec.kind === 'lower' ? Number(m[2].split('|')[2].split(',')[0]) : Number(m[2].split('|')[1].split(',')[0])
    assert.equal(Date.parse(m[1]), eventTime, line)
    return m[2]
  }), spec)
  assert.equal(rows.size, spec.rows, spec.id)
  return { spec, rows, ...program }
}

async function hourInputs(fixture, receiptPath, hashes, market) {
  const manifest = await read(fixture.hourProof)
  const proof = JSON.parse(manifest)
  const [snapshot, receipt, { createPineFeed }] = await Promise.all([
    read(proof.site.file), readFile(receiptPath, 'utf8'), import('../web/src/pine-feed.ts'),
  ])
  assert.equal(sha(snapshot), proof.site.sha256)
  const raw = gunzipSync(snapshot)
  assert.equal(sha(raw), proof.site.json_sha256)
  assert.deepEqual([proof.timezone, proof.session, proof.adjustment], [fixture.timezone, fixture.session, fixture.adjustment])
  const warmupSpec = proof.captures.find(item => item.id === fixture.hourWarmup.capture)
  assert.deepEqual([warmupSpec.symbol, warmupSpec.timeframe], [fixture.symbol, '60'])
  const warmupPacked = await read(warmupSpec.file), warmupCSV = gunzipSync(warmupPacked)
  assert.equal(sha(warmupPacked), warmupSpec.sha256)
  assert.equal(sha(warmupCSV), warmupSpec.csv_sha256)
  hashes.hour_native = sha(manifest)
  hashes.hour_site = sha(snapshot)
  hashes.hour_warmup = sha(warmupPacked)
  hashes.hour_api = sha(receipt.split(/\r?\n/).filter(line => line.includes('PINE_HOUR_API ')).sort().join('\n'))
  const [start, through] = fixture.hourWindow.map(stamp)
  const warmupStart = stamp(fixture.hourWarmup.date)
  const warmupNative = parseChartExport(warmupCSV, ['TWH_end'], { allowExtra: true })
    .filter(({ bar }) => bar.time >= warmupStart && bar.time < warmupStart + 86_400_000)
    .map(({ bar, values }) => ({ ...bar, closeTime: values[0] }))
  assert.ok(warmupNative.length > 0)
  const feed = reportFeed(JSON.parse(raw), proof, receipt, createPineFeed)
  try {
    const context = { ...market, timeframe: '60' }
    const bars = (await feed.loadRange(context, {})).filter(bar => bar.time >= warmupStart && bar.time < through + 86_400_000)
    const warmup = bars.filter(bar => bar.time < start)
    const compared = bars.filter(bar => bar.time >= start)
    assert.deepEqual(warmup.map(bar => quote(bar)), warmupNative.map(bar => quote(bar)), 'Native and site hourly warmup')
    assert.ok(compared.length > 0 && bars.every(bar => !bar.forming), 'Historical site hours')
    return { market: context, bars, compared, warmup: warmupNative }
  } finally {
    feed.destroy()
  }
}

function verifyInputs(sample, data) {
  const { spec, rows } = sample
  const { hours, days } = data
  const source = spec.kind === 'daily' ? days : hours
  const fields = spec.kind.startsWith('legacy') ? barFields.filter(field => field !== 'closeTime') : barFields
  assert.deepEqual([...rows.keys()], [...source.keys()], spec.id + ' timestamps')
  for (const [time, row] of rows) {
    assert.deepEqual(quote(row.bar, fields), quote(source.get(time), fields), spec.id + ' independent site bar ' + time)
    if (spec.kind === 'lower') {
      const parent = days.get(row.fields.parent), child = source.get(time)
      assert.ok(parent && parent.time <= child.time && child.closeTime <= parent.closeTime, spec.id + ' parent ' + time)
    }
  }
}

async function replay(page, sample, daily, hourly, calendars, replayAt) {
  const { spec, source, source_sha256, rows } = sample
  const { kind, id, version } = spec
  const legacy = kind.startsWith('legacy'), lower = kind === 'lower'
  const context = spec.timeframe === '60' ? hourly : daily
  const feeds = kind === 'hour' || kind === 'legacy-context'
    ? ['1D', 'D'].map(timeframe => ({ ...daily.market, timeframe, bars: daily.bars }))
    : lower ? [{ ...hourly.market, bars: hourly.bars }] : []
  const titles = kind === 'legacy-context' ? contextTitles : legacyTitles
  const charts = legacy ? Object.values(titles) : [lower ? 'Hour count' : 'vwap']
  const run = await executeChart(page, source, context.bars, context.market, false, charts, feeds, [], 'static', {}, [], {
    calendars, logs: !legacy, reads: feeds.length > 0, replayStartAt: replayAt,
  })
  const result = { id, version, source_sha256, nativeBars: rows.size, status: run.status, prepared: run.prepared,
    message: run.message, reads: run.reads }
  if (run.status !== 'model') return result
  const checks = {}, plots = Object.fromEntries(charts.map(title => [title, byTime(run.plots[title] ?? [])]))
  if (legacy) {
    for (const [time, { fields }] of rows) for (const [field, title] of Object.entries(titles))
      record(checks, 'plot.' + field, time, fields[field], plots[title].get(time)?.value)
  } else {
    const actual = parseMessages(pineMessages(run.logs, new RegExp('^' + spec.tag + '\\|')), spec)
    for (const time of actual.keys()) if (!rows.has(time)) record(checks, 'log.unexpected', time, false, true)
    const parents = new Map()
    for (const [time, { bar, fields }] of rows) {
      const local = actual.get(time)
      record(checks, 'log.present', time, true, !!local)
      for (const field of barFields) record(checks, 'log.' + field, time, bar[field], local?.bar[field])
      for (const field of spec.fields) record(checks, 'value.' + field, time, fields[field], local?.fields[field])
      if (lower) parents.set(fields.parent, fields.count)
      else record(checks, 'plot.vwap', time, fields.a, plots.vwap.get(time)?.value)
    }
    for (const [time, count] of parents) record(checks, 'plot.hourCount', time, count, plots['Hour count'].get(time)?.value)
  }
  return { ...result, checks, totals: totals(Object.values(checks)) }
}

async function main() {
  const [dist, out, receipt, previous] = process.argv.slice(2)
  assert.ok(dist && out && receipt, 'Pass a preview build, report path and site API receipt')
  const { native: fixture, inputs, bars, market, calendars } = await loadStrategyInputs(fixtureName, receipt)
  const daily = { bars, market }
  const [hourly, samples, diagnostics, named] = await Promise.all([
    hourInputs(fixture, receipt, inputs, market),
    Promise.all(fixture.captures.map(spec => captured(fixture, spec))),
    Promise.all(fixture.diagnostics.map(async spec => ({
      ...spec, version: fixture.sources[spec.id].version, ...await original(fixture, spec),
    }))),
    Promise.all(fixture.named.map(async spec => ({ ...spec, ...await original(fixture, spec) }))),
  ])
  const siteInputs = { hours: byTime(hourly.compared), days: byTime(bars) }
  for (const sample of samples) verifyInputs(sample, siteInputs)
  const before = previous && previous !== '--baseline' ? JSON.parse(await readFile(previous, 'utf8')) : undefined
  if (before) assert.deepEqual(before.inputs, inputs, 'Baseline and current inputs must match')
  const replayAt = stamp(fixture.captured) + 20 * 3_600_000
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = [], rejections = [], namedCalls = []
    for (const sample of samples) {
      const row = await replay(page, sample, daily, hourly, calendars, replayAt)
      cases.push(row)
      console.log(JSON.stringify({ id: row.id, status: row.status, totals: row.totals, message: row.message,
        differences: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences)
          .map(([field, check]) => [field, check.differences, check.examples[0]]) }))
    }
    for (const { source, ...spec } of diagnostics) {
      const run = await executeChart(page, source, hourly.bars, hourly.market)
      const expected = '第 ' + spec.line + ' 行，第 ' + spec.column + ' 欄：' + spec.diagnostic +
        (spec.code ? ' (' + spec.code + ')' : '')
      const wrapper = 'Pine Script v' + spec.version + ' Error at @L' + spec.line + ':C' + (spec.column - 1) + ': '
      const sameRejection = run.status === 'diagnostic' && !run.prepared && !run.rendered &&
        run.message?.replace(wrapper, '') === expected
      const row = { ...spec, status: run.status, prepared: run.prepared, rendered: run.rendered, message: run.message, sameRejection }
      rejections.push(row)
      console.log(JSON.stringify(row))
    }
    for (const { source, ...spec } of named) {
      const { status, prepared, message } = await executeChart(page, source, hourly.bars, hourly.market)
      const row = { ...spec, status, prepared, message }
      namedCalls.push(row)
      console.log(JSON.stringify(row))
    }
    const summary = { ...totals(cases.flatMap(c => c.totals ? [c.totals] : [])), captures: cases.length,
      matched: cases.filter(c => c.totals?.compared && !c.totals.differences).length,
      rejected: rejections.filter(c => c.sameRejection).length,
      named: namedCalls.filter(c => c.status === 'model').length,
      dailyBars: bars.length, hourBars: hourly.compared.length, warmupHours: hourly.warmup.length }
    const passed = summary.matched === cases.length && summary.rejected === rejections.length && summary.named === namedCalls.length
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary }
    await writeFile(out, JSON.stringify({ fixture: fixtureName, inputs, runtime_sha256, baseline, warmup: hourly.warmup,
      cases, rejections, namedCalls, summary, passed }, null, 2) + '\n')
    console.log(JSON.stringify({ summary, passed }))
    if (!passed && previous !== '--baseline') process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
