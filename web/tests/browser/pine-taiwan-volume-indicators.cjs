// node --experimental-strip-types web/tests/browser/pine-taiwan-volume-indicators.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-volume-indicators-20261128.json'
const fields = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']
const pointwise = new Set(['bar_close_time', 'volume_shares', 'intraday_intensity', 'williams_variable_ad'])
const totals = checks => checks.reduce((sum, c) => ({
  compared:sum.compared + c.compared, differences:sum.differences + c.differences
}), {compared:0, differences:0})

function auditInputs(nativeBars, local) {
  const index = new Map(local.map((bar, i) => [bar.time, i]))
  const exact = new Set(), prefix = new Set(), differences = {}
  let matchingFromStart = true
  for (const [i, bar] of nativeBars.entries()) {
    const position = index.get(bar.time), site = local[position]
    const changed = site ? fields.filter(k => bar[k] !== site[k]) : ['bar']
    for (const field of changed) {
      const diff = differences[field] ??= {count:0, first:{time:bar.time,
        native:field === 'bar' ? bar : bar[field], site:site?.[field] ?? null}}
      diff.count++
    }
    if (!changed.length) exact.add(bar.time)
    matchingFromStart &&= !changed.length && position === i
    if (matchingFromStart) prefix.add(bar.time)
  }
  const nativeTimes = new Set(nativeBars.map(b => b.time))
  const extra = local.filter(b => !nativeTimes.has(b.time)).map(b => b.time)
  return {exact, prefix, summary:{siteBars:local.length, matchedBars:exact.size, matchingPrefix:prefix.size, matchedTimes:[...exact],
    siteOnly:extra, differences}}
}

function compareFrame(frame, bars, rows, columns, eligible) {
  const outputs = {}
  for (const [i, title] of columns.entries()) {
    const points = frame.plots[title]
    assert.equal(points.length, bars.length, title)
    const byTime = new Map(points.map(p => [p.time, p]))
    const selected = eligible ? rows.filter(r => eligible(title, r.bar.time)) : rows
    const paired = selected.map(r => byTime.get(r.bar.time))
    outputs[title] = {...compareChartSeries(paired, selected, i, (a,b) => a === b),
      compared_sha256:sha(JSON.stringify(paired.map(p => p ? [p.time, p.value] : null))),
      replay_sha256:sha(JSON.stringify(points.map(p => [p.time, p.value])))}
  }
  return {status:'model', outputs, totals:totals(Object.values(outputs))}
}

