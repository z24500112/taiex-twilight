// Replay the exported indicator against the site's stock feed and compare actual plot titles and points.
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {compareChartSeries, executeChart, parseChartExport, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-currency-codes-20261128.json'
const controls = ['Chart close time', 'Chart volume', 'Chart bar index']

async function checked(ref) {
  const bytes = await input(ref.file)
  assert.equal(sha(bytes), ref.sha256, ref.file)
  return bytes
}

async function main() {
  const [preview, destination] = process.argv.slice(2)
  assert.ok(preview && destination, 'Specify the preview directory and report destination')
  const manifest = await input(fixture), spec = JSON.parse(manifest)
  const source = await checked(spec.source), csv = gunzipSync(await checked(spec.export))
  assert.equal(sha(csv), spec.export.csv_sha256)
  const header = csv.toString('utf8').split(/\r?\n/, 1)[0].split(',')
  const columns = header.filter(name=>controls.includes(name) || /^CV [A-Z]+ \[[^\]]*\]$/.test(name))
  const official = require('../web/pine-reference.json').versions[6].groups.Constants.filter(n=>n.startsWith('currency.'))
  assert.deepEqual(columns.slice(0, controls.length), controls)
  assert.deepEqual(columns.slice(controls.length).map(s=>'currency.'+s.split(' ')[1]).sort(), official.toSorted())
  const rows = parseChartExport(csv, columns, {includeVolume:false, allowExtra:true})
  assert.deepEqual([rows.length, rows[0].bar.time, rows.at(-1).bar.time], [spec.export.rows, spec.export.first, spec.export.last])
  const [chart] = await siteMarkets(spec, spec.site, undefined, [{symbol:spec.chart, timeframe:spec.timeframe}])
  const siteBars = new Map(chart.bars.map(bar=>[bar.time, bar]))
  const window = chart.bars.filter(bar=>bar.time>=spec.export.first && bar.time<=spec.export.last)
  const candles = window.map(({time,closeTime,open,high,low,close,volume})=>[time,closeTime,open,high,low,close,volume])
  const inputs = {compared:rows.length, siteRows:window.length, site_sha256:sha(JSON.stringify(candles)), differences:[]}
  for (const row of rows) {
    const site = siteBars.get(row.bar.time)
    for (const [field, native] of Object.entries({...row.bar, closeTime:row.values[0], volume:row.values[1]})) {
      if (site?.[field] !== native) inputs.differences.push({time:row.bar.time, field, native, site:site?.[field]??null})
    }
  }
  const report = {fixture, fixture_sha256:sha(manifest), source_sha256:sha(source), csv_sha256:sha(csv),
    site_sha256:spec.site.sha256, through:spec.through, inputs, outputs:{}}
  await withPineBrowser(preview, async (page, hash) => {
    report.runtime_sha256 = hash
    const result = await executeChart(page, source.toString('utf8'), chart.bars, chart, false, [], [], [], 'static', {}, [],
      {series:true, seriesTitles:true, fullDiagnostic:true})
    report.status = result.status
    if (result.status !== 'model') {
      report.diagnostic = result.message
      return
    }
    report.seriesTitles = result.seriesTitles
    for (const [index, name] of columns.entries()) {
      const matches = result.seriesTitles.flatMap((title,i)=>title===name ? [i] : [])
      const points = matches.length===1 ? result.series[matches[0]].filter(p=>p.time>=spec.export.first && p.time<=spec.export.last) : []
      report.outputs[name] = {...compareChartSeries(points, rows, index, (a,b)=>a===b), points:points.length,
        replay_sha256:sha(JSON.stringify(points.map(({time,value})=>[time,value])))}
    }
  })
  report.complete = inputs.siteRows===rows.length && inputs.differences.length===0 && report.status==='model' &&
    columns.length===report.seriesTitles.length && columns.every((title,i)=>report.seriesTitles[i]===title &&
      report.outputs[title].points===rows.length && report.outputs[title].differences===0)
  await writeFile(destination, JSON.stringify(report,null,2)+'\n')
  console.log({status:report.status, bars:rows.length, inputDifferences:inputs.differences.length,
    series:report.seriesTitles?.length, differences:Object.values(report.outputs).reduce((n,o)=>n+o.differences,0),
    complete:report.complete, diagnostic:report.diagnostic})
  if (!report.complete) process.exitCode=1
}
if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
