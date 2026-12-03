// Usage: node --experimental-strip-types scripts/pine-taiwan-direction.cjs <preview> <report> [--baseline | earlier report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')
const { marketOf, totals } = require('./pine-taiwan-earnings.cjs')
const { siteFeedFromInputs } = require('./pine-taiwan-replay.cjs')
const { testSite } = require('./pine-taiwan-share-actions.cjs')
const { loadClocks, loadRows, loadSource, loadSample, compare } = require('./pine-taiwan-oscillators.cjs')

const fixtureName = 'pine-tv-taiwan-direction-20261125.json'
const clockName = 'pine-tv-taiwan-trend-events-20261125.json'
const archiveName = 'pine-site-taiwan-trend-events-20261124.json.gz'
const equitiesName = 'pine-site-taiwan-self-actions-20261124.json.gz'
const dailyName = 'pine-site-taiwan-plot-offset-20261124.json'
const minuteName = 'pine-site-taiwan-direction-20261124-15.json'
const localStart = Date.parse('2026-08-01T00:00:00+08:00')
const weeklyStart = Date.parse('2026-06-01T00:00:00+08:00')
const price = ['open', 'high', 'low', 'close']
const clock = ['time', 'closeTime']
const weeklyFields = { OPEN_TIME: 'time', CLOSE_TIME: 'closeTime', OPEN: 'open', HIGH: 'high', LOW: 'low', CLOSE: 'close', VOLUME: 'volume' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = filename => readFile(path.join(replayInputs, filename))
const same = (a, b, fields) => !!a && !!b && fields.every(key => Number.isNaN(b[key]) ? a[key] === null : sameNumericValue(a[key], b[key]))
const field = name => name.replace(/^TTD_(?:WEEK_|LOCAL_)?/, '')
const isFlow = name => field(name).startsWith('MFI')
const forming = (bars, cutoff) => bars.map(bar => bar.closeTime > cutoff ? { ...bar, forming: true } : bar)

async function readSample(spec, fixture, clocks) {
  const marketSpec = { ...fixture, ...spec, symbol: `TWSE_DLY:${spec.ticker}`, mintick: spec.ticker === '2330' ? 5 : 0.05 }
  if (spec.ticker === '2330') return loadSample(spec, { ...fixture, symbol: marketSpec.symbol, mintick: marketSpec.mintick }, clocks)
  const [rows, source] = await Promise.all([loadRows(spec, spec.names), loadSource(fixture.sources[spec.program])])
  for (const row of rows) {
    row.bar.closeTime = row.values[spec.names.indexOf('TTD_END')]
    assert.ok(row.bar.closeTime > row.bar.time, spec.id)
    for (const [name, key] of Object.entries(weeklyFields)) {
      assert.ok(sameNumericValue(row.bar[key], row.values[spec.names.indexOf('TTD_WEEK_' + name)]), `${spec.id} ${name}`)
    }
  }
  return { spec, rows, source, market: marketOf(marketSpec), prefix: [] }
}

function calculationStart(sample) {
  const { spec, rows } = sample
  if (spec.kind === 'local' || spec.kind === 'factor-scope') return localStart
  if (spec.kind === 'uniflex') return weeklyStart
  if (spec.timeframe === '1M') return spec.first
  const index = spec.names.indexOf('TTD_INDEX')
  if (index >= 0) {
    const first = rows.findIndex(row => row.values[index] === 0)
    assert.ok(first >= 0, spec.id)
    const limit = Number(/calc_bars_count=(\d+)/.exec(sample.source)?.[1])
    assert.ok(limit > 0, spec.id)
    assert.deepEqual(rows.slice(first).map(row => row.values[index]), Array.from({ length: limit }, (_, i) => i), spec.id)
    return rows[first].bar.time
  }
}

function alignment(native, local, start, cutoff, includePrior) {
  const byTime = new Map(local.map((bar, index) => [bar.time, index]))
  const nativeStart = native.findIndex(bar => bar.time >= start)
  const localStart = local.findIndex(bar => bar.time >= start)
  const first = native[nativeStart], siteFirst = local[localStart]
  const anchored = same(first, siteFirst, clock)
  let priceChain = anchored && (!includePrior || same(native[nativeStart - 1], local[localStart - 1], [...clock, ...price]))
  let volumeChain = priceChain
  let recent = 0, recentVolume = 0, previous = -2
  return new Map(native.map((bar, i) => {
    const index = byTime.get(bar.time), site = local[index]
    const aligned = bar.closeTime <= cutoff && !site?.forming && same(bar, site, clock)
    const samePrice = aligned && same(bar, site, price)
    const sameVolume = samePrice && same(bar, site, ['volume'])
    if (bar.time >= start) {
      const continuous = index !== undefined && index - localStart === i - nativeStart
      priceChain &&= samePrice && continuous
      volumeChain &&= sameVolume && continuous
    }
    if (!samePrice || index !== previous + 1) recent = recentVolume = 0
    if (samePrice) recent++
    if (sameVolume) recentVolume++
    else recentVolume = 0
    previous = index
    return [bar.time, { site, aligned, samePrice, sameVolume, priceChain, volumeChain, recent, recentVolume }]
  }))
}

function alignedValue(name, state) {
  const key = weeklyFields[field(name)]
  return key && !same(state.native, state.site, [key]) ? `different-${key}` : undefined
}

function chartScope(sample, local, cutoff) {
  const { spec, rows, prefix } = sample
  const start = calculationStart(sample)
  const limited = spec.timeframe !== '1M' && spec.names.includes('TTD_INDEX')
  const fullHistory = spec.timeframe !== '1M' || local[0]?.time === start
  const match = alignment([...prefix, ...rows.map(row => row.bar)], local, start, cutoff, ['local','factor-scope','uniflex'].includes(spec.kind))
  return (i, name) => {
    const { bar } = rows[i], state = match.get(bar.time), id = field(name)
    if (bar.closeTime > cutoff) return 'open-bar'
    if (limited && bar.time < start) return 'outside-calculation-window'
    if (!state.site) return 'missing-site-bar'
    if (!state.aligned) return 'different-session'
    if (spec.kind === 'modulo') return
    if (id === 'END' && (spec.timeframe === '1M' || !spec.names.includes('TTD_INDEX')) || id === 'GATE' && spec.kind === 'local') return
    if (spec.kind === 'uniflex' && id in weeklyFields || spec.kind === 'local' && id === 'CLOSE') {
      return alignedValue(name, { ...state, native: bar })
    }
    if (spec.kind.startsWith('argument-')) {
      if (id === 'CLOSE') return alignedValue(name, { ...state, native: bar })
      return 'missing-initial-history'
    }
    if (bar.time < start) return
    if (id === 'END' || id === 'INDEX') return fullHistory ? undefined : 'missing-initial-history'
    // After six consecutive observations CMO and the dense MFI windows do not
    // read earlier closes, volumes, or the calculation's initial index.
    if (id === 'CMO' && spec.kind === 'direction' && state.recent >= 6 ||
        id === 'MFI' && spec.kind === 'direction' && state.recentVolume >= 6) return
    if (!fullHistory) return 'missing-initial-history'
    if (!state.priceChain) return 'different-price-history'
    if (isFlow(name) && !state.volumeChain) return 'different-volume-history'
  }
}

function requestedScope(sample, primary, native, local, cutoff) {
  const primaryByTime = new Map(primary.map(bar => [bar.time, bar]))
  const matches = alignment(native, local, weeklyStart, cutoff, true)
  const open = native.find(bar => bar.closeTime > cutoff)
  const closed = native.filter(bar => bar.closeTime <= cutoff)
  return (i, name) => {
    const { bar, values } = sample.rows[i], site = primaryByTime.get(bar.time), id = field(name)
    if (bar.closeTime > cutoff) return 'open-bar'
    if (!same(bar, site, clock)) return site ? 'different-session' : 'missing-site-bar'
    if (id === 'END') return
    if (open && bar.time >= open.time) return 'open-request-bar'
    const expected = closed.findLast(week => week.closeTime <= bar.closeTime)
    assert.ok(expected, `${sample.spec.id}: missing native weekly inputs`)
    const evaluated = values[sample.spec.names.indexOf('TTD_WEEK_OPEN_TIME')]
    const state = matches.get(expected.time)
    if (evaluated !== expected.time) return 'different-native-request-timing'
    const actual = local.findLast(week => week.closeTime <= site.closeTime && !week.forming)
    if (!state.aligned || actual?.time !== expected.time) return 'different-request-session'
    if (id in weeklyFields) return alignedValue(name, { ...state, native: expected })
    if (expected.time < weeklyStart) return
    if (!state.priceChain) return 'different-request-price-history'
    if (isFlow(name) && !state.volumeChain) return 'different-request-volume-history'
  }
}

function nativeScope(sample, weekly, cutoff) {
  const { spec, rows } = sample
  const start = calculationStart(sample)
  const open = weekly.find(bar => bar.closeTime > cutoff)
  return (i, name) => {
    const { bar } = rows[i]
    if (bar.closeTime > cutoff) return 'open-bar'
    if (spec.kind === 'cross-stock' && open && bar.time >= open.time && name.startsWith('TTD_WEEK_')) return 'open-request-bar'
    if (spec.kind.startsWith('argument-') && name.startsWith('TTD_ARG_')) return 'missing-initial-history'
    if (spec.names.includes('TTD_INDEX') && bar.time < start) return 'outside-calculation-window'
  }
}

function runSource(page, sample, bars, calendars, weekly) {
  return executeChart(page, sample.source, bars, sample.market, false, sample.spec.names, weekly, [], 'static', {}, [], { calendars, reads: weekly.length > 0 })
}

async function diagnose(page, fixture, samples) {
  const results = []
  for (const expected of fixture.diagnostics) {
    const sample = samples.find(sample => sample.spec.ticker === expected.ticker && sample.spec.timeframe === expected.timeframe)
    const source = await loadSource(fixture.sources[expected.program])
    const result = await executeChart(page, source, sample.rows.slice(0, 30).map(row => row.bar), sample.market)
    const actual = { status: result.status, phase: result.prepared ? 'runtime' : 'compile', message: result.message ?? '' }
    const normalized = expected.diagnostic.replace(/ at  #main \(\) : \d+$/, '')
    const matched = actual.status === 'diagnostic' && actual.phase === 'runtime' && actual.message.includes(normalized)
    results.push({ expected, actual, matched })
    console.log(JSON.stringify({ program: expected.program, actual, matched }))
  }
  return results
}

async function main() {
  const [dist, out, prior] = process.argv.slice(2)
  assert.ok(dist && out, 'Pass a preview and a report path')
  const filenames = [fixtureName, clockName, archiveName, equitiesName, dailyName, minuteName]
  const inputs = await Promise.all(filenames.map(read))
  const [manifest, clockBytes, archiveBytes, equityBytes, dailyBytes, minuteBytes] = inputs
  const { createPineFeed } = await import('../web/src/pine-feed.ts')
  const hashes = Object.fromEntries(filenames.map((name, index) => [name, sha(inputs[index])]))
  const fixture = JSON.parse(manifest), snapshot = JSON.parse(gunzipSync(archiveBytes)), equities = JSON.parse(gunzipSync(equityBytes)), extra = JSON.parse(dailyBytes)
  const cutoff = Date.parse(fixture.cutoff)
  const clocks = await loadClocks(clockBytes, ['1D', '1M', '15'])
  const samples = await Promise.all(fixture.captures.map(spec => readSample(spec, fixture, clocks)))
  const uniflex = samples.find(sample => sample.spec.kind === 'uniflex')
  const weekly = uniflex.rows.map(row => row.bar)
  assert.equal(samples.find(sample => sample.spec.kind === 'sar').rows[0].bar.time, fixture.monthly_origin)
  snapshot.files['2330-days.csv'] = snapshot.files['2330-days.csv'].trimEnd() + '\n' +
    ['2330', extra.date, extra.open, extra.high, extra.low, extra.close, extra.non_block_volume, extra.market].join(',') + '\n'
  const minute = JSON.parse(minuteBytes), minuteArchive = JSON.parse(snapshot.files['minute-candles.json'])
  assert.equal(sha(await read(minute.snapshot)), minute.snapshot_sha256)
  assert.ok(minute.rows.length === 18 && minute.rows.every(row => row.date === extra.date && row.date > snapshot.cutoff && row.session === 'regular' && !row.forming))
  minuteArchive['2330']['15'].push(...minute.rows)
  snapshot.files['minute-candles.json'] = JSON.stringify(minuteArchive)
  const { feed, calendars } = await siteFeedFromInputs(async name => snapshot.files[name], { symbol: 'TWSE_DLY:2330' }, createPineFeed, extra.date)
  const equityFeed = testSite(createPineFeed, equities, Object.values(calendars).flat(), {}, equities.daily)
  try {
    const [localWeekly, ...series] = await Promise.all([
      equityFeed.loadRange({ symbol: uniflex.market.symbol, timeframe: '1W' }, {}),
      ...[...clocks.keys()].map(async timeframe => [timeframe, await feed.loadRange({ symbol: 'TWSE_DLY:2330', timeframe }, {})]),
    ])
    const local = new Map(series)
    const requestFeeds = bars => ['W', '1W'].map(timeframe => ({ symbol: 'TWSE:3321', timeframe, bars,
      symbolInfo: { ...uniflex.market.symbolInfo, tickerid: 'TWSE:3321', prefix: 'TWSE' } }))
    await withPineBrowser(dist, async (page, runtime_sha256) => {
      const cases = []
      for (const sample of samples) {
        const { spec, rows, prefix } = sample
        const requested = spec.kind === 'cross-stock'
        const start = spec.names.includes('TTD_INDEX') && spec.timeframe !== '1M' ? calculationStart(sample) : -Infinity
        const siteBars = (spec.ticker === '3321' ? localWeekly : local.get(spec.timeframe)).filter(bar => bar.time >= start && bar.time <= spec.last)
        const bars = forming([...prefix, ...rows.map(row => row.bar)], cutoff)
        const nativeRun = await runSource(page, sample, bars, calendars, requested ? requestFeeds(forming(weekly, cutoff)) : [])
        const siteRun = await runSource(page, sample, siteBars, calendars, requested ? requestFeeds(localWeekly) : [])
        const native = compare(nativeRun, sample, nativeScope(sample, weekly, cutoff))
        const site = compare(siteRun, sample, requested ? requestedScope(sample, siteBars, weekly, localWeekly, cutoff) : chartScope(sample, siteBars, cutoff))
        cases.push({ id: spec.id, version: spec.version, ticker: spec.ticker, timeframe: spec.timeframe, kind: spec.kind, rows: rows.length,
          prefix: prefix.length, native, site, ...(requested && { reads: { native: nativeRun.reads, site: siteRun.reads } }) })
        const differences = Object.fromEntries(Object.entries(native.checks ?? {}).filter(([, item]) => item.differences).map(([name, item]) => [name, [item.differences, item.examples[0]]]))
        console.log(JSON.stringify({ id: spec.id, native: native.totals ?? native, site: site.totals ?? site, differences }))
      }
      const diagnostics = await diagnose(page, fixture, samples)
      const summary = { native: totals(cases.flatMap(row => row.native.totals ? [row.native.totals] : [])),
        site: totals(cases.flatMap(row => row.site.totals ? [row.site.totals] : [])), diagnosticsMatched: diagnostics.filter(row => row.matched).length }
      const before = prior && prior !== '--baseline' ? JSON.parse(await readFile(prior, 'utf8')) : null
      if (before) assert.deepEqual(before.hashes, hashes)
      const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary, diagnostics: before.diagnostics,
        cases: before.cases.map(row => ({ id: row.id, native: row.native.totals ?? row.native, site: row.site.totals ?? row.site })) }
      await writeFile(out, JSON.stringify({ runtime_sha256, fixture: fixtureName, cutoff: fixture.cutoff, hashes, cases, diagnostics, summary, baseline }, null, 2) + '\n')
      console.log(JSON.stringify(summary))
      if (prior !== '--baseline' && (summary.native.differences || summary.site.differences || summary.diagnosticsMatched !== fixture.diagnostics.length ||
        cases.some(row => !row.native.totals?.compared || !row.site.totals || row.kind !== 'sar' && !row.site.totals.compared))) process.exitCode = 1
    })
  } finally {
    feed.destroy()
    equityFeed.destroy()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
