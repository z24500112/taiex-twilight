// node --experimental-strip-types scripts/pine-taiwan-exchange-volume.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile, readFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified:checked, siteMarkets} = require('../web/tests/browser/pine-taiwan-market.cjs')
const {record, totals} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser, executeChart, parseChartExport} = require('../web/tests/browser/pine-test-browser.cjs')

const manifest = 'pine-tv-taiwan-exchange-volume-20261127.json'
const labels = ['start','end','open','high','low','close','shares']
const codeOf = symbol => symbol.split(':')[1]
const opts = {includeVolume:false,allowExtra:true}
function compare(run, rows, columns) {
  assert.equal(run.status,'model',run.message)
  const checks = {}, last = {}
  for (const [i,name] of columns.entries()) {
    const points = new Map(run.plots[name]?.filter(p=>p.time>=rows[0].bar.time).map(p=>[p.time,p.value]))
    assert.equal(points.size,rows.length,name)
    for (const row of rows) {
      const actual = points.get(row.bar.time), expected = row.values[i]
      // The chart CSV rounds fractional shares to eight decimal places.
      // Integer outputs, missing values and timestamps retain strict equality.
      const equal = (a,b)=>a===b || Number.isFinite(a)&&Number.isFinite(b)&&!Number.isInteger(b)&&Number(a.toFixed(8))===b
      record(checks,name,row.bar.time,expected,actual,equal)
    }
    last[name] = {site:points.get(rows.at(-1).bar.time),native:rows.at(-1).values[i]}
  }
  return {rows:rows.length,checks,totals:totals(Object.values(checks)),last,reads:run.reads}
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  const raw = await input(manifest), spec = JSON.parse(raw)
  const previous = JSON.parse(await checked(spec.previous))
  await checked(spec.official)
  await checked(spec.corporateActions)
  assert.equal(sha(await readFile('internal/httpapi/'+spec.priceTerms.file)),spec.priceTerms.sha256,spec.priceTerms.file)
  const {exchangeDaysMatch}=await import('../web/scripts/pine-coverage.mjs')
  assert.ok(exchangeDaysMatch(spec.exchangeDays,'pine-site-taiwan-exchange-block-days-20261127.json.gz',spec.through),
    'The exchange block trades through the chart date must match the pinned snapshot')
  const markets = await siteMarkets(spec,spec.site), before = await siteMarkets(spec,spec.beforeAdjustment)
  const report = {manifest,manifest_sha256:sha(raw),cases:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256 = hash
    for (const [i,ref] of spec.captures.entries()) {
      const nested = i<previous.captures.length
      const columns = nested ? previous.captures[i].columns.slice(1) :
        spec.symbols.flatMap(s=>labels.map(l=>codeOf(s)+' '+l))
      const csv = gunzipSync(await checked(ref))
      assert.equal(sha(csv),ref.csv_sha256)
      const rows = parseChartExport(csv,columns,opts)
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
      const source = (await checked(ref.source)).toString('utf8')
      const run = async feeds=>{
        const chart = feeds.find(m=>m.symbol===ref.chart)
        const result = await executeChart(page,source,chart.bars,chart,false,columns,feeds,[],'static',{},[],
          {reads:true,fullDiagnostic:true})
        return compare(result,rows,columns)
      }
      const c = {file:ref.file,chart:ref.chart,source_sha256:ref.source.sha256,site:await run(markets)}
      if (nested) {
        const original = previous.captures[i], originalCSV = gunzipSync(await input(original.file))
        assert.equal(sha(originalCSV),original.csv_sha256)
        c.repeatedNativeIdentical = require('node:util').isDeepStrictEqual(rows,parseChartExport(originalCSV,columns,opts))
      } else c.beforeAdjustment = await run(before)
      report.cases.push(c)
    }
    const ref=spec.splits, splitSite=JSON.parse(gunzipSync(await checked(ref.site)))
    await checked(ref.exchange2022)
    const splitMarkets=await siteMarkets(spec,spec.site,splitSite)
    const chart=splitMarkets.find(m=>m.symbol===ref.chart)
    const csv=gunzipSync(await checked(ref))
    assert.equal(sha(csv),ref.csv_sha256)
    const rows=parseChartExport(csv,ref.columns,opts)
    const events=Object.entries(splitSite.events).map(([field,dataset])=>({kind:'splits',ticker:splitSite.ticker,field,dataset}))
    const run=await executeChart(page,(await checked(ref.source)).toString('utf8'),chart.bars,chart,false,
      ref.columns,splitMarkets,events,'static',{},[],{reads:true,fullDiagnostic:true})
    report.splits=compare(run,rows,ref.columns)
  })
  report.passed = report.cases.length===3 && report.cases.every((c,i)=>c.site.rows===300 &&
    c.site.totals.compared===300*(i===2?56:14) && c.site.totals.differences===0 && c.site.totals.missing===0 &&
    (i===2?c.beforeAdjustment.totals.differences===1010:c.repeatedNativeIdentical)) &&
    report.splits.rows===300 && report.splits.totals.compared===1500 && report.splits.totals.differences===0 &&
    report.splits.totals.missing===598
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  console.log(report.cases.map(c=>({file:c.file,...c.site.totals,before:c.beforeAdjustment?.totals.differences})),report.splits.totals)
  if(!report.passed)process.exitCode=1
}
module.exports = {siteMarkets}
if (require.main === module) main().catch(err=>{console.error(err);process.exitCode=1})
