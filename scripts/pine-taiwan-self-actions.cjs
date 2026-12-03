// Usage: node --experimental-strip-types scripts/pine-taiwan-self-actions.cjs <preview> <Go test log> <report>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { messagesFromCSV, pineMessages, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { captureFiles, marketOf, record, totals } = require('./pine-taiwan-earnings.cjs')
const { candle, compareBar, feedFiles, testSite, symbolWithMode } = require('./pine-taiwan-share-actions.cjs')

const fields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const modes = ['none', 'splits', 'dividends']
const eventFields = ['numerator.off', 'denominator.off', 'numerator.on', 'denominator.on', 'gross.off', 'gross.on']
const ends = { '2023-08-31': '2023-08-24', '2025-09-15': '2025-09-08' }
const reductions = [
  'https://www.twse.com.tw/zh/announcement/reduction/twtavu-detail.html?3321,20230822',
  'https://www.twse.com.tw/zh/announcement/reduction/twtavu-detail.html?3321,20250905',
]
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))
const localDay = time => new Date(time + 28_800_000).toISOString().slice(0, 10)
const codeOf = symbol => symbol.split(':').at(-1)
const canonical = symbol => symbol.replace('TWSE_DLY:', 'TWSE:')
const counts = checks => totals(Object.values(checks))

function rowsOf(logs) {
  const rows = new Map()
  for (const log of logs) {
    if (!log.startsWith('TWSELF~')) continue
    const [tag, b, plain, split, dividend, dayPlain, daySplit, dayDividend, action] = log.split('~')
    assert.equal(tag, 'TWSELF')
    const chart = candle(b)
    assert.ok(chart && !rows.has(chart.time), b)
    const events = action.split(',').map(cell => cell === 'NaN' ? null : Number(cell))
    assert.ok(events.length === eventFields.length && events.every(value => value === null || Number.isFinite(value)), action)
    rows.set(chart.time, { chart, bars: [plain, split, dividend].map(candle), daily: [dayPlain, daySplit, dayDividend].map(candle), events })
  }
  return rows
}

async function loadSamples(fixture) {
  return Promise.all(fixture.captures.map(async spec => {
    const { raw, source } = await captureFiles({ ...spec, program: fixture.sources[spec.program] })
    const logs = messagesFromCSV(raw.toString()), rows = rowsOf(logs), times = [...rows.keys()]
    const meta = logs.at(-1)
    const [tag, ticker, frame, session, timezone, anchor, end] = meta.split('~')
    assert.deepEqual([tag, frame, session, timezone, Number(anchor), Number(end), times.length, times[0], times.at(-1)],
      ['TWSELFMETA', spec.version === 5 ? 'D' : spec.timeframe, fixture.session, fixture.timezone,
        spec.lastChartOpen, spec.lastChartClose, spec.rows, spec.first, spec.last], spec.id)
    const symbol = spec.replayStart ? JSON.parse(ticker.slice(1)).symbol : ticker
    assert.equal(symbol, spec.symbol)
    return { spec, source, rows, meta }
  }))
}

function eventFeeds(sample, daily, api) {
  const ticker = sample.spec.symbol
  return [['splits', 'numerator', 2, 'Numerator'], ['splits', 'denominator', 3, 'Denominator'], ['dividends', 'gross', 5, 'Gross']]
    .map(([kind, field, index, key]) => {
      const items = api ? api[key] : [...daily.rows.values()].flatMap(({ chart, events }) => {
        const value = events[index]
        if (value === null) return []
        const halted = codeOf(ticker) === '3321' && kind === 'splits' ? ends[localDay(chart.time)] : undefined
        const time = halted ? Date.parse(`${halted}T09:00:00+08:00`) : chart.time
        return [{ time, openTime: time, closeTime: time + 270 * 60_000, availableAt: time, value }]
      })
      assert.ok(Array.isArray(items), `${ticker} ${field}`)
      return { ticker, kind, field, dataset: { items, unit: kind === 'splits' ? 'ratio' : 'TWD/share' } }
    })
}

function priceFeeds(sample, fixture) {
  const { spec, rows } = sample
  const requestBars = (field, frame) => {
    const byMode = new Map(modes.map((mode, index) => {
      const bars = new Map()
      for (const row of rows.values()) {
        const bar = row[field][index]
        if (!bar) continue
        const existing = bars.get(bar.time)
        if (existing) assert.deepEqual(existing, bar, `${spec.id} ${field} ${mode} ${bar.time}`)
        bars.set(bar.time, bar)
      }
      return [symbolWithMode(spec.symbol, mode), [...bars.values()]]
    }))
    return feedFiles(byMode, { ...spec, timeframe: frame }, fixture)
  }
  return spec.timeframe === '1D' ? requestBars('bars', '1D') : [...requestBars('bars', spec.timeframe), ...requestBars('daily', '1D')]
}

async function runSample(page, fixture, calendars, sample, daily, api) {
  const { spec, source, rows } = sample
  const market = marketOf({ ...fixture, ...spec, currency: 'TWD', mintick: 0.05 })
  const run = await executeChart(page, source, [...rows.values()].map(row => row.chart), market, false, [],
    priceFeeds(sample, fixture), eventFeeds(sample, daily, api), 'static', {}, [], { calendars, logs: true })
  if (run.status !== 'model') return { status: run.status, message: run.message }
  const logs = pineMessages(run.logs, /^TWSELF(?:META)?~/), actual = rowsOf(logs)
  const checks = {}
  record(checks, 'metadata', spec.last, sample.meta, logs.find(line => line.startsWith('TWSELFMETA~')))
  for (const [time, row] of rows) {
    const observation = actual.get(time)
    if (!api) {
      compareBar(checks, 'chart', time, row.chart, observation?.chart)
      for (const [i, mode] of modes.entries()) {
        compareBar(checks, mode, time, row.bars[i], observation?.bars[i])
        compareBar(checks, 'D.' + mode, time, row.daily[i], observation?.daily[i])
      }
    }
    for (const [i, name] of eventFields.entries()) record(checks, name, time, row.events[i], observation?.events[i])
  }
  return { status: 'model', checks, totals: counts(checks) }
}

