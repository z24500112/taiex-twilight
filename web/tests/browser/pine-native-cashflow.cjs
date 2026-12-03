const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { pineMessages, sameValue } = require('./pine-logs.cjs')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-tsmc-cashflow-20261123.json'
const fixtureHash = '19ec8fb5501fdb0aa6a3b56d74387d80e51afa10234977f4f04ed44615b7f110'
const chartHash = '165ac28bbfdf81d3001afe88a992208b2aebc93a707ce847b86ce39e82b4b8d4'
const sha = value => createHash('sha256').update(value).digest('hex')

function comparePlot(points, rows, column, skip) {
  assert.equal(points.length, rows.length)
  const check = {compared:0, missing:0, skipped:skip, differences:0, timeDifferences:0}
  for (const [i, row] of rows.entries()) {
    const point = points[i], expected = row.values[column]
    if (point.time !== row.bar.time) check.timeDifferences++
    if (i < skip) continue
    check.compared++
    if (expected === null) check.missing++
    if (point.value !== expected) {
      check.differences++
      check.first ??= {time:row.bar.time, expected, actual:point.value}
    }
  }
  return check
}

async function replayNativeCashFlows(page) {
  const text = (await readFile(path.join(replayInputs, fixtureName), 'utf8')).replaceAll('\r\n', '\n')
  assert.equal(sha(text), fixtureHash)
  const fixture = JSON.parse(text)
  const chart = await readFile(path.join(replayInputs, fixture.chartFile))
  assert.equal(sha(chart), chartHash)
  const titles = fixture.fields.flatMap(({name}) => [name, name+'New'])
  const rows = parseChartExport(chart, titles)
  assert.equal(rows.length, fixture.chartBars)
  const {symbol, timeframe, timezone, session, currency} = fixture.chart
  const market = {symbol, timeframe, session, symbolInfo:{tickerid:symbol, ticker:'2330', prefix:'TWSE', type:'stock',
    currency, timezone, session:'0900-1330:23456', mintick:5, pointvalue:1}}
  const datasets = fixture.fields.map(({financialId:field,period}, i) => ({kind:'financial', ticker:symbol, field, period,
    dataset:{unit:currency, items:rows.filter(r=>r.values[i*2+1]!==null).map(r=>({time:r.bar.time, value:r.values[i*2+1]}))}}))
  const captures = []
  for (const capture of fixture.captures) {
    const {version, source_sha256, chart_sha256, logs_sha256} = capture
    const source = capture.sourceLines.join('\n')
    assert.equal(sha(source), source_sha256)
    assert.equal(chart_sha256, chartHash)
    assert.equal(sha(capture.logs.join('\n')), logs_sha256)
    const nativeLogs = capture.logs.map(csv => csv.slice(csv.indexOf(',')+1))
    const closes = new Map(nativeLogs.map(message => {
      const [, , , time, close] = message.split('|')
      return [Number(time), Number(close)]
    }))
    assert.equal(closes.size, 31)
    // The plot export records bar opens. Use the logged closes for the log
    // comparison and the regular Taiwan session for the other daily bars.
    const bars = rows.map(({bar}) => ({...bar, closeTime:closes.get(bar.time) ?? bar.time+16200000}))
    const run = await executeChart(page, source, bars, market, false, titles, [], datasets, 'static', {}, [], {reads:true,logs:true})
    const logs = pineMessages(run.logs,/^TVCASH[56]\|/)
    assert.equal(run.status, 'model', run.message)
    const checks = Object.fromEntries(fixture.fields.map(({name, financialId, period}, i) => {
      const updates = datasets[i].dataset.items
      const first = rows.findIndex(r=>r.values[i*2+1]!==null)
      const skip = first === -1 ? 0 : first
      // A carry-forward value present before the first exported update needs
      // the earlier source point to reproduce it. Retain these cells as gaps in evidence.
      return [name,{financialId, period, updates:updates.length, firstUpdate:updates[0]?.time??null,
        on:comparePlot(run.plots[name+'New'], rows, i*2+1, 0), off:comparePlot(run.plots[name], rows, i*2, skip)}]
    }))
    const logDiffs = logs.length === nativeLogs.length
      ? nativeLogs.filter((line, i) => !sameValue(logs[i],line)).length
      : Math.max(logs.length,nativeLogs.length)
    captures.push({version, source_sha256, chart_sha256, logs_sha256, status:run.status, reads:run.reads, checks,
      loggedRows:logs.length, logDifferences:logDiffs,
      ...(logDiffs && {firstLogDifference:nativeLogs.findIndex((line,i)=>!sameValue(logs[i],line))})})
  }
  const comparisons = captures.flatMap(c=>Object.values(c.checks).flatMap(c=>[c.on,c.off]))
  const sum = field => comparisons.reduce((total,check)=>total+check[field],0)
  return {source:fixture.source, fixture:'testdata/'+fixtureName, fixture_sha256:fixtureHash, chartFile:'testdata/'+fixture.chartFile,
    chart_sha256:chartHash, chart:fixture.chart, firstSession:fixture.firstSession, lastSession:fixture.lastSession,
    bars:rows.length, captures, comparisons:sum('compared'), missing:sum('missing'), skipped:sum('skipped'),
    differences:sum('differences'), timeDifferences:sum('timeDifferences'), logDifferences:captures.reduce((total,c)=>total+c.logDifferences,0)}
}

async function main() {
  const [dist, output] = process.argv.slice(2)
  if (!output) throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist, async (page, runtime_sha256) => {
    const report = await replayNativeCashFlows(page)
    await writeFile(output, JSON.stringify({runtime_sha256, ...report}, null, 2)+'\n')
    const {bars, comparisons, missing, skipped, differences, timeDifferences, logDifferences} = report
    console.log(JSON.stringify({bars, comparisons, missing, skipped, differences, timeDifferences, logDifferences}))
    if (differences || timeDifferences || logDifferences) process.exitCode = 1
  })
}

module.exports = {replayNativeCashFlows}
if (require.main === module) main().catch(error=>{console.error(error);process.exitCode=1})
