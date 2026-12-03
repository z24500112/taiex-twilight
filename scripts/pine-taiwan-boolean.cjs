// Usage: node --experimental-strip-types scripts/pine-taiwan-boolean.cjs <preview> <report> [minute API test log] [baseline report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart, parseChartExport, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV, sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles, marketOf, record, totals} = require('./pine-taiwan-earnings.cjs')
const {siteArchive} = require('./pine-taiwan-lower-timeframes.cjs')

const fixture = 'pine-tv-taiwan-boolean-20261125.json'
const clocksFixture = 'pine-tv-taiwan-for-20261125.json'
const quoteFields = ['time','closeTime','open','high','low','close','volume']
const referenceFields = ['TB_ref_t','TB_ref_tc','TB_ref_o','TB_ref_h','TB_ref_l','TB_ref_c','TB_ref_v']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(path.join(replayInputs,name))

function sameQuote(a,b) {
  return !!a && !!b && Object.keys(a).every(field => sameNumericValue(a[field],b[field]))
}

async function loadClocks(inputs) {
  const raw = await read(clocksFixture), manifest = JSON.parse(raw)
  inputs.clocks = sha(raw)
  const clocks = new Map()
  for (const spec of manifest.captures.filter(row => ['2330-1D-v5','2330-15-v5'].includes(row.id))) {
    const {raw} = await captureFiles({...spec,program:manifest.sources[spec.program]})
    for (const message of messagesFromCSV(raw.toString('utf8')).filter(row => row.startsWith('TWFOR~'))) {
      const [time, end] = message.split('~')[2].split(',').map(Number)
      assert.ok(Number.isSafeInteger(end) && end > time)
      clocks.set(`${spec.timeframe}/${time}`,end)
    }
  }
  assert.equal(clocks.size,144)
  return clocks
}

async function loadSample(spec, manifest, clocks) {
  const {raw, source} = await captureFiles({...spec,program:manifest.sources[spec.program]})
  const original = parseChartExport(raw,spec.names,{allowExtra:true})
  assert.equal(original.length,spec.originalRows)
  const index = spec.names.indexOf('TB_index')
  const rows = index < 0 ? original : original.filter(row => row.values[index]!==null)
  if (index >= 0) for (const [i,row] of rows.entries()) {
    assert.equal(row.values[index],i)
    row.bar.closeTime = clocks.get(`${spec.timeframe}/${row.bar.time}`)
    assert.ok(row.bar.closeTime > row.bar.time)
  }
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
  const feeds = []
  if (spec.program.startsWith('merge-')) {
    const indices = referenceFields.map(name=>spec.names.indexOf(name))
    const bars = rows.flatMap(({values}) => {
      const quote = indices.map(i=>values[i])
      if (quote.every(value=>value===null)) return []
      assert.ok(quote.every(Number.isFinite) && quote[1]>quote[0])
      return [Object.fromEntries(quoteFields.map((field,i)=>[field,quote[i]]))]
    })
    assert.ok(bars.length && bars.every((row,i)=>!i||row.time>bars[i-1].time),spec.id)
    feeds.push({...manifest.secondary,bars})
  }
  const market = marketOf({...manifest,...spec,timezone:manifest.timeZone,mintick:manifest.mintick})
  return {spec,market,rows,source,feeds}
}

async function replay(page, sample, bars, feeds, calendars, matching = () => true) {
  const {source,market,spec,rows} = sample
  const run = await executeChart(page,source,bars,market,false,spec.names,feeds,[],'static',{},[],{calendars})
  if (run.status!=='model') return {status:run.status,message:run.message}
  const checks = {}, chart = new Map(), unverifiedWarmup = []
  for (const name of spec.names) chart.set(name,new Map(run.plots?.[name]?.map(point=>[point.time,point.value])))
  for (const [i,{bar,values}] of rows.entries()) {
    if (!matching(i)) continue
    for (const [j,name] of spec.names.entries()) {
      const actual = chart.get(name).get(bar.time)
      if (spec.id==='2330-1D-v4' && i===0 && name==='TB_fixnan') {
        // The first captured candle leaves fixnan without its preceding native
        // series. Subsequent rows have a matching successful value to carry.
        unverifiedWarmup.push({name,time:bar.time,expected:values[j],actual:actual??null})
        continue
      }
      record(checks,name,bar.time,values[j],actual)
    }
  }
  return {status:run.status,totals:totals(Object.values(checks)),checks,...unverifiedWarmup.length&&{unverifiedWarmup}}
}

