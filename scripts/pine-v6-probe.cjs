// Usage: node --experimental-strip-types scripts/pine-v6-probe.cjs <preview> <index> <report> [--from YYYY-MM-DD] [--dump <site.json.gz>]
// Replays a native TradingView v6 probe on the site's Pine engine with the same
// bars. <index> is a testdata/pine-tv-taiwan-v6-*.json index written by
// scripts/pine-tv-ingest.mjs. Each capture holds every bar the native script
// ran on, with its open, high, low, close, volume and close time as P: plots,
// and the chart's symbol settings. The engine runs the identical source on those
// bars, and every other plot is compared bar by bar, exactly, from the start of
// the verification window (2021-01-01 unless --from is given). The report lists
// each coverage row with the comparisons of its columns.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {nativeDrawings, siteDrawings, compareDrawings} = require('./pine-v6-drawings.cjs')

const testdata = path.resolve(__dirname, '..', 'testdata')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = (name, digest) => {
  const bytes = readFileSync(path.join(testdata, name))
  assert.equal(sha(bytes), digest, name)
  return bytes
}
// The native metadata escapes plot titles as HTML text, as in "new&lt;type&gt;".
const plotTitle = title => (title ?? '').replace(/&(lt|gt|quot|#39|amp);/g, (_, e) => ({lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&'})[e])
const inputs = ['P:open', 'P:high', 'P:low', 'P:close', 'P:volume', 'P:time_close']
// A plot's literal offset in the probe: TradingView's data holds each value on
// the bar that computed it and draws it `offset` bars away, while the site's
// series holds it on the bar it is drawn on. Bars whose value is drawn past
// either end of the data are not compared.
// A color as [red, green, blue, alpha to two decimals], whether written
// "#RRGGBB[AA]" (the site) or "rgba(r,g,b,a)" (TradingView's palettes).
function rgba(color) {
  if (typeof color !== 'string') return null
  let match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color)
  if (match) {
    const n = parseInt(match[1], 16)
    return [n >> 16, (n >> 8) & 255, n & 255, match[2] ? Math.round(parseInt(match[2], 16) / 255 * 100) / 100 : 1]
  }
  match = /^rgba?\(([^)]+)\)$/.exec(color)
  if (!match) return color
  const [r, g, b, a = 1] = match[1].split(',').map(Number)
  return [r, g, b, Math.round(a * 100) / 100]
}
// A na color leaves the bar undrawn: TradingView stores no palette entry,
// the site a fully transparent color. Either way nothing is drawn.
const drawnColor = color => { const value = rgba(color); return Array.isArray(value) && value[3] === 0 ? null : value }