async function main() {
  const [preview, out] = process.argv.slice(2)
  assert.ok(preview && out)
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const source = (await verified(spec.source)).toString('utf8')
  const minuteRaw = gunzipSync(await verified(spec.minuteAPI)), minutes = JSON.parse(minuteRaw)
  assert.equal(sha(minuteRaw), spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256, sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff, spec.through)
  const frames = [...new Set(spec.captures.map(c => c.timeframe))]
  const markets = await siteMarkets(spec, spec.site, undefined, frames.map(timeframe => ({symbol:spec.chart, timeframe})),
    {minutes:{2330:minutes.minutes}, calendar:JSON.parse(await verified(spec.calendar)), allowForming:true})
  const report = {fixture, fixture_sha256:sha(bytes), source:spec.source, site:spec.site,
    minuteAPI:spec.minuteAPI, calendar:spec.calendar, cases:[]}
  const captures = new Map(), repeats = {}
  for (const ref of spec.captures) {
    const raw = gunzipSync(await verified({file:ref.file, sha256:ref.packed_sha256}))
    assert.equal(sha(raw), ref.csv_sha256)
    const exported = parseChartExport(raw, ['Plot', ...spec.columns], {includeVolume:false}).map(({bar, values}) => {
      assert.equal(values.shift(), null, 'unrelated chart plot')
      return {bar, values}
    })
    assert.equal(exported.length, ref.exported)
    const rows = exported.slice(-ref.rows)
    assert.ok(exported.slice(0, exported.length - rows.length).every(r => r.values.every(v => v === null)))
    for (const [i, {bar, values}] of rows.entries()) {
      assert.equal(values[0], i, 'script must start at the same history boundary')
      assert.ok(Number.isSafeInteger(values[1]) && values[1] > bar.time && Number.isFinite(values[2]))
    }
    assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [ref.rows, ref.first, ref.last])
    if (ref.id.endsWith('-repeat')) {
      const first = captures.get(ref.settings + '/1D')
      assert.deepEqual(raw, first.raw)
      repeats[ref.settings] = {first:first.ref.csv_sha256, repeat:ref.csv_sha256}
    } else captures.set(ref.settings + '/' + ref.timeframe, {ref, raw, exported, rows})
  }
  report.repeatedDaily = repeats
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    const schema = await executeChart(page, source, markets[0].bars, markets[0], false, [], [], [], 'static', {}, [], {inputs:true})
    assert.equal(schema.status, 'model', schema.message)
    assert.deepEqual(schema.inputs.map(i => [i.title, i.defval]), [['Length', 20], ['計算根數', 300]])
    const [length, count] = schema.inputs.map(i => i.key)
    const settings = Object.entries(spec.settings).map(([id, values]) =>
      ({id, inputs:{[length]:values.Length, [count]:values['Calculated bars']}}))
    for (const market of markets) {
      const capturesForMarket = settings.map(s => captures.get(s.id + '/' + market.timeframe))
      const [full, short] = capturesForMarket
      assert.deepEqual(short.exported.map(r => r.bar), full.exported.map(r => r.bar))
      assert.deepEqual(short.rows.map(r => r.values.slice(1, 3)), full.rows.slice(-short.rows.length).map(r => r.values.slice(1, 3)))
      const nativeBars = full.rows.map(({bar, values}) => ({...bar, closeTime:values[1], volume:values[2]}))
      const cases = capturesForMarket.map(({ref, rows}) => ({id:ref.id, settings:ref.settings, timeframe:market.timeframe,
        bars:rows.length, csv_sha256:ref.csv_sha256}))
      for (const [lane, bars] of Object.entries({native:nativeBars, site:market.bars})) {
        const run = await executeChart(page, source, bars, market, false, spec.columns, [], [], 'static', {}, [], {
          inputs:true, seriesTitles:true, fullDiagnostic:true, initialInputs:settings[0].inputs, inputUpdates:[settings[1].inputs]
        })
        if (run.status !== 'model') {
          for (const c of cases) c[lane] = {status:run.status, diagnostic:run.message}
          continue
        }
        assert.deepEqual(run.seriesTitles, spec.columns)
        assert.equal(run.inputFrames.length, settings.length)
        for (const [i, frame] of run.inputFrames.entries()) {
          const {rows} = capturesForMarket[i], active = bars.slice(-rows.length)
          assert.deepEqual(frame.values, settings[i].inputs)
          let eligible
          if (lane === 'site') {
            const {exact, prefix, summary} = auditInputs(nativeBars.slice(-rows.length), active)
            cases[i].inputs = summary
            // Cumulative indicators depend on every earlier bar since the calculation started.
            eligible = (title, time) => (pointwise.has(title) ? exact : prefix).has(time)
          }
          cases[i][lane] = compareFrame(frame, active, rows, spec.columns, eligible)
        }
      }
      report.cases.push(...cases)
    }
  })
  const complete = report.cases.every(c => c.native.status === 'model' && c.site.status === 'model')
  if (complete) report.totals = Object.fromEntries(['native','site'].map(lane => [lane, totals(report.cases.map(c => c[lane].totals))]))
  await writeFile(out, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({totals:report.totals, cases:report.cases.map(c => [c.timeframe, c.inputs?.matchedBars,
    c.inputs?.matchingPrefix, c.native.totals ?? c.native, c.site.totals ?? c.site])}))
  if (!complete || report.cases.some(c => c.inputs.matchingPrefix !== c.bars || c.inputs.siteOnly.length ||
    c.native.totals.differences || c.site.totals.differences)) process.exitCode = 1
}
main().catch(error => {console.error(error); process.exitCode = 1})