function matchSite(sample, site) {
  const {spec,rows,feeds} = sample
  const bars = site.lookup.get(`2330-${spec.timeframe}`).filter(bar=>bar.time>=spec.first&&bar.time<=spec.last)
  const siteFeeds = feeds.map(feed => ({...feed,bars:site.lookup.get('3321-60')}))
  const firstDifferentInputs = {}, matching = new Set()
  let prefix = true
  for (const [i,{bar}] of rows.entries()) {
    const main = sameQuote(bar,bars[i])
    if (!main && !firstDifferentInputs.main) firstDifferentInputs.main = {time:bar.time,native:bar,site:bars[i]??null}
    if (!feeds.length) {
      prefix &&= main
      if (prefix) matching.add(i)
      continue
    }
    const inside = quotes => quotes.filter(row=>row.closeTime>bar.time&&row.closeTime<=bar.closeTime)
    const native = inside(feeds[0].bars), actual = inside(siteFeeds[0].bars)
    const secondary = native.length===actual.length && native.every((row,j)=>sameQuote(row,actual[j]))
    if (!secondary && !firstDifferentInputs.secondary) firstDifferentInputs.secondary = {time:bar.time,native,site:actual}
    // The merge probe reads exactly one previous chart value, so it needs
    // identical inputs on this bar and the previous bar's requested context.
    if (main && secondary && prefix) matching.add(i)
    prefix = secondary
  }
  return {bars,siteFeeds,matching,firstDifferentInputs}
}

async function main() {
  const [preview,out,receipt,baselinePath] = process.argv.slice(2)
  assert.ok(preview&&out,'Pass the preview and report paths')
  const raw = await read(fixture), manifest = JSON.parse(raw), inputs = {native:sha(raw)}
  const clocks = await loadClocks(inputs)
  const samples = await Promise.all(manifest.captures.map(spec=>loadSample(spec,manifest,clocks)))
  const calendarBytes = await read('pine-site-calendar-multiples-20261124.json')
  const calendar = JSON.parse(calendarBytes), calendars = Object.groupBy(calendar,row=>row.date.slice(0,4))
  inputs.calendar = sha(calendarBytes)
  const site = receipt && await siteArchive(JSON.parse(await read('pine-tv-taiwan-lower-timeframes-20261124.json')),receipt,inputs,calendar,{fullDaily:true})
  await withPineBrowser(preview,async(page,runtime_sha256)=>{
    const cases = []
    for (const sample of samples) {
      const {spec,rows,feeds} = sample
      const native = await replay(page,sample,rows.map(row=>row.bar),feeds,calendars)
      let onSite
      if (site) {
        const {bars,siteFeeds,matching,firstDifferentInputs} = matchSite(sample,site)
        const outcome = await replay(page,sample,bars,siteFeeds,calendars,i=>matching.has(i))
        onSite = {matching:matching.size,firstDifferentInputs,...outcome}
      }
      const row = {id:spec.id,sourceBars:feeds[0]?.bars.length??0,native,site:onSite}
      cases.push(row)
      console.log(JSON.stringify({id:spec.id,sourceBars:row.sourceBars,native:native.totals??native,site:onSite?.totals??onSite?.status}))
    }
    const diagnostics = []
    for (const expected of manifest.diagnostics) {
      const program = manifest.sources[expected.program], sample = samples.find(row=>row.spec.id===expected.environment)
      const source = (await read(program.file)).toString('utf8').replaceAll('\r\n','\n').trimEnd()
      assert.equal(sha(source),program.sha256)
      const run = await executeChart(page,source,sample.rows.slice(-4).map(row=>row.bar),sample.market)
      const location = /第 (\d+) 行，第 (\d+) 欄/.exec(run.message??'')?.slice(1).map(Number)
      const actual = {status:run.status,phase:run.prepared?'runtime':'compile',location,message:run.message??null}
      const matched = run.status==='diagnostic'&&actual.phase===expected.phase&&run.message.endsWith(expected.message)&&
        location?.[0]===expected.line&&location[1]===expected.column
      diagnostics.push({expected,actual,matched})
      console.log(JSON.stringify({id:expected.program,...actual,matched}))
    }
    const summary = {native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
      site:totals(cases.flatMap(row=>row.site?.totals?[row.site.totals]:[])),diagnostics:diagnostics.filter(row=>row.matched).length}
    const before = baselinePath && JSON.parse(await readFile(baselinePath,'utf8'))
    const baseline = before && {runtime_sha256:before.runtime_sha256,summary:before.summary,diagnostics:before.diagnostics,
      cases:before.cases.map(row=>({id:row.id,native:row.native.totals??row.native,site:row.site?.totals??row.site?.status}))}
    await writeFile(out,JSON.stringify({runtime_sha256,inputs,summary,cases,diagnostics,baseline},null,2)+'\n')
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