// Each colorer plot's color by bar. TradingView stores an index into the
// study's palette; the site the color itself: a plot's point color (else its
// default), a plotcandle or plotbar bar color, a bgcolor range or a barcolor
// bar. A column is "<plot title>#color" (bgcolor and barcolor use their own
// title).
function compareColors(capture, run, offsets, from) {
  const plots = capture.study.plots, palettes = capture.study.paletteColors ?? {}, colors = run.colors ?? {}, rows = capture.rows
  const groupTitle = target => plots.find(p => p.type === 'ohlc_open' && p.target === target)?.title?.replace(/\.open$/, '')
  const columns = {}
  plots.forEach((plot, index) => {
    let name, offset = 0, siteAt
    if (plot.type === 'colorer' && plot.target?.startsWith('fill_')) {
      const area = capture.study.filledAreas?.find(a => a.id === plot.target), fill = siteFills(capture, run)[plot.target]
      if (!area) return
      name = area.title + '#color'
      const anchor = Object.entries(run.rendering?.ids ?? {}).find(([, id]) => id === fill?.fromSeriesId)?.[0]
      const times = new Map((run.plots?.[anchor] ?? []).map((p, i) => [p.time, i]))
      siteAt = time => times.has(time) ? fill.colors?.[times.get(time)] ?? fill.color ?? null : null
    } else if (plot.type === 'colorer') {
      const target = plots.find(p => p.id === plot.target)?.title
      if (!target) return
      name = target + '#color'
      offset = offsets[target] ?? 0
      const points = new Map((run.plots?.[target] ?? []).map(p => [p.time, p]))
      const fallback = colors.styles?.[target] ?? null
      siteAt = time => points.has(time) ? points.get(time).color ?? fallback : null
    } else if (plot.type === 'ohlc_colorer') {
      const target = groupTitle(plot.target)
      if (!target) return
      name = target + '#color'
      const bars = new Map((colors.candles?.[target] ?? []).map(b => [b.time, b.color]))
      siteAt = time => bars.get(time) ?? null
    } else if (plot.type === 'bg_colorer') {
      name = (plot.title ?? 'bgcolor') + '#color'
      const ranges = colors.backgrounds ?? []
      siteAt = time => ranges.find(b => b.from <= time && time < b.to)?.color ?? null
    } else if (plot.type === 'bar_colorer') {
      name = (plot.title ?? 'barcolor') + '#color'
      const bars = new Map((colors.barColors ?? []).map(b => [b.time, b.color]))
      siteAt = time => bars.get(time) ?? null
    } else return
    // A stored value names a palette entry through the palette's valToIndex.
    const palette = palettes[plot.palette]?.colors ?? {}, entry = capture.study.palettes?.[plot.palette]?.valToIndex
    const stats = {compared: 0, differences: 0, valid: 0, before: {compared: 0, differences: 0}}
    if (offset) stats.offset = offset
    for (const [i, row] of rows.entries()) {
      const drawn = rows[i + offset]
      if (!drawn) continue
      const time = row[0] * 1000, slot = row[index + 1]
      const native = slot === null || slot === undefined ? null : palette[entry ? entry[slot] : slot]?.color ?? null
      const site = siteAt(drawn[0] * 1000)
      const bucket = time >= from ? stats : stats.before
      bucket.compared++
      if (time >= from && native !== null) stats.valid++
      if (JSON.stringify(drawnColor(native)) !== JSON.stringify(drawnColor(site))) {
        bucket.differences++
        if (time >= from && !stats.first) stats.first = {time: new Date(time).toISOString(), native, site}
      }
    }
    columns[name] = stats
  })
  return columns
}

// The site fill that draws a native filled area: the visible one between the
// same two plots or hlines, in declaration order.
function siteFills(capture, run) {
  const plots = capture.study.plots, bands = capture.study.bands ?? [], styles = capture.study.filledAreaStyles ?? {}
  const nameOf = id => plots.find(p => p.id === id)?.title ?? bands.find(b => b.id === id)?.name
  const idToTitle = Object.fromEntries(Object.entries(run.rendering?.ids ?? {}).map(([title, id]) => [id, title]))
  const remaining = [...(run.rendering?.fills ?? [])]
  const matched = {}
  for (const area of capture.study.filledAreas ?? []) {
    if (styles[area.id]?.visible === false) continue
    const ends = [nameOf(area.objAId), nameOf(area.objBId)]
    const at = remaining.findIndex(f => idToTitle[f.fromSeriesId] === ends[0] && idToTitle[f.toSeriesId] === ends[1])
    if (at >= 0) matched[area.id] = remaining.splice(at, 1)[0]
  }
  return matched
}

// hline() and fill() settings: each hline's price, color, style, width and
// visibility against the site's price line, and each fill's ends, flat color
// and visibility against the site's fill. A setting is one comparison.
function compareBandsAndFills(capture, run) {
  const columns = {}, plots = capture.study.plots, bands = capture.study.bands ?? []
  const styleName = ['solid', 'dotted', 'dashed']
  const setting = (name, pairs) => {
    const stats = {compared: 0, differences: 0, valid: 0, before: {compared: 0, differences: 0}}
    for (const [field, native, site] of pairs) {
      stats.compared++
      stats.valid++
      if (JSON.stringify(native) !== JSON.stringify(site)) {
        stats.differences++
        stats.first ??= {field, native, site}
      }
    }
    columns[name] = stats
  }
  bands.forEach((band, i) => {
    const style = capture.study.bandStyles?.[i] ?? {}
    const line = (run.levels ?? []).find(l => l.title === band.name)
    // An unset color is the hline default on both sides.
    setting(band.name + '@hline', [['visible', style.visible !== false, !!line],
      ...(line && style.visible !== false ? [['price', style.value, line.price], ['color', rgba(style.color ?? 'default'), rgba(line.color ?? 'default')],
        ['style', styleName[style.linestyle], line.lineStyle], ['width', style.linewidth ?? 1, line.width ?? 1]] : [])])
  })
  const fills = siteFills(capture, run), styles = capture.study.filledAreaStyles ?? {}
  for (const area of capture.study.filledAreas ?? []) {
    const style = styles[area.id] ?? {}, fill = fills[area.id]
    setting(area.title + '@fill', [['visible', style.visible !== false, !!fill],
      ...(fill && !area.palette ? [['color', rgba(style.color), rgba(fill.color ?? null)]] : [])])
  }
  return columns
}

