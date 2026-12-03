// Replay saved strategy logs against timestamp-matched Taiwan stock API inputs.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { captureFiles, marketOf, record, sameBar, totals } = require('./pine-taiwan-earnings.cjs')
const { dailyRefreshFromAPI, siteArchive } = require('./pine-taiwan-lower-timeframes.cjs')

const minuteName = 'pine-tv-taiwan-lower-timeframes-20261124.json'
const calendarName = 'pine-site-calendar-multiples-20261124.json'
const barColumns = ['closeTime', 'open', 'high', 'low', 'close', 'volume', 'mintick', 'position', 'average',
  'openTrades', 'closedTrades', 'netProfit', 'equity', 'confirmed']
const columns = {
  TWENTRY: ['id', 'entryTime', 'entryPrice', 'size'],
  TWEXIT: ['id', 'exitId', 'entryTime', 'exitTime', 'entryPrice', 'exitPrice', 'size', 'profit'],
}
const plots = { Position: 'position', 'Net profit': 'netProfit' }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs, name))

function parseRows(messages, barTag) {
  const rows = new Map()
  for (const message of messages) {
    const [tag, stamp, ...cells] = message.split('~')
    const time = Number(stamp)
    const fields = tag === barTag ? barColumns : columns[tag]
    assert.ok(Number.isSafeInteger(time) && fields, message)
    const index = tag === barTag ? 0 : Number(cells.shift())
    assert.ok(Number.isSafeInteger(index) && index >= 0 && cells.length === fields.length, message)
    const key = JSON.stringify([tag, time, index])
    assert.ok(!rows.has(key), message)
    const values = Object.fromEntries(fields.map((field, i) => {
      const cell = cells[i]
      if (field === 'id' || field === 'exitId') return [field, cell]
      if (cell === 'NaN') return [field, null]
      if (field === 'confirmed') {
        assert.ok(cell === 'true' || cell === 'false', message)
        return [field, cell === 'true']
      }
      assert.ok(cell && Number.isFinite(Number(cell)), message)
      return [field, Number(cell)]
    }))
    rows.set(key, { tag, time, index, values })
  }
  return rows
}

function tradeValues(trade) {
  return { id: trade?.entry?.id, exitId: trade?.exit?.id, entryTime: trade?.entry?.time,
    exitTime: trade?.exit?.time, entryPrice: trade?.entry?.price, exitPrice: trade?.exit?.price,
    size: trade?.side === 'short' ? -trade.qty : trade?.qty, profit: trade?.pnl }
}

async function replay(page, sample, bars, market, calendars, barTag, {props = {}, ...options} = {}) {
  const { spec, source, rows } = sample
  const chart = [...rows.values()].filter(row => row.tag === barTag)
  assert.deepEqual([chart.length, chart[0].time, chart.at(-1).time], [spec.bars, spec.first, spec.last], spec.id)
  assert.deepEqual(chart.map(row => row.time), bars.map(bar => bar.time), spec.id + ' input timestamps')
  for (const [i, { time, values }] of chart.entries()) {
    assert.ok(sameBar({ time, ...values }, bars[i]) && values.confirmed === !bars[i].forming &&
      values.mintick === market.symbolInfo.mintick, spec.id + ' input ' + time)
  }

  const run = await executeChart(page, source, bars, market, true, Object.keys(plots), [], [], 'static', props, [], { ...options, logs: true, calendars })
  const result = { id: spec.id, version: spec.version, verify: spec.verify, onClose: spec.onClose, status: run.status,
    source_sha256: sample.sourceHash, csv_sha256: spec.csv_sha256, chartBars: chart.length }
  if (run.status !== 'model') return { ...result, message: run.message }

  const actual = parseRows(pineMessages(run.logs, new RegExp('^(?:' + barTag + '|TWENTRY|TWEXIT)~')), barTag)
  const rendered = Object.fromEntries(Object.keys(plots).map(title =>
    [title, new Map(run.plots[title].map(point => [point.time, point.value]))]))
  const checks = {}
  for (const [key, { tag, time, values }] of rows) {
    const found = actual.get(key)
    record(checks, tag + '.present', time, true, !!found)
    for (const [field, value] of Object.entries(values)) {
      record(checks, tag + '.' + field, time, value, found?.values[field])
    }
    if (tag === barTag) for (const [title, field] of Object.entries(plots)) {
      record(checks, 'plot.' + title, time, values[field], rendered[title].get(time))
    }
  }
  for (const [key, { tag, time }] of actual) {
    if (!rows.has(key)) record(checks, tag + '.present', time, false, true)
  }
  const nativeOrder = JSON.stringify([...rows.keys()])
  record(checks, 'log.order', spec.last, nativeOrder, JSON.stringify([...actual.keys()]))

  const nativeTrades = [...rows.values()].filter(row => row.tag === 'TWEXIT')
  const closed = run.fills.filter(trade => trade.exit)
  record(checks, 'ledger.count', spec.last, nativeTrades.length, closed.length)
  for (const [i, { values }] of nativeTrades.entries()) {
    const observed = tradeValues(closed[i])
    for (const [field, value] of Object.entries(values)) {
      record(checks, 'ledger.' + field, values.exitTime, value, observed[field])
    }
  }
  const nativeOpen = [...rows.values()].filter(row => row.tag === 'TWENTRY' && row.time === spec.last)
  const open = run.fills.filter(trade => !trade.exit)
  let active
  if (nativeOpen.length || open.length) {
    active = { nativeOpen: nativeOpen.length, siteOpen: open.length }
    record(checks, 'openLedger.count', spec.last, nativeOpen.length, open.length)
    for (const [i, { time, values }] of nativeOpen.entries()) {
      const observed = tradeValues(open[i])
      for (const [field, value] of Object.entries(values)) {
        record(checks, 'openLedger.' + field, time, value, observed[field])
      }
    }
  }
  return { ...result, nativeRows: rows.size, siteRows: actual.size, nativeTrades: nativeTrades.length,
    siteTrades: closed.length, ...active, totals: totals(Object.values(checks)), checks }
}

