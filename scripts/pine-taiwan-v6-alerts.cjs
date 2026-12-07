// node --experimental-strip-types scripts/pine-taiwan-v6-alerts.cjs <preview> <report>
// The alert probes of 2026-12-07 (testdata/pine-tv-taiwan-v6-alerts-20261207.json)
// replayed live on the site, bar by bar, with the bars TradingView's alert
// server read: the chart's history before the day, and for the day's 53 bars
// the chart's open with the close and volume each alert() message printed.
// The report lists what the site's alerts log receives next to TradingView's
// alert log.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync, writeFileSync} = require('node:fs')
const path = require('node:path')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const testdata = path.resolve(__dirname, '../testdata')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = (file, want) => {
  const bytes = readFileSync(path.join(testdata, file))
  if (want) assert.equal(sha(bytes), want, file)
  return bytes
}
const minute = 60_000
const day = Date.parse('2026-12-07T09:00:00+08:00')
const sessionEnd = Date.parse('2026-12-07T13:25:00+08:00')

function inputs(index) {
  const log = JSON.parse(read(index.log.file, index.log.sha256))
  const chart = JSON.parse(read(index.bars.file, index.bars.sha256)).bars
  const [pineAlerts] = index.programs[0].alerts
  const seen = new Map(log.fires.filter(f => f.alert_id === pineAlerts.alert_id).map(f => {
    const [, time, close, volume] = f.message.split('|')
    return [Number(time), {close: Number(close), volume: Number(volume)}]
  }))
  const bars = chart.map(([t, open, high, low, close, volume]) => {
    const time = t * 1000
    // A day's last continuous bar ends at 13:25, as every other bar after five minutes.
    const bar = {time, closeTime: time + 5 * minute, open, high, low, close, volume}
    const live = seen.get(time)
    // The day's bars as the alert server read them; their highs and lows are not known.
    return live ? {...bar, close: live.close, volume: live.volume, high: Math.max(open, live.close), low: Math.min(open, live.close)} : bar
  })
  assert.equal(bars.filter(b => b.time >= day).length, seen.size)
  return {log, bars}
}

// Each live bar opens, then closes; the next bar opening is a separate delivery.
function liveUpdates(bars) {
  const history = bars.filter(b => b.time < day)
  const live = bars.filter(b => b.time >= day)
  const updates = []
  let stream = history
  for (const bar of live) {
    updates.push({bars: [...stream, {...bar, forming: true}], replayAt: bar.time})
    stream = [...stream, bar]
    updates.push({bars: stream, replayAt: bar.closeTime})
  }
  assert.equal(stream.at(-1).closeTime, sessionEnd)
  return {history, updates}
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-v6-alerts-20261207.json'
  const bytes = read(fixture), index = JSON.parse(bytes)
  const {log, bars} = inputs(index)
  const {history, updates} = liveUpdates(bars)
  const market = {symbol: 'TWSE:2330', timeframe: '5', session: 'regular', symbolInfo: {tickerid: 'TWSE:2330', ticker: '2330', prefix: 'TWSE',
    session: '0900-1325:23456', timezone: 'Asia/Taipei', currency: 'TWD', mintick: 5, type: 'stock', pointvalue: 1}}
  const report = {fixture, fixture_sha256: sha(bytes), programs: []}
  await withPineBrowser(preview, async (page, runtime) => {
    report.runtime_sha256 = runtime
    for (const program of index.programs) {
      const source = read(program.file, program.sha256).toString('utf8')
      const strategy = /^strategy\(/m.test(source)
      const run = await executeChart(page, source, history, market, strategy, [], [], [], 'live', {}, updates.map(u => ({...u})),
        {alerts: true, replayStartAt: history.at(-1).closeTime, timeout: 300_000})
      const native = log.fires.filter(f => program.alerts.some(a => a.alert_id === f.alert_id))
        .map(f => ({alert_id: f.alert_id, bar_time: Date.parse(f.bar_time), message: f.message}))
      report.programs.push({file: program.file, status: run.status, message: run.message,
        site: (run.alerts ?? []).map(({time, message, title, freq, id}) => ({time, id, title, freq, message})), native,
        ...(strategy && {trades: run.fills})})
    }
  })
  writeFileSync(output, JSON.stringify(report, null, 1) + '\n')
  for (const p of report.programs) console.log(p.file, p.status, p.message ?? '', 'site', p.site.length, 'native', p.native.length)
}

main().catch(e => { console.error(e); process.exitCode = 1 })