// The TradingView libraries the site bundles (internal/httpapi/pine_libraries),
// as "import TradingView/<name>/<version>" reads them.
function bundledLibraries() {
  const folder = path.resolve(__dirname, '..', 'internal', 'httpapi', 'pine_libraries')
  return require('node:fs').readdirSync(folder).flatMap(file => {
    const match = /^(.+)-(\d+)(?:-compat)?\.pine$/.exec(file)
    return match ? [{author: 'TradingView', name: match[1], version: Number(match[2]), source: readFileSync(path.join(folder, file), 'utf8')}] : []
  })
}

// The inputs the native chart ran with that differ from their defaults, by
// title, as the site's engine takes overrides.
function inputOverrides(capture) {
  const values = new Map((capture.study.inputs ?? []).map(({id, value}) => [id, value]))
  const overrides = {}
  for (const {id, name, defval} of capture.study.inputsMeta ?? []) {
    if (!/^in_\d+$/.test(id) || !values.has(id) || values.get(id) === defval) continue
    overrides[name] = values.get(id)
  }
  return Object.keys(overrides).length ? overrides : undefined
}

// Plots of a higher timeframe's time or close time: time("M"), time_close("W", ...).
// Their value needs the start of that period, which the chart can have loaded
// before the captured bars.
function plotPeriodTimes(source) {
  const titles = new Set()
  for (const line of source.split('\n')) {
    const match = /^\s*plot\(\s*time(?:_close)?\(\s*"[^"]+".*"([^"]+)"\)\s*$/.exec(line)
    if (match) titles.add(match[1])
  }
  return titles
}

function plotOffsets(source) {
  const offsets = {}
  for (const line of source.split('\n')) {
    const match = /^\s*(?:plot|plotshape|plotchar|plotarrow)\(.*?"([^"]+)".*\boffset\s*=\s*(-?\d+)/.exec(line)
    if (match) offsets[match[1]] = Number(match[2])
  }
  return offsets
}

// The exchange calendar the engine asks for, by year. Up to the last captured
// bar it is the bars' own trading days (a day without a bar is closed);
// after it, the site's published schedule from the calendar snapshot.
const calendarSnapshot = 'pine-site-calendar-multiples-20261124.json'
function tradingCalendars(bars) {
  const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10)
  const traded = new Set(bars.map(bar => day(bar.time)))
  const first = day(bars[0].time), last = day(bars.at(-1).time), years = {}
  // Before the first captured bar, which only precedes the verification
  // window, weekdays count as open.
  for (let t = Date.parse(first.slice(0, 4) + '-01-01T00:00:00Z'); ; t += 86400000) {
    const date = new Date(t).toISOString().slice(0, 10), weekday = new Date(t).getUTCDay()
    if (date > last) break
    ;(years[date.slice(0, 4)] ??= []).push({date, open: date < first ? weekday !== 0 && weekday !== 6 : traded.has(date)})
  }
  for (const row of JSON.parse(readFileSync(path.join(testdata, calendarSnapshot), 'utf8')))
    if (row.date > last) (years[row.date.slice(0, 4)] ??= []).push(row)
  return years
}

// The chart's own symbol settings, in the engine's symbol information shape.
function symbolInfo(chart) {
  const info = chart.symbolInfo
  const [prefix, root] = chart.symbol.split(':')
  const pricescale = info.pricescale, minmove = info.minmov
  return {
    ticker: root, tickerid: chart.symbol, prefix, root, description: info.description ?? root,
    type: info.type, currency: info.currency_code ?? info.currency_id ?? 'TWD', timezone: info.timezone,
    session: info.session, session_extended: info.session_extended ?? info.session,
    pricescale, minmove, mintick: minmove / pricescale, pointvalue: info.pointvalue ?? 1, mincontract: 1,
    country: 'TW', volumetype: 'n/a', timeframes: {finest: '1S', default: chart.resolution},
  }
}

