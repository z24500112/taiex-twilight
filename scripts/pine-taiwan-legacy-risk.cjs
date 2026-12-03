const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { localTradeTime } = require('./pine-taiwan-legacy-stop-limit.cjs')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')

const fixtureName = 'pine-tv-taiwan-legacy-risk-20261125.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(join(replayInputs, name))
const fields = ['time', 'open', 'high', 'low', 'close', 'volume']

function fingerprint(value) {
  let hash = 2166136261
  for (const character of value) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function visibleNumber(raw) {
  if (raw === '∅') return null
  assert.match(raw, /^[+−]?[\d,]+(?:\.\d+)?$/)
  return Number(raw.replaceAll(',', '').replace('−', '-'))
}

function propertiesOf(lines) {
  function valuesAfter(name, count) {
    const label = lines.indexOf('- generic: ' + name)
    assert.ok(label >= 0, name)
    return lines.slice(label + 1, label + count + 1).map(line => line.slice(line.indexOf(':') + 2).replace(/^"|"$/g, ''))
  }
  assert.equal(valuesAfter('Initial capital', 3)[2], 'TWD')
  assert.equal(valuesAfter('Default order size', 3)[2], 'Quantity')
  assert.equal(valuesAfter('Commission', 3)[2], 'Percent')
  assert.equal(valuesAfter('Slippage', 2)[1], 'ticks')
  assert.equal(valuesAfter('Bar detalization', 2)[1], 'Default (4 ticks per bar)')
  assert.equal(valuesAfter('Script execution', 2)[1], 'On bar close')
  assert.equal(valuesAfter('Limit order execution', 2)[1], 'Requested price')
  const delay = valuesAfter('Order execution delay', 2)[1]
  assert.ok(delay === 'None' || delay === 'One tick')
  return {
    initial_capital: visibleNumber(valuesAfter('Initial capital', 1)[0]), currency: 'TWD',
    default_qty_type: 'fixed', default_qty_value: visibleNumber(valuesAfter('Default order size', 1)[0]),
    pyramiding: visibleNumber(valuesAfter('Pyramiding', 1)[0]),
    commission_type: 'percent', commission_value: visibleNumber(valuesAfter('Commission', 1)[0]),
    slippage: visibleNumber(valuesAfter('Slippage', 1)[0]),
  }
}

async function readExactChart(spec, bars) {
  const packed = await read(spec.file)
  assert.equal(sha(packed), spec.sha256)
  const exported = gunzipSync(packed)
  assert.equal(sha(exported), spec.csv_sha256)
  const chart = parseChartExport(exported, spec.columns)
  assert.equal(chart.length, spec.rows)
  const window = chart.filter(({ bar }) => bar.time >= spec.first && bar.time <= spec.last)
  assert.equal(window.length, bars.length)
  for (const [i, { bar }] of window.entries()) {
    assert.ok(!bars[i].forming, i)
    for (const field of fields) assert.equal(bar[field], bars[i][field], 'Exact chart ' + i + '/' + field)
  }
  return { window, nativeThrough: localTradeTime(chart.at(-1).bar.time, 'day') }
}

function chartRows(title, observed, exact, columns) {
  assert.equal(observed.length, exact.length)
  const plots = new RegExp('^- row "' + title + ' ' + columns.map(column => column + ' ([^ ]+)').join(' ') + '":$')
  return observed.map(([label, input, plot], i) => {
    const { bar } = exact[i]
    const date = label.match(/^- generic: (\w{3}) (\d{2}) (\w{3}) '(\d{2})$/)
    assert.ok(date, label)
    assert.equal(localTradeTime(Date.parse(date[3] + ' ' + date[2] + ', 20' + date[4] + ' 09:00:00 +08:00'), 'day'), localTradeTime(bar.time, 'day'))
    const match = input.match(/^\- row "2330 · 1D · TWSE Open ([\d,]+) High ([\d,]+) Low ([\d,]+) Close ([\d,]+) Change .* Vol ([\d.]+) M Last day change /)
    assert.ok(match, input)
    for (const [j, field] of ['open','high','low','close'].entries()) assert.equal(visibleNumber(match[j + 1]), bar[field])
    // The Data window abbreviates volume, while the pinned chart CSV supplies the exact volume.
    assert.ok(Math.abs(Number(match[5]) * 1e6 - bar.volume) <= 5000, input)
    const values = plot.match(plots)?.slice(1).map(visibleNumber)
    assert.ok(values && values[0] === i, plot)
    return { bar, values }
  })
}

function readTrades(table) {
  assert.deepEqual(table.headers, ['Trade number', '', 'Type', 'Date and time', 'Signal', 'Price', 'Size', 'Net PnL', 'Return', 'Commission', 'Duration (bars)'])
  const pair = raw => raw.split('\n')
  const date = raw => localTradeTime(Date.parse(raw + ' 09:00:00 +08:00'), 'day')
  return table.entries.toReversed().map(([number, , type, time, signal, price, size, pnl, , fee, duration], i) => {
    const order = number.match(/^(\d+)(Long|Short)$/)
    assert.ok(order && Number(order[1]) === i + 1 && type === 'Exit\nEntry', number)
    const [exitWhen, entryWhen] = pair(time), [exitId, entryId] = pair(signal)
    const open = exitWhen === 'Open', entryDate = date(entryWhen), exitDate = open ? undefined : date(exitWhen)
    const prices = pair(price), [entryPrice, entryCurrency] = prices.slice(-2)
    assert.ok(entryDate && entryId && exitId && entryCurrency === 'TWD', number)
    if (open) assert.deepEqual([exitId, prices[0], prices.length], ['Open', '—', 3])
    else assert.ok(exitDate && prices[1] === 'TWD' && prices.length === 4, number)
    assert.equal(pair(fee)[1], 'TWD')
    assert.equal(pair(pnl)[1], 'TWD')
    return { side: order[2].toLowerCase(), open, entryDate, entryId,
      entryPrice: visibleNumber(entryPrice), qty: visibleNumber(pair(size)[0]), commission: visibleNumber(pair(fee)[0]),
      // Open rows show duration and unrealized P&L through Nov 25. The site input receipt ends Nov 24.
      ...!open && { exitDate, exitId, exitPrice: visibleNumber(prices[0]),
        pnl: visibleNumber(pair(pnl)[0]), duration: visibleNumber(duration) } }
  })
}

async function replay(page, fixture, spec, market, bars, exact, calendars, group, trades) {
  const { id, version } = spec, program = fixture.sources[id]
  const columns = fixture.captures[0].columns
  const source = (await read(program.file)).toString()
  assert.equal(source.split('\n')[0], '//@version=' + version)
  assert.equal(sha(source), program.sha256)
  assert.equal(fingerprint(source), spec.sourceHash)
  const observed = fixture.rows.map(([date, input, row], i) => {
    if (!group) return [date, input, row.replace('legacy 1', 'legacy ' + version)]
    const fields = group.plots[i].split('|').map((value, j) => columns[j] + ' ' + value)
    return [date, input, '- row "' + program.title + ' ' + fields.join(' ') + '":']
  })
  const oldTitle = fixture.sources[version === 4 ? 'legacy-v4' : 'legacy-v1'].title
  const settings = (version === 4 ? fixture.v4Properties : fixture.properties).map(line => line.replace(oldTitle, program.title))
  assert.equal(fingerprint(JSON.stringify(group ? observed.map(row => row[2]) : observed)), spec.plotHash ?? spec.dataHash)
  assert.equal(fingerprint(JSON.stringify(group?.trades ?? fixture.trades.entries)), spec.tradeHash)
  assert.equal(fingerprint(JSON.stringify(settings)), spec.propsHash ?? spec.propertiesHash)
  const rows = chartRows(program.title, observed, exact, columns)
  if (!group && version === 4) assert.deepEqual(rows, exact, 'Repeat agrees with the earlier exact native export')
  const props = propertiesOf(settings)
  const clock = Date.parse(spec.plotCaptured)
  const run = await executeChart(page, source, bars, market, true, columns, [], [], 'static', props, [], { replayStartAt: clock, calendars })
  const nativeOpen = trades.filter(trade => trade.open).length
  const result = { id, version, rule: group?.rule, source_sha256: program.sha256, inputBars: bars.length,
    nativeTrades: trades.length, nativeOpen, props, status: run.status }
  if (run.status !== 'model') return { ...result, message: run.message }
  const checks = {}, indexByTime = new Map(bars.map((bar, index) => [bar.time, index]))
  for (const [i, title] of columns.entries()) {
    const byTime = new Map(run.plots[title]?.map(point => [point.time, point.value]))
    for (const row of rows) record(checks, title, row.bar.time, row.values[i], byTime.get(row.bar.time))
  }
  record(checks, 'ledger.count', bars.at(-1).time, trades.length, run.fills.length)
  for (const [i, expected] of trades.entries()) {
    const trade = run.fills[i], entry = trade?.entry, exit = trade?.exit
    const actual = { side: trade?.side, open: trade && !exit, entryDate: localTradeTime(entry?.time, 'day'), exitDate: localTradeTime(exit?.time, 'day'),
      entryId: entry?.id, exitId: exit?.id, entryPrice: entry?.price, exitPrice: exit?.price, qty: trade?.qty,
      pnl: trade?.pnl, commission: trade?.commission, duration: indexByTime.get(exit?.time) - indexByTime.get(entry?.time) }
    for (const [field, value] of Object.entries(expected)) record(checks, 'ledger.' + field, i + 1, value, actual[field])
  }
  return { ...result, siteTrades: run.fills.length, siteOpen: run.fills.filter(trade => !trade.exit).length,
    totals: totals(Object.values(checks)), checks }
}

async function main() {
  const [dist, output, receipt, beforePath] = process.argv.slice(2)
  assert.ok(dist && output && receipt, 'Pass a preview build, report path and site API receipt')
  const { native: fixture, inputs, bars, market, calendars } = await loadStrategyInputs(fixtureName, receipt)
  assert.deepEqual(fixture.runs.map(run => run.version), [1, 2, 3, 4])
  const { window: exact, nativeThrough } = await readExactChart(fixture.captures[0], bars)
  inputs.input_chart = fixture.captures[0].csv_sha256
  const groups = [{ runs: fixture.runs, trades: fixture.trades.entries }, ...fixture.groups]
  for (const group of groups) assert.deepEqual(group.runs.map(run => run.version), [1, 2, 3, 4])
  const before = beforePath ? JSON.parse(await readFile(beforePath, 'utf8')) : undefined
  if (before) assert.deepEqual(before.inputs, inputs, 'Baseline has identical native and site inputs')
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const cases = []
    for (const group of groups) {
      const trades = readTrades({ headers: fixture.trades.headers, entries: group.trades })
      for (const spec of group.runs) {
        const row = await replay(page, fixture, spec, market, bars, exact, calendars, group.rule ? group : undefined, trades)
        cases.push(row)
        console.log(JSON.stringify({ id: row.id, status: row.status, totals: row.totals, message: row.message,
          different: Object.entries(row.checks ?? {}).filter(([, check]) => check.differences).map(([key, check]) => [key, check.examples[0]]) }))
      }
    }
    const summary = { ...totals(cases.flatMap(row => row.totals ? [row.totals] : [])),
      passed: cases.filter(row => row.status === 'model' && row.totals.differences === 0).length,
      trades: cases.reduce((sum, row) => sum + row.nativeTrades, 0),
      open: cases.reduce((sum, row) => sum + row.nativeOpen, 0) }
    const passed = summary.passed === cases.length
    const baseline = before && { runtime_sha256: before.runtime_sha256, summary: before.summary }
    const pending = cases.filter(row => row.nativeOpen).map(row => ({
      id: row.id, trades: row.nativeOpen, fields: ['open P&L', 'open duration'],
      nativeThrough, siteThrough: fixture.window.at(-1),
      reason: 'The native open positions are marked on a subsequent day outside the verified site window',
    }))
    await writeFile(output, JSON.stringify({ runtime_sha256, inputs, fixture: fixtureName, cases, summary, baseline, pending, passed }, null, 2) + '\n')
    if (!passed) process.exitCode = 1
  })
}

main().catch(error => { console.error(error); process.exitCode = 1 })
