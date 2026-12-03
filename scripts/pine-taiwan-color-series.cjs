const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {readCaptures,prepareSite} = require('./pine-taiwan-halts.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')

const historyManifest = 'pine-tv-taiwan-halts-20261124.json'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(join(replayInputs,name))
const fields = ['time','open','high','low','close','volume']
const exact = (expected,actual) => expected === actual

async function readProgram(spec) {
  const bytes = await read(spec.file)
  const source = bytes.toString('utf8')
  assert.equal(digest(bytes),spec.sha256,spec.file)
  assert.ok(source.startsWith('//@version='+spec.version+'\n'),spec.file)
  return source
}

async function readSample(spec,fixture,history) {
  const source = await readProgram(fixture.sources[spec.source])
  const packed = await read(spec.file)
  assert.equal(digest(packed),spec.packed_sha256,spec.file)
  const raw = gunzipSync(packed)
  assert.equal(digest(raw),spec.csv_sha256,spec.file)
  const rows = parseChartExport(raw,spec.columns)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.file)
  const paired = [], excluded = []
  for (const row of rows) {
    const {time} = row.bar
    const quote = history.captured[history.nativeIndex.get(time)]
    const local = history.bars[history.siteIndex.get(time)]
    if (!quote || !local || quote.forming) {
      excluded.push({time,reason:'unmatched-history'})
      continue
    }
    const changed = fields.filter(field => row.bar[field] !== quote[field])
    if (changed.length || !sameBar({...row.bar,closeTime:quote.closeTime},local)) {
      excluded.push({time,reason:'different-candle',fields:[...new Set([...changed,...[...fields,'closeTime']
        .filter(field => (field==='closeTime'?quote[field]:row.bar[field])!==local[field])])]})
      continue
    }
    paired.push({...row,bar:local})
  }
  assert.ok(paired.length && excluded.every(row => row.time > paired.at(-1).bar.time),spec.id)
  return {spec,source,paired,excluded}
}

function plottedColor(value) {
  if (typeof value !== 'string') return null
  const hex = value.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i)
  const css = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\)$/i)
  if (!hex && !css) return null
  const rgb = hex ? parseInt(hex[1],16) : Number(css[1])*65536+Number(css[2])*256+Number(css[3])
  const alpha = hex ? parseInt(hex[2]??'ff',16) : Math.round(255*Number(css[4]??1))
  const transparency = Math.round(100*(255-alpha)/255)
  return rgb*256+Math.round(255*(100-transparency)/100)
}

async function compare(page,sample,fixture,market,calendars) {
  const {spec,source,paired,excluded} = sample
  const program = fixture.sources[spec.source]
  const run = await executeChart(page,source,paired.map(row => row.bar),market,false,program.plots,[],[],'static',{},[],
    {calendars,rendering:true})
  const checks = Object.fromEntries(spec.columns.map((name,column) => {
    const points = new Map((run.plots?.[name]??[]).map(point => [point.time,point]))
    return [name,compareChartSeries(paired.map(row => points.get(row.bar.time)),paired,column,exact)]
  }))
  const colorColumns = spec.columns.indexOf('TWC_normal')
  const styles = run.rendering?.styles
  let color, palette, display
  if (colorColumns !== -1) {
    const baseColor = styles?.TWCPainted?.color
    const painted = new Map((run.plots?.TWCPainted??[]).map(point => [point.time,{time:point.time,value:plottedColor(point.color??baseColor)}]))
    color = compareChartSeries(paired.map(row => painted.get(row.bar.time)),paired,colorColumns,exact)
    palette = Object.fromEntries('aqua black blue fuchsia gray green lime maroon navy olive orange purple red silver teal white yellow'
      .split(' ').map(key => {
        const i = spec.columns.indexOf('TWC_'+key)
        const expected = paired[0].values[i]
        assert.ok(Number.isSafeInteger(expected) && paired.every(row => row.values[i]===expected))
        return [key,expected.toString(16).padStart(8,'0')]
      }))
  }
  if (spec.id === 'v4-display') {
    const exported = new Set(spec.columns)
    display = Object.fromEntries(program.plots.map(name => {
      const actual = styles?.[name]?.display
      const visible = exported.has(name)
      return [name,{visible,actual,matched:run.status==='model'&&[actual?.pane,actual?.dataWindow,actual?.priceScale,actual?.legend]
        .every(flag => flag === visible)}]
    }))
  }
  return {id:spec.id,version:spec.version,status:run.status,message:run.message,
    source_sha256:fixture.sources[spec.source].sha256,csv_sha256:spec.csv_sha256,
    bars:paired.length,excluded,checks,color,palette,display,totals:totals(Object.values(checks))}
}

async function main() {
  const [dist,output,beforeFile,manifest = 'pine-tv-taiwan-color-series-20261126.json'] = process.argv.slice(2)
  assert.ok(dist&&output,'Usage: node scripts/pine-taiwan-color-series.cjs <preview> <report> [baseline report] [capture manifest]')
  const [fixtureBytes,historyBytes] = await Promise.all([read(manifest),read(historyManifest)])
  const fixture = JSON.parse(fixtureBytes), input = JSON.parse(historyBytes)
  const {native} = await readCaptures(input)
  const site = await prepareSite(input,native)
  const {symbol,timeframe,session} = fixture
  const history = site.series.get(symbol+'/'+timeframe)
  const market = {symbol,timeframe,session,symbolInfo:history.symbolInfo}
  const samples = await Promise.all(fixture.captures.map(spec => readSample(spec,fixture,history)))
  await withPineBrowser(dist,async (page,runtime_sha256) => {
    const cases = []
    for (const sample of samples) {
      const row = await compare(page,sample,fixture,market,site.calendars)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,bars:row.bars,totals:row.totals,color:row.color,display:row.display,
        differences:Object.entries(row.checks).filter(([,check])=>check.differences).map(([name,{differences,first}])=>[name,differences,first])}))
    }
    const diagnostics = []
    for (const spec of fixture.diagnostics) {
      const program = fixture.sources[spec.source]
      const source = await readProgram(program)
      const run = await executeChart(page,source,samples[0].paired.slice(0,2).map(row => row.bar),market,
        false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const matched = run.status==='diagnostic'&&!run.prepared&&!run.rendered&&
        !!run.message?.includes(spec.message)&&run.message.startsWith(`第 ${spec.line} 行，第 ${spec.column} 欄：`)
      const evidence = {id:spec.id,version:program.version,source_sha256:program.sha256,status:run.status,native:spec,message:run.message,matched}
      diagnostics.push(evidence)
      console.log(JSON.stringify(evidence))
    }
    const summary = {nativeAndSite:totals(cases.map(row => row.totals)),plotColors:totals(cases.map(row => row.color).filter(Boolean)),
      display:cases.flatMap(row => Object.values(row.display??{})).filter(row => row.matched).length,
      diagnostics:diagnostics.filter(row => row.matched).length}
    const inputs = {fixture:digest(fixtureBytes),halts:digest(historyBytes),stock:site.hashes.stock,calendar:site.hashes.calendar}
    const report = {runtime_sha256,fixture:manifest,symbol,timeframe,inputs,cases,diagnostics,summary}
    if (beforeFile) {
      const raw = await readFile(beforeFile), before = JSON.parse(raw)
      assert.deepEqual(before.inputs,inputs,'The baseline must use the same native and site inputs')
      report.baseline = {sha256:digest(raw),runtime_sha256:before.runtime_sha256,summary:before.summary}
    }
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
  })
}

main().catch(error => {console.error(error);process.exitCode=1})