// The site's own symbol information, from a snapshot of its API responses:
// the stock page's feed (web/src/pine-feed.ts) turns /instruments/<code> into
// syminfo exactly as it does for a chart.
async function siteData(index) {
  if (!index.site) return undefined
  const snapshot = JSON.parse(read(index.site.file, index.site.sha256))
  const {createPineFeed} = await import('../web/src/pine-feed.ts')
  const {loadPineEventDataset, loadPineSeedBars} = await import('../web/src/pine-events.ts')
  const siteRead = async requestPath => {
    const hit = snapshot.responses[requestPath]
    if (!hit) throw Object.assign(Error('the site snapshot has no ' + requestPath), {status: 404})
    if (hit.status !== 200) throw Object.assign(Error(hit.body?.error ?? 'HTTP ' + hit.status), {status: hit.status})
    return structuredClone(hit.body)
  }
  const feed = createPineFeed(snapshot.through, siteRead)
  return {
    read: siteRead, through: snapshot.through,
    symbolInfo: symbol => feed.lookupSymbolInfo(symbol),
    // The data requests the probe makes with literal arguments on its own
    // symbol, answered as the stock page answers them (web/src/pine-events.ts).
    async events(source, ticker) {
      const {probeRequests} = await import('./pine-v6-requests.mjs')
      return Promise.all(probeRequests(source, ticker).map(async ({kind, ticker, field, period}) => {
        const request = {kind, ticker, field, period}
        try {
          if (kind === 'seed') return {...request, dataset: await loadPineSeedBars(ticker, field, snapshot.through, siteRead)}
          return {...request, dataset: await loadPineEventDataset(kind, ticker, field, period, snapshot.through, siteRead)}
        }
        catch (error) { return {...request, error: {message: error.message, status: error.status}} }
      }))
    },
  }
}

function same(a, b) {
  if (a === null || a === undefined || Number.isNaN(a)) return b === null || b === undefined || Number.isNaN(b)
  return a === b
}

