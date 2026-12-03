// Usage: node --experimental-strip-types scripts/pine-taiwan-3321-capital.cjs <preview> <report> [Go test log] [earlier report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { captureFiles, marketOf, record, totals } = require('./pine-taiwan-earnings.cjs')
const { candle, compareBar, feedFiles, testSite, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')

const manifest = 'pine-tv-taiwan-3321-capital-20261124.json'
const priorManifest = 'pine-tv-taiwan-self-actions-20261124.json'
const siteFile = 'pine-site-taiwan-self-actions-20261124.json.gz'
const adjustedFile = 'pine-site-taiwan-3321-adjusted-20261124.json'
const calendarFile = 'pine-site-calendar-multiples-20261124.json'
const officialFile = 'pine-official-taiwan-3321-capital-20261124.json.gz'
const ticker = 'TWSE:3321'
const siteFirst = '2021-08-02'
const carryDate = '2020-11-24'
const priceFields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const priceNames = ['none.on', 'none.off', 'none.filled', 'splits.on', 'splits.off', 'dividends.on', 'dividends.off']
const eventsFields = ['numerator.on', 'numerator.off', 'denominator.on', 'denominator.off', 'numerator.on.filled',
  'numerator.off.filled', 'denominator.on.filled', 'denominator.off.filled', 'gross.on', 'gross.off']
const eventKinds = [['splits', 'numerator', 'Numerator'], ['splits', 'denominator', 'Denominator'], ['dividends', 'gross', 'Gross']]
const modes = ['none', 'splits', 'dividends']
const sha = value => createHash('sha256').update(value).digest('hex')
const read = name => readFile(path.join(replayInputs, name))
const day = ms => new Date(ms + 28_800_000).toISOString().slice(0, 10)
const numeric = token => token === 'NaN' ? null : Number(token)
const allChecks = checks => totals(Object.values(checks))

function sampleRows(logs) {
  const rows = new Map()
  for (const log of logs) {
    if (!log.startsWith('TW3321~')) continue
    const [, chartText, ...parts] = log.split('~')
    assert.equal(parts.length, priceNames.length + 1)
    const chart = candle(chartText)
    const events = parts.pop().split(',').map(numeric)
    assert.ok(chart && !rows.has(chart.time))
    assert.equal(events.length, eventsFields.length)
    assert.ok(events.every(value => value === null || Number.isFinite(value)))
    rows.set(chart.time, { chart, prices: parts.map(candle), events })
  }
  return rows
}

async function originalSamples(fixture) {
  const { raw: anchored } = await captureFiles({ ...fixture.anchors, program: fixture.anchors.source })
  const anchorRows = sampleRows(messagesFromCSV(anchored.toString()))
  assert.equal(anchorRows.size, fixture.anchors.rows)
  return Promise.all(fixture.captures.map(async spec => {
    const { raw, source } = await captureFiles({ ...spec, program: fixture.sources[spec.version] })
    const logs = messagesFromCSV(raw.toString()), rows = sampleRows(logs), times = [...rows.keys()]
    const identity = ['TW3321META', spec.symbol, spec.version === 5 ? 'D' : spec.timeframe, fixture.timezone, fixture.session, 'stock', 'true']
    assert.equal(logs.at(-1), [...identity, spec.lastChartOpen].join('~'))
    assert.deepEqual([times.length, times[0], times.at(-1)], [spec.rows, spec.first, spec.last], spec.id)
    let anchors = []
    if (spec.id === fixture.anchors.id) {
      assert.deepEqual([...anchorRows].filter(([time]) => rows.has(time)), [...rows])
      anchors = [...anchorRows.values()].filter(row => fixture.anchors.days.includes(day(row.chart.time))).map(row => row.chart)
      for (const session of fixture.anchors.days) assert.ok(anchors.some(bar => day(bar.time) === session))
    }
    return { rows, source, spec, identity, anchors }
  }))
}

async function originalDailyPrices(prior, cases) {
  const spec = prior.captures.find(c => c.id === '3321-1D-v6-history')
  const { raw } = await captureFiles({ ...spec, program: prior.sources[spec.program] })
  const prices = modes.map(() => new Map())
  for (const log of messagesFromCSV(raw.toString())) {
    if (!log.startsWith('TWSELF~')) continue
    for (const [i, text] of log.split('~').slice(2, 5).entries()) {
      const bar = candle(text)
      assert.ok(bar && !prices[i].has(bar.time), log)
      prices[i].set(bar.time, bar)
    }
  }
  // The extended earlier run provides every daily source bar, including
  // intra-period bars not selected by the new weekly and monthly scripts.
  for (const sample of cases.filter(c => c.spec.timeframe === '1D')) {
    for (const { prices: observed } of sample.rows.values()) {
      for (const [i, index] of [0, 3, 5].entries()) {
        const quote = observed[index]
        if (quote) assert.deepEqual(prices[i].get(quote.time), quote, sample.spec.id)
      }
    }
  }
  return new Map(modes.map((mode, index) => [symbolWithMode(ticker, mode), [...prices[index].values()]]))
}

async function referenceEvents(fixture) {
  const results = await Promise.all(fixture.history.captures.map(async spec => {
    const { raw } = await captureFiles({ ...spec, program: fixture.history.source })
    const logs = messagesFromCSV(raw.toString())
    assert.equal(logs.length, spec.rows)
    return logs.map(line => {
      const [tag, symbol, frame, stamp, end, cells] = line.split('~')
      assert.deepEqual([tag, symbol, frame], ['TW3321HISTORY', spec.symbol, spec.timeframe])
      return { time: Number(stamp), barEnd: Number(end), values: cells.split(',').map(numeric) }
    })
  }))
  const sparse = results[0].filter(row => day(row.time) >= carryDate && row.values[0] !== null)
  assert.deepEqual(sparse.map(row => day(row.time)), [carryDate, '2023-08-24', '2023-11-28', '2025-09-08', '2025-12-05'])
  const items = [0, 2].map(i => sparse.map(row => ({ time: row.time, openTime: row.time, closeTime: row.time + 16_200_000,
    availableAt: row.time, value: row.values[i] })))
  return { results, feeds: asEvents({ Numerator: items[0], Denominator: items[1], Gross: [] }) }
}

function asEvents(api) {
  return eventKinds.map(([kind, field, key]) => {
    assert.ok(Array.isArray(api[key]), key)
    return { ticker, kind, field, dataset: { items: api[key], unit: kind === 'splits' ? 'ratio' : 'TWD/share' } }
  })
}

async function replay(page, sample, fixture, feeds, calendars, eventFeeds, eventsOnly = false) {
  const { spec, source, rows, identity } = sample
  const market = marketOf({ ...fixture, ...spec, currency: 'TWD', mintick: 0.05 })
  const events = {}, prices = {}, windows = []
  for (const [i, [from, to]] of fixture.windows.entries()) {
    const segment = [...rows.values()].filter(row => day(row.chart.time) >= from && day(row.chart.time) < to)
    assert.ok(segment.length > 1)
    const context = sample.anchors.filter(bar => day(bar.time) === fixture.anchors.days[i])
    const chart = [...context, ...segment.map(row => row.chart)]
    // The two logging windows have an omitted middle section. Run them
    // separately so the second window has no synthetic gap in the chart.
    const run = await executeChart(page, source, chart, market, false, [], feeds, eventFeeds, 'static', {}, [], { calendars, logs: true })
    if (run.status !== 'model') return { status: run.status, message: run.message, from }
    const logs = pineMessages(run.logs, /^TW3321(?:META)?~/), actual = sampleRows(logs)
    assert.deepEqual([...actual.keys()], segment.map(row => row.chart.time), `${spec.id} ${from}`)
    const first = segment[0].chart.time, last = chart.at(-1).time
    const beforeWindow = allChecks(events)
    record(events, 'metadata', last, [...identity, last].join('~'), logs.find(line => line.startsWith('TW3321META~')))
    for (const expected of segment) {
      const time = expected.chart.time, observed = actual.get(time)
      for (const [i, name] of eventsFields.entries()) record(events, name, time, expected.events[i], observed.events[i])
      if (eventsOnly) continue
      compareBar(prices, 'chart', time, expected.chart, observed.chart)
      for (const [i, name] of priceNames.entries()) compareBar(prices, name, time, expected.prices[i], observed.prices[i])
    }
    windows.push({ from, toExclusive: to, first, last, bars: segment.length, warmupBars: context.length,
      eventDifferences: allChecks(events).differences - beforeWindow.differences })
  }
  return { status: 'model', windows, events, eventTotals: allChecks(events), ...(eventsOnly ? {} : { prices, priceTotals: allChecks(prices) }) }
}

async function priceEvidence(siteFeed, daily, horizon) {
  const actual = await Promise.all(modes.map(mode => siteFeed.loadRange({ symbol: symbolWithMode(ticker, mode), timeframe: '1D' },
    { from: Date.parse(`${siteFirst}T09:00:00+08:00`), to: horizon })))
  const byTime = actual.map(items => new Map(items.map(bar => [bar.time, bar])))
  const raw = {}, checks = {}
  const expected = modes.map(mode => new Map(daily.get(symbolWithMode(ticker, mode)).map(bar => [bar.time, bar])))
  let matches = 0
  for (const [time, ref] of expected[0]) {
    const local = byTime[0].get(time)
    compareBar(raw, 'unadjusted', time, ref, local)
    if (!local || !priceFields.every(field => sameNumericValue(ref[field], local[field]))) continue
    matches++
    compareBar(checks, 'splits', time, expected[1].get(time), byTime[1].get(time))
    compareBar(checks, 'dividends', time, expected[2].get(time), byTime[2].get(time))
  }
  return { matches, raw, checks, totals: allChecks(checks) }
}

function adjustmentRatios(daily, api, snapshot, adjustedSnapshot) {
  const raw = daily.get(symbolWithMode(ticker, 'none')), split = daily.get(symbolWithMode(ticker, 'splits'))
  const adjusted = new Map(split.map(bar => [bar.time, bar]))
  const siteRaw = new Map(snapshot?.daily['3321'].map(bar => [bar.date, bar]))
  const stored = new Map(adjustedSnapshot?.rows.map(row => [row.date, row.payload.close]))
  const changes = ['2023-08-31', '2023-11-28', '2025-09-15', '2025-12-05'].map(date => {
    const i = raw.findIndex(bar => day(bar.time) === date)
    const [prior, effective] = raw.slice(i - 1, i + 1)
    assert.ok(i > 0 && effective.volume && prior.volume, date)
    const ratio = bar => bar.volume / adjusted.get(bar.time).volume
    const tradingView = ratio(prior) / ratio(effective)
    const site = api?.Splits.find(row => row.date === date)?.price
    const previousDailyBar = day(prior.time)
    let storedPriceRatio
    if (adjustedSnapshot) {
      assert.ok(stored.get(previousDailyBar) > 0 && stored.get(date) > 0, date)
      assert.ok(sameNumericValue(prior.close, siteRaw.get(previousDailyBar)?.close), previousDailyBar)
      assert.ok(sameNumericValue(effective.close, siteRaw.get(date)?.close), date)
      storedPriceRatio = (stored.get(previousDailyBar) / prior.close) / (stored.get(date) / effective.close)
    }
    return { date, previousDailyBar, tradingView, storedPriceRatio,
      ...(site === undefined ? {} : { site, absoluteDifference: Math.abs(site - tradingView) }) }
  })
  return changes
}

async function main() {
  const [preview, destination, goLog, earlierReport] = process.argv.slice(2)
  assert.ok(preview && destination, 'Pass the preview and a report path')
  const [manifestBytes, priorBytes, calendarBytes] = await Promise.all([read(manifest), read(priorManifest), read(calendarFile)])
  const fixture = JSON.parse(manifestBytes), prior = JSON.parse(priorBytes), calendar = JSON.parse(calendarBytes)
  const cases = await originalSamples(fixture)
  const [daily, reference] = await Promise.all([originalDailyPrices(prior, cases), referenceEvents(fixture)])
  const feeds = feedFiles(daily, { timeframe: '1D' }, fixture)
  const calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  const inputs = { manifest: sha(manifestBytes), prior: sha(priorBytes), calendar: sha(calendarBytes) }
  let api, independent, snapshot, adjustedSnapshot
  if (goLog) {
    const [receipt, siteBytes, records, adjusted, official, terms, revisions, { createPineFeed }] = await Promise.all([
      readFile(goLog, 'utf8'), read(siteFile), read('pine-site-taiwan-3321-capital-20261124.json'), read(adjustedFile), read(officialFile),
      readFile('internal/httpapi/pine_share_dividends.json'),
      readFile('internal/httpapi/pine_equity_revisions.json'), import('../web/src/pine-feed.ts'),
    ])
    const captured = /PINE_3321_CAPITAL_API (\{[^\r\n]+\})/.exec(receipt)
    assert.ok(captured, 'Run the isolated Go TestPine3321CapitalActionHistory first')
    assert.equal(/PINE_3321_CAPITAL_INPUT ([0-9a-f]{64})/.exec(receipt)?.[1], sha(records), 'Go endpoint input mismatch')
    api = JSON.parse(captured[1])
    snapshot = JSON.parse(gunzipSync(siteBytes))
    assert.equal(snapshot.first, siteFirst)
    adjustedSnapshot = JSON.parse(adjusted)
    assert.equal(adjustedSnapshot.rows.length, 8)
    assert.equal(JSON.parse(revisions).history_archives[ticker], sha(official))
    const site = testSite(createPineFeed, snapshot, calendar, { [ticker]: api }, snapshot.daily)
    try { independent = await priceEvidence(site, daily, Date.parse(`${snapshot.cutoff}T13:25:00+08:00`)) }
    finally { site.destroy() }
    Object.assign(inputs, { site: sha(siteBytes), records: sha(records), adjusted: sha(adjusted), exchange: sha(official), terms: sha(terms), revisions: sha(revisions) })
  }
  const results = []
  await withPineBrowser(preview, async (page, runtime_sha256) => {
    for (const sample of cases) {
      const native = await replay(page, sample, fixture, feeds, calendars, reference.feeds)
      const site = api && await replay(page, sample, fixture, feeds, calendars, asEvents(api), true)
      results.push({ id: sample.spec.id, bars: sample.rows.size, native, site })
      console.log(JSON.stringify({ id: sample.spec.id, events: native.eventTotals ?? native, prices: native.priceTotals, site: site?.eventTotals ?? site }))
    }
    const summary = {
      nativeEvents: totals(results.flatMap(item => item.native.eventTotals ? [item.native.eventTotals] : [])),
      nativePrices: totals(results.flatMap(item => item.native.priceTotals ? [item.native.priceTotals] : [])),
      siteEvents: api && totals(results.flatMap(item => item.site?.eventTotals ? [item.site.eventTotals] : [])),
      sitePrices: independent?.totals,
    }
    let previous
    if (earlierReport) {
      const before = JSON.parse(await readFile(earlierReport, 'utf8'))
      for (const key of ['manifest', 'prior', 'calendar']) assert.equal(before.inputs[key], inputs[key], key)
      assert.deepEqual(before.cases.map(row => [row.id, row.bars]), results.map(row => [row.id, row.bars]))
      assert.equal(before.summary.nativePrices.compared, summary.nativePrices.compared)
      previous = { runtime_sha256: before.runtime_sha256, nativePrices: before.summary.nativePrices,
        cases: before.cases.map(row => ({ id: row.id, differences: row.native.priceTotals.differences })) }
    }
    await writeFile(destination, JSON.stringify({ runtime_sha256, inputs, api, cases: results, independent,
      referenceEvents: reference.results, adjustmentRatios: adjustmentRatios(daily, api, snapshot, adjustedSnapshot), previous, summary }, null, 2) + '\n')
    console.log(JSON.stringify(summary))
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
