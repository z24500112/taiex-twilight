const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {input, verified, sha} = require('./pine-taiwan-market.cjs')
const {sameBar, byTime} = require('./pine-taiwan-financial-precision.cjs')
const {withPineBrowser, executeChart} = require('./pine-test-browser.cjs')
const volume = require('./pine-taiwan-signed-volume.cjs')

const fixture = 'pine-tv-taiwan-tuple-controls-20261129.json'

async function main() {
  const [preview,out] = process.argv.slice(2)
  assert.ok(preview && out, 'Pass a preview directory and report path')
  const state = await volume.data(), raw = await input(fixture), spec = JSON.parse(raw)
  assert.equal(spec.signedFixture.file, volume.fixture)
  assert.equal(spec.signedFixture.sha256, sha(state.raw))
  for (const k of ['through','session','chartType','layout','timezone','adjustForDividends']) assert.equal(spec[k],state.spec[k])
  const program = spec.sources.tuple, source = (await verified(program)).toString('utf8')
  const report = {fixture, fixture_sha256:sha(raw), cases:[]}
  await withPineBrowser(preview,async (page,hash) => {
    report.runtime_sha256 = hash
    for (const ref of spec.captures) {
      const rows = await volume.observations(ref,spec.titles)
      const chartKey = volume.key(ref.symbol,ref.timeframe)
      const chart = state.feeds.get(chartKey), {bars:siteBars,...market} = chart
      const peer = ref.requested.replace('TWSE:','TWSE_DLY:')
      const peerFeed = state.feeds.get(volume.key(peer,'1D'))
      const nativeDays = [...state.archives.get(peer).days.values()].map(day=>day.bar)
      const n = spec.inputs.request_calc_bars_count
      const samePeer = nativeDays.length>=n && peerFeed.bars.length>=n &&
        nativeDays.slice(-n).every((bar,i)=>sameBar(bar,peerFeed.bars.at(i-n)))
      const nativeChart = byTime(state.nativeMarkets.get(chartKey))
      assert.ok(rows.every(row=>sameBar(row.bar,nativeChart.get(row.bar.time))),ref.id)
      const native = rows.map(r=>r.bar), siteWindow = siteBars.slice(-spec.inputs.calc_bars_count)
      const site = byTime(siteWindow)
      const sameWindow = siteWindow.length===rows.length && rows.every((r,i)=>sameBar(r.bar,siteWindow[i]))
      const local = new Set(['QC time','QC end','QC volume','QC local move'])
      const eligible = new Map(spec.titles.map(title=>[title,
        rows.filter(r=>local.has(title)?sameBar(r.bar,site.get(r.bar.time)):sameWindow&&samePeer)]))
      async function replay(useNative) {
        const feeds = [{...peerFeed,symbol:ref.requested,symbolInfo:{...peerFeed.symbolInfo,tickerid:ref.requested},
          bars:useNative?nativeDays:peerFeed.bars}]
        return executeChart(page,source,useNative?native:siteBars,market,false,spec.titles,feeds,[],'static',{},[],
          {calendars:state.calendars,reads:true,seriesTitles:true,fullDiagnostic:true,plotRange:[ref.first,ref.last]})
      }
      const nativeRun = await replay(true), siteRun = await replay(false)
      const result={id:ref.id,csv_sha256:ref.csv_sha256,source_sha256:program.sha256,
        inputs:{sameWindow,samePeer,eligible:Object.fromEntries([...eligible].map(([t,selection])=>[t,selection.map(r=>r.bar.time)]))},
        native:volume.compare(nativeRun,spec.titles,rows),site:volume.compare(siteRun,spec.titles,rows),
        sameInputs:volume.compare(siteRun,spec.titles,rows,eligible)}
      report.cases.push(result)
      console.log(ref.id,result.native.status,result.native.differences,result.native.message??'')
    }
  })
  report.totals=volume.totals(report.cases)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>[c.native,c.sameInputs].some(r=>r.status!=='model'||r.differences)))process.exitCode=1
}

if(require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