async function main() {
  const [preview, indexName, output] = process.argv.slice(2)
  assert.ok(preview && indexName && output)
  const dumpIndex = process.argv.indexOf('--dump'), dump = dumpIndex < 0 ? undefined : process.argv[dumpIndex + 1]
  const fromIndex = process.argv.indexOf('--from')
  const indexBytes = readFileSync(path.join(testdata, path.basename(indexName)))
  const index = JSON.parse(indexBytes)
  // An index may start later when the site's data for a request starts later.
  const from = Date.parse((fromIndex < 0 ? index.from ?? '2021-01-01' : process.argv[fromIndex + 1]) + 'T00:00:00+08:00')
  const source = readFileSync(path.join(testdata, index.program), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(sha(source), index.source_sha256)
  const report = {index: path.basename(indexName), index_sha256: sha(indexBytes), program: index.program,
    source_sha256: index.source_sha256, window_start: new Date(from).toISOString(), captures: [], rows: []}
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    const loaded = index.captures.map(ref => {
      const capture = JSON.parse(gunzipSync(read(ref.file, ref.packed_sha256)))
      assert.equal(capture.source, source)
      const titles = capture.study.plots.map(p => plotTitle(p.title))
      const at = Object.fromEntries(inputs.map(t => [t, titles.indexOf(t) + 1]))
      assert.ok(Object.values(at).every(i => i > 0), 'the probe must plot its bar inputs')
      const bars = capture.rows.map(row => ({time: row[0] * 1000, open: row[at['P:open']], high: row[at['P:high']],
        low: row[at['P:low']], close: row[at['P:close']], volume: row[at['P:volume']], closeTime: row[at['P:time_close']]}))
      return {ref, capture, titles, bars}
    })
    // A request for another timeframe of the chart's symbol reads the native
    // bars of the probe's capture at that timeframe ("1D" is requested as "D").
    const feeds = loaded.flatMap(({capture, bars}) => {
      const resolution = capture.chart.resolution, short = resolution.replace(/^1(?=[DWM]$)/, '')
      return [...new Set([resolution, short])].map(timeframe => ({symbol: capture.chart.symbol, timeframe, bars}))
    })
    // A literal ticker the site cannot parse fails on the stock page before any
    // request (parsePineTicker, web/src/pine-data.ts): the replay answers it
    // with that error at every timeframe.
    const {parsePineTicker, pineTimeframes} = await import('../web/src/pine-data.ts')
    for (const [, ticker] of source.matchAll(/request\.security(?:_lower_tf)?\(\s*"([^"]+)"/g)) {
      try { parsePineTicker(ticker) }
      catch (error) {
        for (const timeframe of [...pineTimeframes, 'D', 'W', 'M'])
          feeds.push({symbol: ticker, timeframe, error: {message: error.message, status: error.status}})
      }
    }
    const daily = loaded.find(({capture}) => /^1?D$/.test(capture.chart.resolution))
    const site = await siteData(index)
    if (site) report.site = index.site
    // ticker.new(syminfo.prefix, syminfo.ticker, ..., adjustment.dividends or
    // adjustment.splits) reads the site's own daily prices and corporate actions
    // from its snapshot, built into bars as the stock page builds them.
    const modes = [...new Set([...source.matchAll(/\badjustment\.(dividends|splits)\b/g)].map(m => m[1]))]
    if (modes.length && site) {
      const {loadPineDataset} = await import('../web/src/pine-data.ts')
      for (const {capture} of loaded) for (const mode of modes) {
        const symbol = capture.chart.symbol, resolution = capture.chart.resolution
        const ticker = '=' + JSON.stringify({adjustment: mode, symbol})
        const timeframes = [...new Set([resolution, resolution.replace(/^1(?=[DWM]$)/, '')])]
        try {
          const dataset = await loadPineDataset(symbol, resolution, site.through, site.read, undefined, {adjustment: mode})
          const bars = dataset.bars.map(b => ({time: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, closeTime: b.closeTime}))
          // Once the bars load, the engine also asks for the adjusted
          // ticker's symbol information, which the stock page's feed derives
          // from the same instrument.
          const symbolInfo = await site.symbolInfo(ticker)
          for (const timeframe of timeframes) feeds.push({symbol: ticker, timeframe, bars, symbolInfo, adjusted: true})
        } catch (error) {
          for (const timeframe of timeframes) feeds.push({symbol: ticker, timeframe, error: {message: error.message, status: error.status}})
        }
      }
    }
    for (const {ref, capture, titles, bars} of loaded) {
      const market = {symbol: capture.chart.symbol, session: capture.chart.sessionId ?? 'regular',
        timeframe: capture.chart.resolution, symbolInfo: site ? await site.symbolInfo(capture.chart.symbol) : symbolInfo(capture.chart)}
      const events = site ? await site.events(source, market.symbolInfo.tickerid) : []
      // A colorer plot holds palette indexes of another plot's colors, not values.
      const compared = titles.filter((t, i) => !inputs.includes(t) && !/colorer$/.test(capture.study.plots[i].type))
      const offsets = plotOffsets(source)
      const periodTimes = plotPeriodTimes(source)
      // TradingView had loaded bars before the captured ones (seriesBars counts
      // them) that the replay lacks. A period time is na until a period starts
      // on a loaded bar, so the two sides share their input only from the first
      // period boundary inside the capture; the bars before it are recorded as
      // warm-up and not compared.
      const earlierBars = (capture.seriesBars ?? 0) > capture.rows.length && capture.rows[0][0] * 1000 >= from
      // A weekly or monthly chart takes its trading days from the daily capture.
      const days = /^\d*[WM]$/.test(market.timeframe) && daily ? daily.bars : bars
      const drawn = capture.drawings ? {drawings: true, tables: true, polylines: true, rendering: true} : {}
      if (capture.study.paletteColors) drawn.colors = true
      if (/^\s*import\s+TradingView\//m.test(source)) drawn.libraries = bundledLibraries()
      // A probe of its own library lists the published versions' sources,
      // as the stock page reads them from the member's script library.
      if (index.libraries) drawn.libraries = [...drawn.libraries ?? [], ...index.libraries.map(lib =>
        ({author: lib.author, name: lib.name, version: lib.version, source: read(lib.file, lib.sha256).toString('utf8')}))]
      const overrides = inputOverrides(capture)
      if (overrides) drawn.initialInputs = overrides
      if (capture.study.bands || capture.study.filledAreas) Object.assign(drawn, {priceLevels: true, rendering: true})
      const run = await executeChart(page, source, bars, market, false, compared, feeds.filter(f => f.symbol === market.symbol || f.error || f.adjusted), events, 'static', {}, [], {fullDiagnostic: true, calendars: tradingCalendars(days), timeout: 300_000, ...drawn})
      const summary = {file: ref.file, symbol: market.symbol, resolution: market.timeframe, bars: bars.length,
        ...(overrides && {inputs: overrides}), status: run.status, ...(run.message && {message: run.message}), columns: {}}
      if (run.status === 'model' && dump) {
        // Every compared column of the site run, for investigating a difference.
        const zlib = require('node:zlib')
        const series = compared.map(t => new Map((run.plots[t] ?? []).map(p => [p.time, p.value])))
        writeFileSync(dump, zlib.gzipSync(JSON.stringify({file: ref.file, titles: compared,
          rows: bars.map(bar => [bar.time / 1000, ...series.map(points => points.get(bar.time) ?? null)])})))
      }
      if (run.status === 'model') {
        for (const title of compared) {
          const column = titles.indexOf(title) + 1
          const points = new Map((run.plots[title] ?? []).map(p => [p.time, p.value]))
          const stats = {compared: 0, differences: 0, valid: 0, before: {compared: 0, differences: 0}}
          const offset = offsets[title] ?? 0
          if (offset) stats.offset = offset
          let warming = earlierBars && periodTimes.has(title)
          for (const [i, row] of capture.rows.entries()) {
            const drawn = capture.rows[i + offset]
            if (!drawn) continue
            if (warming && (i === 0 || row[column] === capture.rows[i - 1][column])) {
              stats.warmup = {bars: (stats.warmup?.bars ?? 0) + 1, through: new Date(row[0] * 1000).toISOString()}
              continue
            }
            warming = false
            const time = row[0] * 1000, native = row[column], site = points.get(drawn[0] * 1000)
            const bucket = time >= from ? stats : stats.before
            bucket.compared++
            if (time >= from && native !== null) stats.valid++
            if (!same(native, site)) {
              bucket.differences++
              if (time >= from && !stats.first) stats.first = {time: new Date(time).toISOString(), native, site: site ?? null}
              if (time >= from && typeof native === 'number' && typeof site === 'number') {
                const relative = Math.abs(native - site) / Math.max(Math.abs(native), Number.MIN_VALUE)
                stats.maxRelative = Math.max(stats.maxRelative ?? 0, relative)
              }
            }
          }
          summary.columns[title] = stats
        }
        if (capture.study.paletteColors) Object.assign(summary.columns, compareColors(capture, run, offsets, from))
        if (capture.study.bands || capture.study.filledAreas) Object.assign(summary.columns, compareBandsAndFills(capture, run))
        // The drawings left after the last bar, one column per field.
        if (capture.drawings) Object.assign(summary.columns, compareDrawings(nativeDrawings(capture), siteDrawings(run, bars)))
      }
      report.captures.push(summary)
      process.stdout.write(`${ref.file}\t${run.status}\t${Object.values(summary.columns).filter(c => c.differences).length} differing columns\n`)
    }
  })
  for (const row of index.rows) {
    const checks = report.captures.flatMap(c => row.columns.map(title => c.columns[title] ?? {compared: 0, differences: 1, missing: true}))
    // Every capture compares each column without a difference, and each column
    // has a value on at least one capture (an ETF can have none on its own).
    const passed = checks.length > 0 && checks.every(c => c.compared > 0 && c.differences === 0) &&
      row.columns.every(title => report.captures.some(c => c.columns[title]?.valid > 0))
    report.rows.push({kind: row.kind, name: row.name, columns: row.columns, passed,
      compared: checks.reduce((n, c) => n + c.compared, 0), differences: checks.reduce((n, c) => n + c.differences, 0)})
  }
  report.passed = report.rows.every(r => r.passed)
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(JSON.stringify({rows: report.rows.length, passed: report.rows.filter(r => r.passed).length}) + '\n')
  for (const row of report.rows.filter(r => !r.passed)) {
    const firsts = report.captures.flatMap(c => row.columns.map(t => [t, c.columns[t]?.first, c.columns[t]?.maxRelative]))
      .filter(([, f]) => f).map(([t, f, m]) => `${t}${f.time ? ' @' + f.time.slice(0, 10) : ''} native=${JSON.stringify(f.native)} site=${JSON.stringify(f.site)}${m ? ' rel=' + m.toExponential(2) : ''}`)
    process.stdout.write(`FAIL ${row.name}: ${firsts.join(' | ')}\n`)
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
