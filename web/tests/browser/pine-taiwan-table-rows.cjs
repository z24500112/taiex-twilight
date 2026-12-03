const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {quoteReferences, matchingChartBars} = require('./pine-taiwan-table-cells.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-table-row-metrics-20261202.json'
const fields = ['time','closeTime','open','high','low','close','volume']

async function rowReferences() {
  const raw = await input(fixture), spec = JSON.parse(raw)
  const market = await quoteReferences()
  assert.equal(spec.marketReference.file, market.fixture)
  assert.equal(spec.marketReference.sha256, market.fixture_sha256)
  assert.equal(spec.through, market.spec.through)
  const source = (await verified(spec.source)).toString('utf8')
  const csv = JSON.parse(gunzipSync(await verified(spec.logs)))
  const borderSource = (await verified(spec.borders.source)).toString('utf8')
  const borderCSV = gunzipSync(await verified(spec.borders.log)).toString('utf8')
  return {spec, source, csv, borderSource, borderCSV, responses:market.responses, fixture, fixture_sha256:sha(raw)}
}

function readBars(csv, ref) {
  assert.equal(sha(csv), ref.csv_sha256)
  const prefix = ref.sample ? ['ROW',ref.symbol,ref.timeframe,ref.sample] : ['BORDER',ref.symbol,ref.timeframe]
  const messages = messagesFromCSV(csv)
  const bars = messages.map(message => {
    const parts = message.split('|')
    assert.equal(parts.length, prefix.length+fields.length+1)
    assert.deepEqual(parts.slice(0,prefix.length),prefix)
    const bar = Object.fromEntries(fields.map((name,i) => [name, Number(parts[i+prefix.length])]))
    assert.ok(Object.values(bar).every(Number.isFinite) && bar.closeTime > bar.time)
    return bar
  })
  assert.ok(bars.every((bar,i) => !i || bar.time > bars[i-1].time))
  assert.deepEqual([bars.length,bars[0].time,bars.at(-1).time], [ref.rows,ref.first,ref.last])
  return {bars, messages}
}

function compareRows(model, chart, native, ref, independent) {
  assert.equal(model.status, 'model', model.message)
  const output = pineMessages(model.logs, ref.sample ? /^ROW\|/ : /^BORDER\|/)
  const times = new Map(output.map(line => [Number(line.split('|')[ref.sample ? 4 : 3]), line]))
  const plots = new Map(model.plots.Quote.map(p => [p.time,p.value]))
  assert.equal(times.size, output.length)
  const {compared,excluded} = matchingChartBars(native.bars, chart, ref, independent)
  const eligible = new Set(compared), differences = []
  for (const [i,bar] of native.bars.entries()) {
    if (!eligible.has(bar.time)) continue
    const actual = times.get(bar.time), value = plots.get(bar.time)
    if (actual !== native.messages[i] || value !== bar.close)
      differences.push({time:bar.time, expected:native.messages[i], actual:actual??null, plot:value??null})
  }
  const cells = model.tables.map(t => t.cells.map(row => row.map(cell => cell.text)))
  if(ref.sample) {
    assert.equal(model.tables.length,3)
    assert.ok(model.tables.every(t=>t.rows===6 && t.columns===1))
  } else {
    assert.equal(model.tables.length,9)
    assert.ok(model.tables.every(t=>t.rows===3 && (t.columns===1||t.columns===2)))
  }
  if (eligible.has(ref.last) && ref.sample !== 'Empty lines') {
    const quote = native.messages.at(-1).split('|').at(-1)
    if(ref.sample) assert.deepEqual(cells.map(rows => rows.at(-1)[0]).sort(), [quote,quote+'\ngY',quote+'\ngY\ngY'].sort())
    else assert.deepEqual(cells.filter(rows=>rows[1].length===2).map(rows=>rows[1][1]),Array(7).fill(quote))
  }
  return {compared, excluded, differences, output_sha256:sha(JSON.stringify(output)), cells_sha256:sha(JSON.stringify(cells))}
}

async function main() {
  const [dist,output] = process.argv.slice(2)
  assert.ok(dist && output, 'Usage: pine-taiwan-table-rows.cjs PREVIEW REPORT')
  const {spec,source,csv,borderSource,borderCSV,responses,fixture_sha256} = await rowReferences()
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const feed = createPineFeed(spec.through, async path => {
    assert.ok(Object.hasOwn(responses,path), 'Uncaptured site request '+path)
    return responses[path]
  })
  const report = {fixture,fixture_sha256,cases:[],repeated:[]}, seen = new Map()
  try {
    await withPineBrowser(dist, async (page,hash) => {
      report.runtime_sha256 = hash
      for (const ref of [...spec.captures,spec.borders]) {
        const native = readBars(ref.sample ? csv[ref.csv_sha256] : borderCSV, ref)
        if (seen.has(ref.csv_sha256)) {
          report.repeated.push({id:ref.id,sameAs:seen.get(ref.csv_sha256),csv_sha256:ref.csv_sha256})
          continue
        }
        seen.set(ref.csv_sha256,ref.id)
        const cfg = {symbol:ref.symbol,timeframe:ref.timeframe,session:spec.session}
        const market = {...cfg,symbolInfo:await feed.lookupSymbolInfo(ref.symbol)}
        const chart = await feed.loadRange(cfg,{})
        const run = bars => executeChart(page,ref.sample ? source : borderSource,bars,market,false,['Quote'],[],[],'static',{},[],
          {logs:true,tables:true,fullDiagnostic:true,initialInputs:ref.sample ? {sample:ref.sample} : {}})
        const control = compareRows(await run(native.bars),native.bars,native,ref,false)
        const site = compareRows(await run(chart),chart,native,ref,true)
        if (site.compared.includes(ref.last)) assert.equal(site.cells_sha256,control.cells_sha256)
        report.cases.push({id:ref.id??'borders-6488-1',csv_sha256:ref.csv_sha256,control,site})
      }
    })
  } finally { feed.destroy() }
  await writeFile(output, JSON.stringify(report)+'\n')
  for (const key of ['control','site']) {
    const sum = field => report.cases.reduce((total,c) => total+c[key][field].length,0)
    console.log(key, {compared:sum('compared'), excluded:sum('excluded'), differences:sum('differences')})
    assert.equal(sum('differences'),0)
  }
}

module.exports = {rowReferences}
if (require.main===module) main().catch(error => {console.error(error);process.exitCode=1})