async function loadStrategyInputs(fixtureName, receipt, { higherTimeframes = [] } = {}) {
  const [nativeBytes, minuteBytes, calendarBytes] = await Promise.all([read(fixtureName), read(minuteName), read(calendarName)])
  const native = JSON.parse(nativeBytes), minutes = JSON.parse(minuteBytes), calendar = JSON.parse(calendarBytes)
  const inputs = { native: sha(nativeBytes), minutes: sha(minuteBytes), calendar: sha(calendarBytes) }
  const dailyRefresh = await dailyRefreshFromAPI(receipt, inputs)
  const site = await siteArchive(minutes, receipt, inputs, calendar, { fullDaily: true, dailyRefresh, higherTimeframes })
  const [from, through] = native.window.map(date => Date.parse(date + 'T00:00:00+08:00'))
  const ticker = native.symbol.split(':').at(-1)
  const bars = site.lookup.get(ticker + '-' + native.timeframe).filter(bar => bar.time >= from && bar.time < through + 86_400_000)
  const symbolInfo = site.info.get(ticker)
  assert.equal(symbolInfo.mintick, native.mintick)
  const market = { ...marketOf(native), symbolInfo }
  const calendars = Object.groupBy(calendar, row => row.date.slice(0, 4))
  return { native, inputs, site, ticker, bars, market, calendars }
}

async function main(fixtureName, barTag) {
  const [dist, output, receipt, beforeFile] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass the preview build, report path and site API receipt')
  const { native, inputs, site, ticker, bars, market, calendars } = await loadStrategyInputs(fixtureName, receipt)
  const samples = await Promise.all(native.captures.map(async spec => {
    const program = native.sources[spec.id]
    const { raw, source } = await captureFiles({ ...spec, program })
    const messages = messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length, spec.rows, spec.id)
    return { spec, source, sourceHash: program.sha256, rows: parseRows(messages, barTag) }
  }))
  let restriction
  if (native.restriction) {
    const program = native.sources[native.restriction.id]
    assert.equal(sha((await read(program.file)).toString('utf8').replaceAll('\r\n', '\n').trimEnd()), program.sha256)
    restriction = { ...native.restriction, source_sha256: program.sha256, status: 'pending' }
  }

  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const sample of samples) {
      const { timeframe, first, last } = sample.spec
      const inputBars = timeframe
        ? site.lookup.get(ticker + '-' + timeframe).filter(bar => bar.time >= first && bar.time <= last)
        : bars
      const row = await replay(page, sample, inputBars, { ...market, timeframe: timeframe ?? market.timeframe }, calendars, barTag)
      if (timeframe) row.timeframe = timeframe
      cases.push(row)
      console.log(JSON.stringify({ id: row.id, status: row.status, counts: row.totals, trades: [row.nativeTrades, row.siteTrades],
        different: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences).map(([name]) => name), message: row.message }))
    }
    const summary = { ...totals(cases.flatMap(row => row.totals ? [row.totals] : [])),
      chartBars: bars.length, passed: cases.filter(row => row.status === 'model' && row.totals.differences === 0).length,
      trades: cases.reduce((count, row) => count + (row.nativeTrades ?? 0), 0) }
    const before = beforeFile && JSON.parse(await readFile(beforeFile, 'utf8'))
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary,
      cases: before.cases.map(row => ({ id: row.id, status: row.status, totals: row.totals })) }
    await writeFile(output, JSON.stringify({ runtime_sha256, inputs, symbol: native.symbol, timeframe: native.timeframe,
      first: bars[0]?.time, last: bars.at(-1)?.time, summary, cases, restriction, baseline }, null, 2) + '\n')
    if (summary.passed !== samples.length) process.exitCode = 1
  })
}

module.exports = { main, loadStrategyInputs, parseRows, replay }