async function compareIndependent(feed, sample) {
  const { spec, rows } = sample
  const range = { from: spec.first, to: spec.last }
  const local = await Promise.all(modes.map(async mode => {
    const bars = await feed.loadRange({ symbol: symbolWithMode(spec.symbol, mode), timeframe: spec.timeframe }, range)
    return new Map(bars.map(bar => [bar.time, bar]))
  }))
  const rawChecks = {}, checks = {}
  let sameInputs = 0
  for (const [time, row] of rows) {
    const raw = local[0].get(time)
    compareBar(rawChecks, 'raw', time, row.bars[0], raw)
    if (!row.bars[0] || !raw || fields.some(key => !sameNumericValue(row.bars[0][key], raw[key]))) continue
    sameInputs++
    for (let i = 1; i < modes.length; i++) compareBar(checks, modes[i], time, row.bars[i], local[i].get(time))
  }
  return { sameInputs, rawChecks, checks, totals: counts(checks) }
}

function compareReplayHorizon(replay, normal) {
  const checks = {}
  for (const [time, row] of replay.rows) {
    const other = normal.rows.get(time)
    compareBar(checks, 'raw', time, other?.bars[0], row.bars[0])
    compareBar(checks, 'adjustment.splits', time, other?.bars[1], row.bars[1])
    compareBar(checks, 'adjustment.dividends', time, other?.bars[2], row.bars[2])
  }
  const last = replay.rows.get(replay.spec.last)
  const factor = last.bars[0].volume / last.bars[1].volume
  return { id: replay.spec.id, selected: replay.spec.replayStart, lastBar: replay.spec.lastChartOpen,
    latestConfirmation: replay.spec.last, factor, futureRightsDate: '2025-12-05', checks, totals: counts(checks) }
}

async function main() {
  const [dist, goLog, destination] = process.argv.slice(2)
  assert.ok(dist && goLog && destination, 'Pass the preview, Go test log and report')
  const [nativeBytes, siteBytes, calendarBytes, exchangeBytes, revisions, register, terms, receipt, { createPineFeed }] = await Promise.all([
    read('pine-tv-taiwan-self-actions-20261124.json'), read('pine-site-taiwan-self-actions-20261124.json.gz'),
    read('pine-site-calendar-multiples-20261124.json'), read('pine-official-taiwan-action-revisions-20261124.json.gz'),
    readFile('internal/httpapi/pine_equity_revisions.json'), readFile('internal/httpapi/pine_equity_actions.json'),
    readFile('internal/httpapi/pine_share_dividends.json'), readFile(goLog, 'utf8'), import('../web/src/pine-feed.ts'),
  ])
  const found = /PINE_SELF_ACTIONS_API (\{[^\r\n]+\})/.exec(receipt)
  assert.ok(found, 'Run the isolated Go TestPineShareDividendFactorsAndRequests first')
  assert.equal(JSON.parse(revisions).archive_sha256, sha(exchangeBytes))
  const fixture = JSON.parse(nativeBytes), site = JSON.parse(gunzipSync(siteBytes)), api = JSON.parse(found[1])
  const calendar = JSON.parse(calendarBytes), calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  const samples = await loadSamples(fixture)
  const curves = samples.filter(sample => sample.spec.program === 'history6' || sample.spec.id === '2330-1D-v6')
  const bySymbol = new Map(curves.map(sample => [sample.spec.symbol, sample]))
  const independent = testSite(createPineFeed, site, calendar, api, site.daily)
  try {
    await withPineBrowser(dist, async (page, runtime_sha256) => {
      const cases = []
      for (const sample of samples.filter(row => !row.spec.replayStart)) {
        const spec = sample.spec, daily = bySymbol.get(spec.symbol), endpoint = api[canonical(spec.symbol)]
        const nativeReplay = await runSample(page, fixture, calendars, sample, daily)
        const siteEvents = endpoint && await runSample(page, fixture, calendars, sample, daily, endpoint)
        const sitePrices = spec.timeframe === '1D' && codeOf(spec.symbol) === '8084' ? await compareIndependent(independent, sample) : undefined
        cases.push({ id: spec.id, bars: sample.rows.size, nativeReplay, siteEvents, sitePrices })
        console.log(JSON.stringify({ id: spec.id, native: nativeReplay.totals ?? nativeReplay, events: siteEvents?.totals, sitePrices: sitePrices?.totals }))
      }
      const horizon = compareReplayHorizon(samples.find(row => row.spec.replayStart), samples.find(row => row.spec.id === '3321-1D-v5'))
      const summary = Object.fromEntries(['nativeReplay', 'siteEvents', 'sitePrices'].map(lane =>
        [lane, totals(cases.flatMap(row => row[lane]?.totals ? [row[lane].totals] : []))]))
      const inputs = { native: sha(nativeBytes), site: sha(siteBytes), calendar: sha(calendarBytes), exchange: sha(exchangeBytes),
        revisions: sha(revisions), register: sha(register), terms: sha(terms) }
      await writeFile(destination, JSON.stringify({ runtime_sha256, cutoff: site.cutoff, inputs, reductions, api, cases, horizon, summary }, null, 2) + '\n')
      console.log(JSON.stringify({ summary, horizon: { factor: horizon.factor, totals: horizon.totals } }))
    })
  } finally { independent.destroy() }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
