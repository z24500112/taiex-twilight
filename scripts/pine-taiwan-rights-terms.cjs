// Usage: node --experimental-strip-types scripts/pine-taiwan-rights-terms.cjs <preview> <Go test log> <report>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { captureFiles, marketOf, record, totals } = require('./pine-taiwan-earnings.cjs')
const { candle, compareBar, feedFiles, testSite, archiveDaily, archiveMinute, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')

const fields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const eventFields = ['numerator', 'denominator', 'lookahead_on']
const modes = ['none', 'splits', 'dividends']
const sum = checks => totals(Object.values(checks))
const tickerOf = ([, exchange, code]) => `${exchange}:${code}`
const canonical = ticker => ticker.replace('TWSE_DLY:', 'TWSE:')
const read = name => readFile(path.join(replayInputs, name))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function nativeRows(messages, probes) {
  const rows = new Map()
  for (const message of messages) {
    if (!message.startsWith('TWRG~')) continue
    const [, raw, ...contexts] = message.split('~')
    assert.equal(contexts.length, probes.length + 1)
    const chart = candle(raw)
    assert.ok(chart && !rows.has(chart.time), raw)
    const quotes = Object.fromEntries(probes.map(([name], i) => {
      const [plain, split, event] = contexts[i].split('^')
      assert.ok(event, name)
      const events = event.split(',').map(value => value === 'NaN' ? null : Number(value))
      assert.ok(events.length === 3 && events.every(value => value === null || Number.isSafeInteger(value)), event)
      return [name, { none: candle(plain), splits: candle(split), events }]
    }))
    quotes.wen.dividends = candle(contexts.at(-1))
    rows.set(chart.time, { chart, quotes })
  }
  return rows
}

async function samplesOf(fixture) {
  return Promise.all(fixture.captures.map(async spec => {
    const { raw, source } = await captureFiles({ ...spec, program: fixture.sources[spec.version] })
    const messages = messagesFromCSV(raw.toString())
    const rows = nativeRows(messages, fixture.probes), times = [...rows.keys()]
    const frame = spec.version === 5 ? spec.timeframe.slice(1) : spec.timeframe
    const meta = `TWRGMETA~${spec.symbol}~${frame}~${fixture.session}`
    assert.deepEqual([times.length, times[0], times.at(-1), messages.at(-1)], [spec.rows, spec.first, spec.last, meta], spec.id)
    return { spec, rows, meta, source }
  }))
}

function compiledInputs(rows, probes) {
  const series = new Map()
  for (const probe of probes) {
    const ticker = tickerOf(probe)
    for (const mode of modes) {
      const bars = [...rows.values()].flatMap(({ quotes }) => quotes[probe[0]][mode] ?? [])
      if (bars.length) series.set(symbolWithMode(ticker, mode), bars)
    }
  }
  return series
}

function eventInputs(hourly, probes, api = {}) {
  return probes.flatMap(probe => {
    const ticker = tickerOf(probe), source = api[canonical(ticker)]
    return eventFields.slice(0, 2).map((field, index) => {
      const items = source?.[index ? 'Denominator' : 'Numerator'] ??
        [...hourly.values()].flatMap(({ chart, quotes }) => {
          const value = quotes[probe[0]].events[index]
          return value === null ? [] : [{ time: chart.time, value, openTime: chart.time,
            closeTime: chart.time + 270 * 60_000, availableAt: chart.time }]
        })
      return { kind: 'splits', field, ticker, dataset: { items, unit: 'ratio' } }
    })
  })
}

async function runSample(page, sample, fixture, calendars, events, eventOnly = undefined) {
  const { spec, source, rows } = sample
  const market = marketOf({ ...fixture, ...spec, currency: 'TWD', mintick: 5 })
  const series = feedFiles(compiledInputs(rows, fixture.probes), spec, fixture)
  const run = await executeChart(page, source, [...rows.values()].map(row => row.chart), market, false, [],
    series, events, 'static', {}, [], { calendars, logs: true })
  if (run.status !== 'model') return { status: run.status, message: run.message }
  const checks = {}
  const logs = pineMessages(run.logs, /^TWRG(?:META)?~/)
  const actual = nativeRows(logs, fixture.probes)
  record(checks, 'chartMetadata', spec.last, sample.meta, logs.find(log => log.startsWith('TWRGMETA~')))
  for (const [time, row] of rows) {
    const output = actual.get(time)
    if (!eventOnly) compareBar(checks, 'chart', time, row.chart, output?.chart)
    for (const [name] of fixture.probes) {
      const quote = row.quotes[name], replay = output?.quotes[name]
      if (!eventOnly) {
        for (const mode of modes) if (Object.hasOwn(quote, mode)) compareBar(checks, `${name}.${mode}`, time, quote[mode], replay?.[mode])
      }
      if (!eventOnly || eventOnly.has(name)) {
        for (const [i, field] of eventFields.entries()) {
          if (field === 'lookahead_on' && !['fubon', 'ttm'].includes(name)) continue
          record(checks, `${name}.${field}`, time, quote.events[i], replay?.events[i])
        }
      }
    }
  }
  return { status: run.status, checks, totals: sum(checks) }
}

async function adjustedPrices(feed, sample, probes) {
  const { spec, rows } = sample, range = { from: spec.first, to: spec.last }
  const checks = {}, rawChecks = {}, matchedInput = {}
  for (const probe of probes) {
    const name = probe[0], ticker = tickerOf(probe)
    const [raw, adjusted] = await Promise.all(['none', 'splits'].map(async mode => {
      const bars = await feed.loadRange({ symbol: symbolWithMode(ticker, mode), timeframe: spec.timeframe }, range)
      return new Map(bars.map(row => [row.time, row]))
    }))
    matchedInput[name] = 0
    for (const [time, { quotes }] of rows) {
      const native = quotes[name], local = raw.get(time)
      compareBar(rawChecks, name, time, native.none, local)
      if (!native.none || !local || fields.some(field => !sameNumericValue(native.none[field], local[field]))) continue
      matchedInput[name]++
      compareBar(checks, name, time, native.splits, adjusted.get(time))
    }
  }
  return { checks, rawChecks, matchedInput, totals: sum(checks), raw: sum(rawChecks) }
}

async function main() {
  const [dist, goLog, output] = process.argv.slice(2)
  assert.ok(dist && goLog && output, 'Pass the preview, Go test log and report')
  const [nativeBytes, siteBytes, calendarBytes, officialBytes, marketRegister, terms, receipt, { createPineFeed }] = await Promise.all([
    read('pine-tv-taiwan-rights-terms-20261124.json'), read('pine-site-taiwan-rights-terms-20261124.json.gz'),
    read('pine-site-calendar-multiples-20261124.json'), read('pine-official-taiwan-actions-20261124.json.gz'),
    readFile('internal/httpapi/pine_equity_actions.json'), readFile('internal/httpapi/pine_share_dividends.json'),
    readFile(goLog, 'utf8'), import('../web/src/pine-feed.ts'),
  ])
  const matched = /PINE_RIGHTS_TERMS_API (\{[^\r\n]+\})/.exec(receipt)
  assert.ok(matched, 'Run the Go integration test first')
  const api = JSON.parse(matched[1]), fixture = JSON.parse(nativeBytes)
  const site = JSON.parse(gunzipSync(siteBytes)), calendar = JSON.parse(calendarBytes)
  assert.equal(site.cutoff, fixture.cutoff)
  assert.equal(JSON.parse(marketRegister).archive_sha256, sha(officialBytes))
  const samples = await samplesOf(fixture)
  const hourly = samples.find(sample => sample.spec.id === '60-v6').rows
  const daily = samples.find(sample => sample.spec.id === '1D-v6').rows
  const reference = eventInputs(hourly, fixture.probes)
  const revised = eventInputs(hourly, fixture.probes, api)
  const supported = fixture.probes.filter(probe => api[canonical(tickerOf(probe))]?.Splits)
  const eventOnly = new Set(supported.map(([name]) => name))
  const sameInput = testSite(createPineFeed, site, calendar, api, archiveDaily(daily, site, supported), archiveMinute(hourly, supported))
  const independent = testSite(createPineFeed, site, calendar, api, site.daily)
  const calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  try {
    await withPineBrowser(dist, async (page, runtime_sha256) => {
      const cases = []
      for (const sample of samples) {
        const nativeReplay = await runSample(page, sample, fixture, calendars, reference)
        const siteEvents = await runSample(page, sample, fixture, calendars, revised, eventOnly)
        const recomputedPrices = await adjustedPrices(sameInput, sample, supported)
        const sitePrices = sample.spec.timeframe === '60' ? undefined : await adjustedPrices(independent, sample, supported)
        cases.push({ id: sample.spec.id, nativeReplay, siteEvents, recomputedPrices, sitePrices })
        console.log(JSON.stringify({ sample: sample.spec.id, replay: nativeReplay.totals ?? nativeReplay.status,
          events: siteEvents.totals ?? siteEvents.status, prices: recomputedPrices.totals, site: sitePrices?.totals }))
      }
      const summary = Object.fromEntries(['nativeReplay', 'siteEvents', 'recomputedPrices', 'sitePrices'].map(lane =>
        [lane, totals(cases.flatMap(row => row[lane]?.totals ? [row[lane].totals] : []))]))
      const inputs = { native: sha(nativeBytes), site: sha(siteBytes), calendar: sha(calendarBytes), official: sha(officialBytes),
        register: sha(marketRegister), terms: sha(terms) }
      await writeFile(output, JSON.stringify({ runtime_sha256, cutoff: fixture.cutoff, inputs, api, cases, summary }, null, 2) + '\n')
      console.log(JSON.stringify(summary))
    })
  } finally {
    sameInput.destroy()
    independent.destroy()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
