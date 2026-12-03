// Usage: node --experimental-strip-types scripts/pine-taiwan-legacy-colors.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {totals}=require('./pine-taiwan-earnings.cjs')
const {prepareReplay,replay}=require('./pine-taiwan-plot-budget.cjs')

const manifest='pine-tv-taiwan-legacy-colors-20261126.json'

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the preview and an output report path')
  const {fixture,site,history,bars,inputs,market}=await prepareReplay(manifest)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[],diagnostics=[]
    for(const spec of fixture.cases){
      const result=await replay(page,fixture,spec,site,history,bars)
      if(spec.capture)cases.push(result)
      else diagnostics.push(result)
    }
    const visualDiagnostics=diagnostics.filter(row=>row.native.code==='RE10140'||row.native.message.endsWith('Incorrect hex color'))
    const summary={bars:bars.length,cases:cases.length,values:totals(cases.map(row=>row.totals)),
      diagnostics:diagnostics.length,matched:diagnostics.filter(row=>row.matched).length,
      matchedPlotDiagnostics:visualDiagnostics.filter(row=>row.matched).length}
    const verifiedSubset=summary.bars===298&&summary.cases===20&&summary.values.compared===6854&&
      summary.values.missing===0&&summary.values.differences===0&&cases.every(row=>row.status==='model'&&row.prepared&&row.rendered)&&
      summary.diagnostics===50&&visualDiagnostics.length===25&&summary.matchedPlotDiagnostics===25
    const passed=verifiedSubset&&summary.matched===summary.diagnostics
    const report={fixture:manifest,method:'stock-legacy-plot-color-compilation-and-chart-replay',runtime_sha256,inputs,market,
      cases,diagnostics,summary,verifiedSubset,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({verifiedSubset,passed,summary,
      plotDifferences:cases.filter(row=>row.totals.differences!==0||row.status!=='model').map(row=>[row.id,row.status,row.message,row.totals.differences]),
      diagnosticDifferences:diagnostics.filter(row=>!row.matched).map(row=>[row.id,row.status,row.message])}))
    if(!passed)process.exitCode=1
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
