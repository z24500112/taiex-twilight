import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {gunzipSync} from 'node:zlib'
import test from 'node:test'
import {pineSpellings} from '../scripts/pine-spellings.mjs'
import {taiwanCollectionLoopEvidence,taiwanEquityAccountEvidence,taiwanFunctionOverloadEvidence,taiwanHalfYearBalanceEvidence,taiwanMethodDispatchEvidence,taiwanQuarterlyPrecisionEvidence} from '../scripts/pine-coverage.mjs'
import {verifyEquityAccountReplay,verifyHalfYearWorkspace} from '../scripts/pine-half-year-balances.mjs'
import {taiwanQuoteTableEvidence,taiwanScriptNameEvidence,taiwanTableRowEvidence,taiwanTableIndexEvidence,taiwanNamedTableCellEvidence} from '../scripts/pine-coverage.mjs'
import {measureTable,compareTable,blueTableCell} from '../scripts/pine-table-pixels.cjs'
import {tableTextRows,compareTextRows,tableBorderRows,compareBorderRows} from '../scripts/pine-table-text-pixels.cjs'
import {financialReplaySourcesMatch,taiwanFiscalGrowthEvidence,taiwanHistoryBufferEvidence,taiwanMinuteVolumeEvidence,taiwanMomentumEvidence,taiwanRegularMinuteEvidence,taiwanResolutionEvidence} from '../scripts/pine-coverage.mjs'
import {taiwanBookValueEvidence,taiwanRangeBoxEvidence,taiwanWeeklyInputEvidence,taiwanStrokeEvidence,taiwanEnumInputEvidence,taiwanActiveInputEvidence,taiwanFootprintRowsEvidence} from '../scripts/pine-coverage.mjs'
import {taiwanDisplayEvidence,taiwanDisplayChartEvidence,taiwanMinuteConstituentEvidence,taiwanStockHistoryEvidence} from '../scripts/pine-coverage.mjs'
import {taiwanAccountCurrencyEvidence,taiwanBalanceRatioEvidence,taiwanCalculationModeEvidence,taiwanChartEndpointEvidence,taiwanEquityTickerOptionEvidence,taiwanFinancialPrecisionEvidence,taiwanModeLibraryEvidence,taiwanPolylineCollectionEvidence,taiwanPolylineEvidence,taiwanProfitMarginEvidence,taiwanRevenueCostEvidence,taiwanTimestampEvidence,taiwanVolumeIndicatorEvidence} from '../scripts/pine-coverage.mjs'
import {assertParityReport,assertPineRelease,assertTaiwanSyntheticResults,assertTaiwanV6DatasetSyntax,booleanEvidence,colorEvidence,coverageRows,dataCoverageRows,drawingCoordinateEvidence,orderConstantEvidence,parityDirectory,sortOrderEvidence,taiwanBalanceSheetEvidence,taiwanCommonShareEvidence,taiwanCurrencyCodeEvidence,taiwanDrawingArrayEvidence,taiwanEquityArithmeticEvidence,taiwanEquityExtremesEvidence,taiwanMarginCallEvidence,taiwanShareholderEvidence,taiwanSortIndexEvidence} from '../scripts/pine-coverage.mjs'

test('the Taiwan release qualifies only the v6 dataset selector constants from its dated replay',()=>{
  const file='pine-taiwan-field-selectors-v6-20261203.json'
  const report=JSON.parse(readFileSync(new URL(file,parityDirectory)))
  const [run]=report.cases
  assert.equal(report.version,6)
  assert.equal(report.cases.length,1)
  assert.equal(report.verificationStart,'2021-01-01')
  assert.ok(run.first>=Date.parse('2021-01-01T00:00:00+08:00'))
  assert.deepEqual([run.bars,run.site.totals.compared,run.site.totals.differences],[300,3900,0])
  const rows=coverageRows(report.runtime_sha256,{taiwanStocks:true,version:6}).filter(r=>r.evidence.includes(file))
  const names=run.site.actualTitles.slice(1).map(title=>title.split('/')[0])
  assert.equal(names.length,12)
  assert.deepEqual(rows.map(r=>r.name).sort(),names.sort())
  assert.ok(rows.every(r=>r.version===6 && r.kind==='Constants' && r.status==='已通過官方對照'))
})

test('v6 collection loop evidence binds the date window, paired stock bars, plots and native diagnostics',()=>{
  const read=s=>JSON.parse(readFileSync(new URL('pine-taiwan-collection-loops'+s+'.json',parityDirectory)))
  const report=read(''),view=read('-workspace'),check=()=>taiwanCollectionLoopEvidence(report,view)
  const {frames,charts,nativeChecks,siteChecks,nativeRows,siteRows,unavailable,differentInputs,priorSiteDifferences}=check()
  assert.deepEqual([frames,charts,nativeChecks,siteChecks,nativeRows,siteRows,unavailable,differentInputs,priorSiteDifferences],
    [9,45,1134264,356670,55450,17504,37144,802,56216])
  report.verificationStart='2020-12-31'
  assert.equal(check(),undefined)
  report.verificationStart=view.verificationStart
  report.cases[0].scope.accepted.count++
  assert.equal(check(),undefined)
  report.cases[0].scope.accepted.count--
  const digest=view.charts[0].matched_sha256
  view.charts[0].matched_sha256='0'.repeat(64)
  assert.equal(check(),undefined)
  view.charts[0].matched_sha256=digest
  view.diagnostics[0].text=view.diagnostics[0].text.replace('#main():7','#main():8')
  assert.equal(check(),undefined)
})

test('v6 method evidence requires each exact stock input, original overload result and rendered chart',()=>{
  const read=s=>JSON.parse(readFileSync(new URL('pine-taiwan-method-dispatch'+s+'.json',parityDirectory)))
  const report=read(''),chart=read('-workspace'),check=()=>taiwanMethodDispatchEvidence(report,chart)
  const {frames,charts,nativeChecks,siteChecks,siteRows,excludedRows,priorNativeDifferences,priorSiteDifferences}=check()
  assert.deepEqual([frames,charts,nativeChecks,siteChecks,siteRows,excludedRows,priorNativeDifferences,priorSiteDifferences],
    [9,27,10914,9605,565,77,1540,1359])
  const previous=chart.charts[0].matched_sha256
  chart.charts[0].matched_sha256='0'.repeat(64)
  assert.equal(check(),undefined)
  chart.charts[0].matched_sha256=previous
  const one=report.cases.find(c=>c.tag==='MOC'&&c.timeframe==='1')
  one.site.compared.push(one.site.excluded[0])
  assert.equal(check(),undefined)
  one.site.compared.pop()
  one.native.stats['array.get'].firstValid=null
  assert.equal(check(),undefined)
})

test('v6 function evidence compares each native export to the same stock feed, including a repeat with revised hourly inputs',()=>{
  const load=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=load('pine-taiwan-function-overloads.json'),view=load('pine-taiwan-function-overloads-workspace.json')
  const check=()=>taiwanFunctionOverloadEvidence(report,view)
  const {frames,failedBefore,nativeChecks,siteChecks,siteRows,excludedRows,repeat}=check()
  assert.deepEqual([frames,failedBefore,nativeChecks,siteChecks,siteRows,excludedRows],[9,27,30678,19408,778,292])
  assert.deepEqual([repeat.captures,repeat.nativeChecks,repeat.siteChecks,repeat.siteRows,repeat.excludedRows],[3,408,340,20,4])
  assert.deepEqual(repeat.changes.map(c=>[c.time,c.fields,c.outputs]),[
    [1796086800000,['close','volume'],['identity.float']],
    [1796090400000,['volume'],[]],
    [1796094000000,['volume'],[]],
  ])
  const [first,second]=report.cases.filter(c=>c.tag==='FOR' && c.timeframe==='60')
  const differences=second.site.inputDifferences
  second.site.inputDifferences=first.site.inputDifferences
  assert.equal(check(),undefined)
  second.site.inputDifferences=differences
  const chart=view.charts.find(c=>c.native_csv_sha256===second.csv_sha256)
  const matched=chart.matched_sha256
  chart.matched_sha256='0'.repeat(64)
  assert.equal(check(),undefined)
  chart.matched_sha256=matched
  report.cases[0].site.stats['close[0].x[1]'].firstValid=null
  assert.equal(check(),undefined)
})

test('v6 quarterly share precision evidence requires the measured residuals, stock page replay and remaining discrepancies',()=>{
  const load=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=load('pine-taiwan-quarterly-precision.json'),view=load('pine-taiwan-quarterly-precision-workspace.json')
  const result=taiwanQuarterlyPrecisionEvidence(report,view)
  assert.deepEqual([result.quarters,result.frames,result.remainingCloses,result.remaining],[9,9,15,true])
  const chart=structuredClone(view)
  chart.charts[0].normalizedLogs_sha256='0'.repeat(64)
  assert.equal(taiwanQuarterlyPrecisionEvidence(report,chart),undefined)
  report.cases[0].sources.differences=[]
  assert.equal(taiwanQuarterlyPrecisionEvidence(report,view),undefined)
})

test('v6 table index evidence requires the native error bar, stack, missing-coordinate paint and every close',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-table-indices.json',parityDirectory)))
  const view=JSON.parse(readFileSync(new URL('pine-taiwan-table-indices-legend.json',parityDirectory)))
  const check=(worker=report.runtime_sha256,renderer=view.renderer_sha256)=>taiwanTableIndexEvidence(report,view,worker,renderer)
  const {names,diagnostics,rows,snapshots}=check()
  assert.deepEqual([names.size,diagnostics,rows,snapshots],[11,38,576,10])
  assert.equal(check('0'.repeat(64)),undefined)
  assert.equal(check(report.runtime_sha256,'0'.repeat(64)),undefined)
  const get=name=>readFileSync(new URL('../testdata/'+name,parityDirectory))
  const spec=JSON.parse(get(report.fixture))
  for(const chart of view.charts){
    assert.deepEqual(chart.native,blueTableCell(get(spec.images.find(img=>img.id===chart.id).file),true))
    assert.deepEqual(chart.site,blueTableCell(get('pine-site-taiwan-table-indices-20261202-'+chart.backend+'-'+chart.id+'.png')))
  }
  const baseline=get('pine-site-taiwan-table-indices-20261202-before.json.gz')
  assert.equal(createHash('sha256').update(baseline).digest('hex'),'fe06c3ea09f416ea255e524dddff5e44470399bf352bcff36bc4030aee5d50e7')
  assert.equal(JSON.parse(gunzipSync(baseline)).cases.filter(c=>c.site.differences.length).length,40)
  const early=report.cases.find(c=>c.id==='early-row').site
  const prior=early.message
  early.message=prior.replace('bar 4','bar 7')
  assert.equal(check(),undefined)
  early.message=prior.replace('at #main():16','')
  assert.equal(check(),undefined)
  early.message=prior
  const missing=report.cases.find(c=>c.id==='missing-row-bg').control
  missing.blueCells=[]
  assert.equal(check(),undefined)
  missing.blueCells=[[0,0]]
  missing.plot_sha256='0'.repeat(64)
  assert.equal(check(),undefined)
})

test('v6 named table arguments update the original TSMC quote regardless of the legacy results',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-tables.json',parityDirectory)))
  const before=gunzipSync(readFileSync(new URL('../testdata/pine-site-taiwan-table-indices-20261202-named-before.json.gz',parityDirectory)))
  const intermediate=JSON.parse(before)
  assert.equal(taiwanNamedTableCellEvidence(intermediate,intermediate.runtime_sha256),false)
  report.cases=report.cases.filter(c=>c.version===6)
  assert.ok(taiwanNamedTableCellEvidence(report,report.runtime_sha256))
  report.cases.find(c=>c.id==='v6').layout.checks['text.1,0'].actual='Update me'
  assert.equal(taiwanNamedTableCellEvidence(report,report.runtime_sha256),false)
})

test('v6 quote tables require identical stock inputs, measured chart pixels and native tooltip observations',()=>{
  const load=name=>readFileSync(new URL(name,parityDirectory))
  const run=JSON.parse(load('pine-taiwan-table-cells.json')),view=JSON.parse(load('pine-taiwan-table-cells-legend.json'))
  const get=name=>load('../testdata/'+name),spec=JSON.parse(get(run.fixture))
  const check=()=>taiwanQuoteTableEvidence(run,view,run.runtime_sha256,view.renderer_sha256)
  assert.deepEqual(check(),{native:560,site:422,excluded:138,snapshots:8})
  for(const chart of view.charts){
    const image=spec.images.find(i=>i.id===chart.id)
    const native=measureTable(get(image.file)), site=measureTable(get('pine-site-taiwan-table-cells-20261202-'+chart.backend+'-'+chart.id+'.png'))
    assert.deepEqual(site,chart.measured)
    assert.deepEqual(compareTable(site,native,spec.captures[image.capture].inputs),[])
  }
  assert.equal(taiwanQuoteTableEvidence(run,view,run.runtime_sha256,'0'.repeat(64)),undefined)
  const price=view.charts[0].actualTooltip
  view.charts[0].actualTooltip=null
  assert.equal(check(),undefined)
  view.charts[0].actualTooltip=price
  run.cases[0].site.compared.push(0)
  assert.equal(check(),undefined)
})

test('v6 auto-height and line spacing match the original chart images on identical stock inputs', () => {
  const load=name=>readFileSync(new URL(name,parityDirectory))
  const get=name=>load('../testdata/'+name)
  const run=JSON.parse(load('pine-taiwan-table-rows.json'))
  const view=JSON.parse(load('pine-taiwan-table-rows-legend.json'))
  const spec=JSON.parse(get(run.fixture))
  const check=(worker=run.runtime_sha256,renderer=view.renderer_sha256)=>taiwanTableRowEvidence(run,view,worker,renderer)
  assert.deepEqual(check(),{native:512,site:380,excluded:132,snapshots:16,rows:324})
  for (const [entries,images,measure,compare] of [
    [view.charts,spec.images,tableTextRows,compareTextRows],
    [view.borders,spec.borders.images,tableBorderRows,compareBorderRows],
  ]) {
    for (const item of entries) {
      const original=images.find(image=>image.id===item.id && image.sha256===item.reference)
      const native=measure(get(original.file))
      const actual=measure(get('pine-site-taiwan-table-row-metrics-20261202-'+item.backend+'-'+item.id+'.png'))
      assert.deepEqual(actual,item.measured)
      assert.deepEqual(compare(actual,native,item.sample),[])
      actual[0][0].height=native[0][0].height+3
      assert.ok(compare(actual,native,item.sample).some(d=>d.field==='height' && d.group===0 && d.row===0))
    }
  }
  const invalid='0'.repeat(64)
  assert.equal(check(invalid),undefined)
  assert.equal(check(run.runtime_sha256,invalid),undefined)
  const priorReference=view.borders[0].reference
  view.borders[0].reference=invalid
  assert.equal(check(),undefined)
  view.borders[0].reference=priorReference
  const priorControl=run.cases[0].control.compared.pop()
  assert.equal(check(),undefined)
  run.cases[0].control.compared.push(priorControl)
  run.cases[0].site.compared.pop()
  assert.equal(check(),undefined)
})

test('v6 engine index names require successful user declarations and native compiler positions', () => {
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-script-names.json',parityDirectory)))
  const check=()=>taiwanScriptNameEvidence(report,report.runtime_sha256)
  const {names,native,site}=check()
  assert.deepEqual([names.size,native,site],[28,192,168])
  for(const name of ['$pick','box.style_solid','safe_add','color_red','strategy.processPendingOrders'])
    assert.ok(names.has(name),name)
  assert.equal(names.has('map.new'),false)
  assert.equal(taiwanScriptNameEvidence(report,'0'.repeat(64)),undefined)
  const comparable=report.examples[0].site.compared
  const last=comparable.pop()
  assert.equal(check(),undefined)
  comparable.push(last)
  const entry=report.diagnostics.find(d=>d.id==='read-box.style_solid')
  entry.message=entry.message.replace(/第 \d+ 欄/,'第 1 欄')
  assert.equal(check(),undefined)
})

test('v6 fiscal growth counts only same-stock-input daily comparisons and retains unavailable cohorts', () => {
  const report = JSON.parse(readFileSync(new URL('pine-taiwan-fiscal-growth.json',parityDirectory)))
  const checked = taiwanFiscalGrowthEvidence(report, report.runtime_sha256)
  assert.equal(checked.complete, false)
  assert.equal(checked.fields.size, 11)
  assert.deepEqual(checked.fields.get('EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH/FQ'),
    {values:['2330','6488'], missing:['0050']})
  assert.deepEqual(checked.fields.get('REVENUE_ONE_YEAR_GROWTH/FH'), {values:[],missing:['2330','0050']})
  assert.equal(checked.fields.has('EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH/TTM'), false)
  assert.equal(taiwanFiscalGrowthEvidence(report, '0'.repeat(64)), undefined)
  const diff = report.cases.find(c => c.id === '2317-FQ-1D').site.differences.pop()
  assert.ok(diff)
  assert.equal(taiwanFiscalGrowthEvidence(report, report.runtime_sha256), undefined)
  assert.equal(financialReplaySourcesMatch([{file:'internal/httpapi/pine_events.go',sha256_lf:'0'.repeat(64)}]), false)
})

test('v6 dynamic stock minutes require the native lookback, original array order and matching site bars',()=>{
  const report = JSON.parse(readFileSync(new URL('pine-taiwan-regular-minutes.json',parityDirectory)))
  const check = () => taiwanRegularMinuteEvidence(report,report.runtime_sha256,report.renderer_sha256)
  assert.deepEqual(check(),{charts:3,nativeRows:11388,sameInputs:5112,intrabars:4941})
  assert.equal(taiwanRegularMinuteEvidence(report,'0'.repeat(64),report.renderer_sha256),undefined)
  const groups = report.cases[0].site.groups.filter(g => g.market.startsWith('TWSE_DLY:0050/') && g.date === '2026-11-04')
  assert.deepEqual(groups.map(g => g.eligible),[112,18,5,7,0,0])
  groups[5].eligible++
  assert.equal(check(),undefined)
})

test('Taiwan v6 cross-month requests retain native revisions and same-input volume evidence',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-minute-evidence.json',parityDirectory)))
  const check=()=>taiwanMinuteVolumeEvidence(report,report.runtime_sha256,report.renderer_sha256)
  assert.deepEqual(check(),{charts:3,native:26646,site:12414,withoutEvidence:10944,intrabars:11982})
  const removedQuotes=report.changedSampled.flatMap(r=>r.changes.filter(c=>c.after===null))
  assert.equal(removedQuotes.length,3)
  assert.ok(removedQuotes.every(c=>c.before.source==='sampled' && c.before.volume===0 && !c.before.missing))
  const {changed,added,removed,hosts}=report.nativeRevisions
  assert.deepEqual([changed.length,added.length,removed.length,hosts.length],[61,6,0,0])
  assert.deepEqual(report.dailyVolume.map(r=>r.after),[132226602,29803343,16613624])
  assert.equal(report.cases[0].site.sameInputs,1822)
  assert.equal(report.cases[0].withoutEvidence.sameInputs,1704)
  const count=key=>report.candleChanges.flatMap(row=>row.changes).filter(row=>row[key]).length
  assert.equal(count('missing'),390)
  assert.equal(count('gapBefore'),169)
  assert.equal(taiwanMinuteVolumeEvidence(report,'0'.repeat(64),report.renderer_sha256),undefined)
  report.cases[1].site.eligible.pop()
  assert.equal(check(),undefined)
})

test('Taiwan v6 momentum requires the native logs, matching site inputs and observed diagnostics',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-momentum.json',parityDirectory)))
  const check=()=>taiwanMomentumEvidence(report,report.runtime_sha256,report.renderer_sha256)
  assert.deepEqual(check(),{nativeRows:11120,siteDifferences:0,aligned:8040,unavailable:0,diagnostics:73,unreturned:2})
  assert.equal(taiwanMomentumEvidence(report,'0'.repeat(64),report.renderer_sha256),undefined)
  assert.equal(taiwanMomentumEvidence(report,report.runtime_sha256,'0'.repeat(64)),undefined)
  const minute=report.cases.find(c=>c.id==='market-36').site
  assert.equal(minute.hostInputs.unequalHostFields.volume,47)
  assert.equal(report.cases.find(c=>c.id==='market-27').site.hostInputs.matched,48)
  assert.deepEqual(minute.aligned.map(([,slot])=>slot),['weekly','gaps'])
  const slot=minute.aligned.pop()
  assert.equal(check(),undefined)
  minute.aligned.push(slot)
  const probe=report.probes.cases[0].native
  const original=probe.sha256
  probe.sha256='0'.repeat(64)
  assert.equal(check(),undefined)
  probe.sha256=original
  report.probes.compilerDiagnostics[0].matched=false
  assert.equal(check(),undefined)
})

test('Taiwan v6 historical buffers keep aligned bars and divergent editor diagnostics distinct',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-history-buffers.json',parityDirectory)))
  const evidence=()=>taiwanHistoryBufferEvidence(report,report.runtime_sha256,report.renderer_sha256)
  assert.deepEqual(evidence(),{sameInputs:4181,matchedDiagnostics:23,diagnostics:24})
  assert.equal(taiwanHistoryBufferEvidence(report,'0'.repeat(64),report.renderer_sha256),undefined)
  assert.equal(taiwanHistoryBufferEvidence(report,report.runtime_sha256,'0'.repeat(64)),undefined)
  const unresolved=report.diagnostics.find(d=>!d.matched)
  assert.equal(unresolved.source,'undefined-var')
  unresolved.matched=true
  assert.equal(evidence(),undefined)
  unresolved.matched=false
  report.cases.find(c=>c.id==='lower-1D').aligned.push(299)
  assert.equal(evidence(),undefined)
})

test('Taiwan v6 resolution evidence requires every native export, the unchanged input mask and the actual site output',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-resolution-units.json',parityDirectory)))
  const check=()=>taiwanResolutionEvidence(report,report.runtime_sha256,report.renderer_sha256)
  assert.equal(check(),true)
  assert.equal(taiwanResolutionEvidence(report,report.runtime_sha256,'0'.repeat(64)),false)
  const first=report.cases[0],last=report.cases.pop()
  assert.equal(check(),false)
  report.cases.push(last)
  const eligible=first.aligned.pop()
  assert.equal(check(),false)
  first.aligned.push(eligible)
  const lane=report.cases.find(c=>c.id==='long-2330-1D-56').site
  lane.changes[0][1]=lane.changes[0][1].replace('|112.5|','|0|')
  assert.equal(check(),false)
})

test('Taiwan v6 footprint evidence preserves native price rows, site discrepancies and stock-page readings',()=>{
  const read=suffix=>JSON.parse(readFileSync(new URL('pine-taiwan-footprint-rows'+suffix+'.json',parityDirectory)))
  const report=read(''),legend=read('-legend')
  const check=()=>taiwanFootprintRowsEvidence(report,legend,report.runtime_sha256,legend.renderer_sha256)
  assert.ok(check())
  assert.equal(taiwanFootprintRowsEvidence(report,legend,report.runtime_sha256,'0'.repeat(64)),false)
  const values=legend.charts[0].values
  values[7]++
  assert.equal(check(),false)
  values[7]--
  const changes=report.cases.find(c=>c.id==='chart-2330-1D-1').site.columns['FP total'].changes
  changes.pop()
  assert.equal(check(),false)
})

test('Taiwan v6 input activity binds native control states, cancellation and every eligible SMA observation',()=>{
  const read=name=>JSON.parse(readFileSync(new URL('pine-taiwan-active-inputs'+name+'.json',parityDirectory)))
  const report=read(''),legend=read('-legend')
  const check=()=>taiwanActiveInputEvidence(report,legend,report.runtime_sha256,legend.renderer_sha256)
  assert.ok(check())
  legend.states[3].enabled[3]=true
  assert.equal(check(),false)
  legend.states[3].enabled[3]=false
  report.dialog[2].enabled[2]=false
  assert.equal(check(),false)
  report.dialog[2].enabled[2]=true
  const level=report.cases[0].aligned.columns['AI average']
  level.replay=report.cases[0].aligned.columns['AI price'].replay
  assert.equal(check(),false)
  level.replay=level.reference
  legend.charts.find(c=>c.id==='after-reopen-cancel-2330-1D').values[4]=3
  assert.equal(check(),false)
})

test('Taiwan v6 enum evidence binds native values, settings changes, compiler output and stock-page values',()=>{
  const read=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=read('pine-taiwan-enum-inputs.json'),legend=read('pine-taiwan-enum-inputs-legend.json')
  const check=()=>taiwanEnumInputEvidence(report,legend,report.runtime_sha256,legend.renderer_sha256)
  assert.ok(check())
  const changed=report.updates[2].columns['EI peer chosen']
  const correct=changed.replay
  changed.replay=report.updates[4].columns['EI peer time'].replay
  assert.equal(check(),false)
  changed.replay=correct
  legend.menus[1].options.reverse()
  assert.equal(check(),false)
  legend.menus[1].options.reverse()
  legend.diagnostics[0].message=legend.diagnostics[0].message.replace('15','16')
  assert.equal(check(),false)
})

test('Taiwan v6 line styles require original series and real pixels in both chart backends',()=>{
  const read=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=read('pine-taiwan-strokes.json'),legend=read('pine-taiwan-strokes-legend.json')
  const check=(r,l)=>taiwanStrokeEvidence(r,l,report.runtime_sha256,legend.renderer_sha256)
  assert.ok(check(report,legend))
  assert.equal(check(report,{...legend,renderer_sha256:'f'.repeat(64)}),false)
  const changed=structuredClone(legend)
  changed.charts[1].measured.samples['plot 5 dashed'].period++
  assert.equal(check(report,changed),false)
  assert.equal(check(report,{...legend,charts:[legend.charts[0],legend.charts[0]]}),false)
  const shifted=structuredClone(report)
  shifted.cases[0].native.columns['ST gaps'].missing++
  assert.equal(check(shifted,legend),false)
  assert.equal(report.cases.find(c=>c.id==='2330-1M').sameInput.length,0)
  assert.equal(report.cases.filter(c=>!c.id.endsWith('-repeat')).reduce((n,c)=>n+c.aligned.compared,0),14060)
})

test('Taiwan v6 monthly peer prices use independently captured weekly inputs and retain domestic price differences', () => {
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-weekly-inputs.json',parityDirectory)))
  const check=()=>taiwanWeeklyInputEvidence(report,report.runtime_sha256)
  assert.ok(check())
  assert.equal(taiwanWeeklyInputEvidence(report,'0'.repeat(64)),false)
  const box=report.cases.find(c=>c.id==='box-2330-1M')
  assert.deepEqual([box.host.same.length,box.host.different.length,box.trace.length,new Set(box.trace.map(t=>t.week)).size],[48,0,13,4])
  assert.deepEqual([box.nativePeerOnly.compared,box.nativePeerOnly.differences,box.nativeInputs.differences],[816,0,0])
  const early=box.trace.find(t=>t.title==='PX peer low' && t.site===98.1)
  assert.equal(early.native,98.099998)
  const weeks=report.cases.filter(c=>c.id.startsWith('weekly-')&&c.id.endsWith('-1W'))
  assert.equal(weeks.reduce((n,c)=>n+c.inputs.matchedCandles.length,0),868)
  assert.equal(weeks.reduce((n,c)=>n+c.aligned.compared,0),53816)
  for (const series of Object.values(report.directDaily)) assert.deepEqual([series.direct,series.same],[300,300])
  const field=box.nativePeerOnly.columns['PX peer low'], replay=field.replay
  field.replay=box.site.columns['PX peer low'].replay
  assert.equal(check(),false)
  field.replay=replay
  box.site.differences=0
  assert.equal(check(),false)
})

test('Taiwan v6 range boxes preserve native coordinates, inclusive bounds and error locations', () => {
  const read = name => JSON.parse(readFileSync(new URL(name, parityDirectory)))
  const report = read('pine-taiwan-range-boxes.json')
  const legend = read('pine-taiwan-range-boxes-legend.json')
  const check = (r, l) => taiwanRangeBoxEvidence(r, l, report.runtime_sha256, legend.renderer_sha256)
  assert.ok(check(report, legend))
  assert.equal(check({...report, runtime_sha256: '0'.repeat(64)}, legend), false)
  assert.equal(check(report, {...legend, renderer_sha256: '0'.repeat(64)}), false)
  assert.equal(check(report, {...legend, values: legend.values.slice(1)}), false)
  assert.equal(legend.values.length, 17)
  const distinct = report.cases.filter(c => !c.id.endsWith('-repeat'))
  const direct = distinct.filter(c => c.source === 'range')
  assert.equal(direct.reduce((total, c) => total + c.sameInput.length, 0), 376)
  const peers = distinct.filter(c => c.source === 'peer')
  assert.equal(peers.reduce((total, c) => total + c.peerGeometry.sameInput.length, 0), 114)
  const weekly = peers.find(c => c.timeframe === '1W')
  assert.equal(weekly.peerGeometry.columns['PX right'].differences, 0)
  const updates = weekly.all.columns['PX updates']
  assert.equal(updates.compared, 48)
  assert.equal(weekly.all.differences, 0)
  assert.equal(updates.reference, updates.replay)
  const controls = report.changeHistory.cases.filter(c => !c.id.endsWith('-repeat'))
  assert.deepEqual(controls.map(c => [c.timeframe, c.sameInput.length, c.aligned.differences]),
    [['10', 43, 0], ['1D', 48, 0], ['1W', 48, 0]])
  assert.equal(legend.changeHistory.values.length, 13)
  assert.equal(check(report, {...legend, changeHistory: {...legend.changeHistory, values: []}}), false)
  const right = report.cases.find(c => c.id === 'bound-2330-1D').boxes[0]
  const left = report.cases.find(c => c.id === 'past-2330-1D').boxes[0]
  assert.equal(right.right - right.left, 500)
  assert.equal(left.right - left.left, 10000)
  assert.deepEqual(report.diagnostics.map(d => [d.code, d.stack[0].line]), [
    ['RE10020', 5], ['RE10020', 5], ['RE10026', 4], ['RE10020', 4], ['RE10026', 5],
  ])
  const first = report.diagnostics[0]
  assert.equal(check({...report, diagnostics: [{...first, site: {status: 'model'}}, ...report.diagnostics.slice(1)]}, legend), false)
  right.right += 1
  assert.equal(check(report, legend), false)
})

test('Taiwan v6 fiscal book values retain the native series, missing values and diagnostic separately',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-book-value.json',parityDirectory)))
  assert.equal(taiwanBookValueEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanBookValueEvidence(report,'0'.repeat(64)),false)
  for(const [symbol,bars,missing] of [['2330',300,0],['2317',300,0],['6488',300,0],['0050',299,299]]){
    const row=report.cases.find(c=>c.id==='strict-'+symbol+'-1D')
    for(const title of ['SB book','SB common','SB price book']){
      const column=row.after.aligned.columns[title]
      assert.deepEqual([column.compared,column.missing,column.differences],[bars,missing,0])
    }
  }
  const diagnostic=report.diagnostics[0]
  assert.equal(diagnostic.after.message,diagnostic.message)
  diagnostic.after.message=''
  assert.equal(taiwanBookValueEvidence(report,report.runtime_sha256),false)
})

test('Taiwan v6 library volume and local request windows retain their independent native captures',()=>{
  const report=name=>JSON.parse(readFileSync(new URL('pine-taiwan-'+name+'.json',parityDirectory)))
  const before=name=>JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-'+name+'-20261128-before.json.gz',import.meta.url))))
  const signed=report('signed-volume'),nested=report('nested-stock-history'),old=before('signed-volume'),previous=before('nested-history')
  assert.equal(nested.runtime_sha256,signed.runtime_sha256)
  for(const item of [signed,nested]){
    assert.equal(taiwanStockHistoryEvidence(item,item.runtime_sha256),true)
    assert.equal(taiwanStockHistoryEvidence(item,old.runtime_sha256),false)
  }
  assert.deepEqual(Object.values(signed.histories).map(h=>[h.nativeMinutes,h.siteMinutes,h.sameMinutes]).sort(),
    [[100000,5034,4559],[100000,5035,4522]])
  const window=r=>r.cases.find(c=>c.id==='self-1').sameInputs
  assert.deepEqual([window(old).compared,window(old).differences,window(signed).compared,window(signed).differences],[5046,2528,5046,0])
  assert.deepEqual(Object.values(signed.earlier.firstHour.minutes).map(s=>[s.count,s.volume]),
    [[58,33654000],[59,33665000],[60,33774000]])
  assert.ok(signed.controls.every(c=>c.native.matched&&c.original.length===5))
  const manifest=JSON.parse(readFileSync(new URL('../../testdata/'+nested.fixture,import.meta.url)))
  assert.equal(manifest.captures.length,36)
  const bounded=manifest.captures.filter(c=>c.titles==='ordinary').map(c=>c.id)
  assert.equal(bounded.length,31)
  assert.equal(previous.cases.filter(c=>bounded.includes(c.id)).reduce((n,c)=>n+c.native.differences,0),260)
  for(const c of nested.cases.filter(c=>bounded.includes(c.id))){
    assert.equal(c.native.differences,0,c.id)
    assert.equal(c.sameInputs.differences,0,c.id)
  }
  assert.equal(manifest.captures.find(c=>c.id==='flat').lastOrdinal,36)
  const imported=manifest.captures.find(c=>c.id==='imported')
  assert.deepEqual([imported.activeRows,imported.firstOrdinal,imported.lastOrdinal],[300,99700,99999])
  assert.equal(nested.cases.find(c=>c.id==='imported').native.differences,0)
  assert.equal(manifest.captures.find(c=>c.id==='signed-repeat').byteIdentical,true)
  const altered=structuredClone(nested)
  altered.cases.find(c=>c.id==='peer-1').native.columns['NH Child index'].replay='0'.repeat(64)
  assert.equal(taiwanStockHistoryEvidence(altered,signed.runtime_sha256),false)
})

test('Taiwan v6 replays the full minute histories and the independent tuple and volume exports',()=>{
  const input=file=>readFileSync(new URL('../../testdata/'+file,import.meta.url))
  const report=name=>JSON.parse(readFileSync(new URL('pine-taiwan-'+name+'.json',parityDirectory)))
  const signed=report('signed-volume'),nested=report('nested-stock-history')
  const repeat=report('signed-volume-repeat'),tuple=report('tuple-controls')
  const previous=JSON.parse(gunzipSync(input('pine-site-taiwan-signed-volume-20261129-before.json.gz')))
  const priorTuple=JSON.parse(gunzipSync(input('pine-site-taiwan-tuple-controls-20261129-before.json.gz')))
  assert.equal(previous.totals.native.timeouts,30)
  assert.equal(previous.fixture_sha256,signed.fixture_sha256)
  assert.equal(priorTuple.runtime_sha256,previous.runtime_sha256)
  assert.equal(priorTuple.fixture_sha256,tuple.fixture_sha256)
  assert.equal(priorTuple.totals.native.differences,155)
  assert.equal(priorTuple.totals.sameInputs.differences,11)
  assert.equal(priorTuple.cases.reduce((n,c)=>n+c.native.columns['QC alternating'].differences,0),155)
  const watchdogBytes=input('pine-site-taiwan-volume-watchdog-20261129.json')
  assert.equal(createHash('sha256').update(watchdogBytes).digest('hex'),'4182fdd6daf31548b5ce0e9e6ee800e633208d2da0608687c9128a14d6e0646d')
  const watchdog=JSON.parse(watchdogBytes)
  assert.equal(watchdog.watchdog_ms,30000)
  assert.deepEqual(watchdog.cases.map(c=>c.id),['self-1','signed-repeat','repeat-1'])
  const december=JSON.parse(input('pine-site-taiwan-volume-watchdog-20261202.json'))
  assert.equal(december.watchdog_ms,watchdog.watchdog_ms)
  assert.deepEqual(december.cases.map(c=>c.id),['signed-repeat'])
  const calendarBuild=JSON.parse(input('pine-site-taiwan-volume-watchdog-20261203.json'))
  assert.equal(calendarBuild.watchdog_ms,watchdog.watchdog_ms)
  assert.deepEqual(calendarBuild.cases.map(c=>c.id),['signed-repeat','direct-1','self-1','repeat-1'])
  assert.ok(calendarBuild.cases.every(c=>c.runtime_sha256===calendarBuild.cases[0].runtime_sha256))
  for(const entry of [...watchdog.cases,...december.cases,...calendarBuild.cases]){
    const r=[signed,nested,repeat].find(item=>item.fixture===entry.fixture)
    const c=r.cases.find(item=>item.id===entry.id)
    // The archived timings identify their original worker. Match the new
    // worker's actual replay by its native input, source, export and result.
    assert.equal(r.runtime_sha256,signed.runtime_sha256)
    assert.deepEqual([entry.fixture_sha256,entry.source_sha256,entry.csv_sha256],
      [r.fixture_sha256,c.source_sha256,c.csv_sha256])
    assert.equal(c.native.status,'model')
    assert.ok(entry.attempts.length>=2 && entry.attempts.slice(0,-1).every(a=>a.result.status==='timeout'))
    assert.deepEqual(entry.attempts.at(-1).result,{status:'model',compared:c.native.compared,differences:0})
  }
  for(const [r,models,compared,siteCompared] of [
    [signed,30,142240,52855],[nested,36,26297,16137],[repeat,10,48720,18833],[tuple,10,7680,3928],
  ]){
    assert.equal(taiwanStockHistoryEvidence(r,signed.runtime_sha256),true)
    assert.equal(taiwanStockHistoryEvidence(r,previous.runtime_sha256),false)
    assert.deepEqual(r.totals.native,{models,timeouts:0,compared,differences:0})
    assert.deepEqual(r.totals.sameInputs,{models,timeouts:0,compared:siteCompared,differences:0})
  }
  const manifest=JSON.parse(input(repeat.fixture))
  assert.equal(manifest.titles.length,28)
  assert.equal(new Set(manifest.captures.map(c=>c.timeframe)).size,9)
  assert.equal(manifest.captures.reduce((n,c)=>n+c.comparedBars,0),1740)
  assert.ok(manifest.captures.every(c=>!c.byteIdentical&&!c.currentOnly&&!c.earlierOnly&&!Object.keys(c.differences).length))
  const controls=JSON.parse(input(tuple.fixture))
  assert.equal(controls.titles.length,16)
  assert.equal(new Set(controls.captures.map(c=>c.timeframe)).size,9)
  assert.equal(controls.captures.find(c=>c.id==='repeat-day').csv_sha256,controls.captures.find(c=>c.id==='1D').csv_sha256)
  assert.deepEqual(tuple.cases.find(c=>c.id==='1D').native.columns['QC alternating'],
    tuple.cases.find(c=>c.id==='repeat-day').native.columns['QC alternating'])
  assert.equal(tuple.totals.site.differences,213)
  const altered=structuredClone(tuple)
  altered.cases[0].native.columns['QC reversed count'].compared--
  assert.equal(taiwanStockHistoryEvidence(altered,signed.runtime_sha256),false)
})

test('Taiwan v6 minute requests preserve both feeds, ticker input history and native diagnostics',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-minute-constituents.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-minute-constituents-20261128-before.json.gz',import.meta.url))))
  assert.equal(taiwanMinuteConstituentEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanMinuteConstituentEvidence(report,before.runtime_sha256),false)
  assert.equal(taiwanMinuteConstituentEvidence(before,before.runtime_sha256),false)
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.equal(before.binding_sha256,report.binding_sha256)
  assert.deepEqual(before.totals.sameInputs,{models:68,compared:83602,differences:512})
  assert.deepEqual(report.totals.sameInputs,{models:68,compared:83614,differences:0})
  assert.deepEqual(report.totals.native,{models:68,compared:193101,differences:0})
  assert.deepEqual(report.totals.sameBarPrices,{models:21,compared:19756,differences:0})
  assert.equal(report.totals.site.differences,34585)
  assert.deepEqual(Object.entries(report.histories).map(([ticker,h])=>[ticker,h.bars]),
    [['TWSE_DLY:2330',4000],['TWSE_DLY:2317',4000]])
  assert.deepEqual(report.volume.native.bars.map(bar=>bar[1]),[51000,56000])
  assert.deepEqual(report.volume.site.bars.map(bar=>bar[1]),[51000,56000,56000,45000,11000])
  assert.deepEqual([report.volume.native.volume,report.volume.site.volume],[107000,219000])
  const counts=id=>report.cases.find(c=>c.id===id).native.columns['MB Main time'].compared
  assert.deepEqual(['binding-literal-37','binding-symbol-37','binding-peer-symbol','binding-peer-self'].map(counts),[13,37,13,37])
  assert.equal(report.diagnostics.filter(d=>d.matched).length,4)
  const functions=JSON.parse(readFileSync(new URL('pine-taiwan-request-count.json',parityDirectory)))
  assert.equal(functions.runtime_sha256,report.runtime_sha256)
  assert.equal(functions.results.find(r=>r.id==='6-default-valid').matched,true)
  const invalid=functions.diagnostics.find(r=>r.id==='6-default-lower')
  assert.equal(invalid.actual.phase,invalid.expected.phase)
  assert.equal(invalid.actual.message,invalid.expected.message+' ('+invalid.expected.code+')')
  assert.equal(new Set(report.earlier.map(c=>c.id)).size,9)
  const changed=structuredClone(report)
  changed.cases.find(c=>c.id==='5').inputs.eligible.push(report.volume.time)
  assert.equal(taiwanMinuteConstituentEvidence(changed,report.runtime_sha256),false)
})

test('Taiwan v6 display evidence binds all operand pairs, native diagnostics and the stock chart',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-display.json',parityDirectory)))
  const ui=JSON.parse(readFileSync(new URL('pine-taiwan-display-legend.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-display-20261128-before.json.gz',import.meta.url))))
  const runtime=report.runtime_sha256
  assert.equal(taiwanDisplayEvidence(report,runtime),true)
  assert.equal(taiwanDisplayChartEvidence(report,ui,runtime,ui.renderer_sha256),true)
  assert.equal(taiwanDisplayEvidence(before,runtime),false)
  assert.equal(taiwanDisplayChartEvidence(report,ui,runtime,'0'.repeat(64)),false)
  assert.deepEqual(before.totals.sameInputs,{models:37,compared:21595,differences:6909})
  assert.deepEqual(report.totals.sameInputs,{models:37,compared:21595,differences:0})
  assert.equal(report.diagnostics.filter(d=>d.matched).length,7)
  assert.equal(report.totals.site.differences,395)
  assert.equal(report.cases.find(c=>c.id==='singles-1').sameInputs.compared,0)
  const groups=report.cases.filter(c=>/^truth-[0-7]$/.test(c.id))
  assert.equal(groups.length,8)
  assert.equal(groups.flatMap(c=>Object.entries(c.sameInputs.columns).filter(([n])=>n.startsWith('DS truth ')))
    .reduce((sum,[,column])=>sum+column.compared,0),4096)
  const changed=structuredClone(ui)
  changed.cases[0].ink.scale[0]=true
  assert.equal(taiwanDisplayChartEvidence(report,changed,runtime,ui.renderer_sha256),false)
})

test('v6 chart history evidence binds native bar indices, requested feeds and matching site inputs',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-chart-endpoints.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-chart-endpoints-20261128-before.json.gz',import.meta.url))))
  assert.equal(taiwanChartEndpointEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanChartEndpointEvidence(report,'0'.repeat(64)),false)
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.equal(taiwanChartEndpointEvidence(before,before.runtime_sha256),false)
  assert.deepEqual(before.totals.sameInputs,{models:63,compared:23244,differences:1920})
  assert.deepEqual(report.totals.sameInputs,{models:63,compared:23244,differences:0})
  assert.deepEqual(report.totals.native,{models:63,compared:51327,differences:0})
  const changed=structuredClone(report)
  changed.cases.find(c=>c.id==='main-1D-13').sameInputs.columns['Prior last ordinal'].replay_sha256='0'.repeat(64)
  assert.equal(taiwanChartEndpointEvidence(changed,report.runtime_sha256),false)
})

test('Taiwan v6 polyline evidence retains mismatches, copied vertices and excluded source bars',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-polylines.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-polylines-20261128-before.json.gz',import.meta.url))))
  assert.ok(taiwanPolylineEvidence(report,report.runtime_sha256))
  assert.equal(taiwanPolylineEvidence(before,before.runtime_sha256),false)
  assert.equal(taiwanPolylineEvidence(report,before.runtime_sha256),false)
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.deepEqual(before.totals.sameInputs,{models:48,compared:50739,differences:20514})
  const previous=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-polylines-20261128-before-collection.json.gz',import.meta.url))))
  assert.deepEqual(previous.totals.sameInputs,{models:48,compared:50739,differences:93})
  assert.deepEqual(report.totals.sameInputs,{models:48,compared:50739,differences:0})
  assert.deepEqual(report.totals.site,{models:48,compared:53062,differences:152})
  assert.equal(report.diagnostics.filter(d=>d.matched).length,7)
  assert.ok(report.cases.find(c=>c.id==='vertices-1D').sameInputs.geometry.matched)
  assert.equal(report.cases.find(c=>c.id==='peer5-30').sameInputs.compared,0)
  assert.equal(report.cases.find(c=>c.id==='capacity-100').sameInputs.differences,0)
  for(const name of ['retention-1D','order-anchor','order-quiet','order-arrayroot','order-multiple','order-methods','methods-1D'])
    assert.equal(report.cases.find(c=>c.id===name).sameInputs.differences,0)
  const edited=structuredClone(report)
  edited.cases.find(c=>c.id==='order-rotating').sameInputs.columns['PI before delete'].replay_sha256='0'.repeat(64)
  assert.equal(taiwanPolylineEvidence(edited,report.runtime_sha256),false)
})

test('v6 polyline collection evidence binds each timestamp, native study block and independent Taiwan stock volume',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-polyline-collection.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-polyline-collection-20261128-before.json.gz',import.meta.url))))
  assert.ok(taiwanPolylineCollectionEvidence(report,report.runtime_sha256))
  assert.equal(taiwanPolylineCollectionEvidence(report,before.runtime_sha256),false)
  assert.equal(taiwanPolylineCollectionEvidence(before,before.runtime_sha256),false)
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.deepEqual(before.totals.sameInputs,{models:40,compared:91080,differences:9154})
  assert.deepEqual(report.totals.sameInputs,{models:40,compared:91080,differences:0})
  assert.ok(report.cases.every(c=>c.inputs.eligible.length===90&&c.inputs.firstDifference===null))
  assert.ok(report.cases.every(c=>c.native.differences===0&&c.sameInputs.differences===0))
  assert.ok(report.cases.find(c=>c.id==='r2').nativeBarsAndPlotsIdentical)
  assert.notEqual(report.cases.find(c=>c.id==='r2').csv_sha256,report.cases.find(c=>c.id==='r2-with-r1').csv_sha256)
  for(const id of ['r5-repeat','drop-both-repeat']){
    const repeat=report.cases.find(c=>c.id===id)
    assert.equal(repeat.csv_sha256,report.cases.find(c=>c.id===id.replace('-repeat','')).csv_sha256)
    assert.ok(repeat.nativeBarsAndPlotsIdentical)
  }
  const changed=structuredClone(report)
  changed.cases.find(c=>c.id==='mixed').sameInputs.columns['GC after'].replay_sha256='0'.repeat(64)
  assert.equal(taiwanPolylineCollectionEvidence(changed,report.runtime_sha256),false)
})

test('v6 partial polyline collection carries excess allocations across bars and verifies the independent programs',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-polyline-allocation.json',parityDirectory)))
  const prior=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-polyline-allocation-20261128-before.json.gz',import.meta.url))))
  assert.ok(taiwanPolylineCollectionEvidence(report,report.runtime_sha256,'allocation'))
  assert.equal(taiwanPolylineCollectionEvidence(report,report.runtime_sha256),false)
  assert.equal(taiwanPolylineCollectionEvidence(prior,prior.runtime_sha256,'allocation'),false)
  assert.equal(report.fixture_sha256,prior.fixture_sha256)
  assert.deepEqual(prior.totals.sameInputs,{models:7,compared:17190,differences:11})
  const late=prior.cases.find(c=>c.id==='pinned-anchor').sameInputs.columns['GC after']
  assert.deepEqual(late.mismatches,[{time:Date.parse('2026-09-02T09:00:00+08:00'),expected:7,actual:13,present:true}])
  assert.deepEqual(report.totals.sameInputs,{models:7,compared:17190,differences:0})
  assert.ok(report.cases.every(c=>c.inputs.eligible.length===90&&c.inputs.firstDifference===null&&c.native.differences===0))
  const altered=structuredClone(report)
  altered.cases[0].inputs.eligible.pop()
  assert.equal(taiwanPolylineCollectionEvidence(altered,report.runtime_sha256,'allocation'),false)
})

test('Taiwan v6 timestamps require matching candles, fill dates and native diagnostic phases',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-timestamps.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-timestamps-20261128-before.json.gz',import.meta.url))))
  assert.ok(taiwanTimestampEvidence(report,report.runtime_sha256))
  assert.equal(taiwanTimestampEvidence(report,before.runtime_sha256),false)
  assert.equal(taiwanTimestampEvidence(before,before.runtime_sha256),false)
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.deepEqual([before.totals.sameInputs.differences,report.totals.sameInputs.differences],[1763,0])
  assert.equal(report.totals.sameInputs.compared,27454)
  assert.equal(report.cases.find(c=>c.id==='1-36').inputs.eligible.length,0)
  assert.equal(report.cases.find(c=>c.id==='peer-1-five').inputs.eligible.length,5)
  assert.equal(report.cases.find(c=>c.id==='peer-1-twentyfour').inputs.eligible.length,15)
  const observed=report.cases.filter(c=>c.sameInputs?.trades).map(c=>c.sameInputs.trades.actual)
  assert.deepEqual(observed,[15,3,2])
  const unconfirmed=report.cases.find(c=>c.id==='strategy-1D-changed')
  assert.ok(unconfirmed.pending && !unconfirmed.sameInputs)
  assert.ok(report.diagnostics.every(d=>d.matched))
  const changed=structuredClone(report)
  changed.cases.find(c=>c.id==='strategy-1D-0901').sameInputs.trades.fills[0].entryPrice++
  assert.equal(taiwanTimestampEvidence(changed,report.runtime_sha256),false)
})

test('v6 stock ticker options require native compiler results and separate chart and requested feeds',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-equity-ticker-options.json',parityDirectory)))
  const check=r=>taiwanEquityTickerOptionEvidence(r,report.runtime_sha256)
  assert.equal(check(report),true)
  assert.equal(taiwanEquityTickerOptionEvidence(report,'0'.repeat(64)),false)
  for(const suffix of ['before','chart-as-peer']){
    const entry=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-equity-ticker-options-20261128-'+suffix+'.json.gz',import.meta.url))))
    const previous=JSON.parse(entry.report)
    assert.equal(check(previous),false)
    if(suffix==='before')assert.equal(previous.summary.compilerMatched,0)
    else assert.ok(previous.summary.nativeControlDifferences>0)
  }
  const revised=structuredClone(report)
  revised.cases.find(c=>c.id==='2330-60-chart').nativeControl.columns['Peer close'].site_sha256='0'.repeat(64)
  assert.equal(check(revised),false)
})

test('chart execution mode evidence binds source qualifiers, native titles, requested weeks and strategy fills',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-calculation-modes.json',parityDirectory)))
  assert.equal(taiwanCalculationModeEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanCalculationModeEvidence(report,'0'.repeat(64)),undefined)
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-calculation-modes-20261128-before.json.gz',import.meta.url))))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.ok(before.cases.every(c=>c.native.status==='diagnostic'&&c.site.status==='diagnostic'))
  assert.equal(taiwanCalculationModeEvidence(before,before.runtime_sha256),undefined)
  for(const change of [
    r=>r.cases.find(c=>c.id==='2330-1D').site.titles[9]='Chart constant/alert',
    r=>r.cases.find(c=>c.id==='2317-1W-300').inputs.eligibleTimes.push(0),
    r=>r.cases.find(c=>c.id==='strategy-300').site.trades.actual=0,
    r=>r.diagnostics[0].actual=r.diagnostics[1].actual,
  ]){
    const copy=structuredClone(report)
    change(copy)
    assert.equal(taiwanCalculationModeEvidence(copy,copy.runtime_sha256),undefined)
  }
  const library=JSON.parse(readFileSync(new URL('pine-taiwan-mode-library.json',parityDirectory)))
  assert.equal(taiwanModeLibraryEvidence(library,report.runtime_sha256),true)
  const changed=structuredClone(library)
  changed.cases[0].site.outputs['Library alert close'].replay_sha256=changed.cases[0].site.outputs['Library chart close'].replay_sha256
  assert.equal(taiwanModeLibraryEvidence(changed,report.runtime_sha256),undefined)
  assert.equal(taiwanModeLibraryEvidence(library,'0'.repeat(64)),undefined)
})

test('volume indicators require the native parameter updates and the independently matching site history',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-volume-indicators.json',parityDirectory)))
  const proof=taiwanVolumeIndicatorEvidence(report,report.runtime_sha256)
  assert.equal(proof.size,11)
  assert.equal(proof.get('Functions/ta.vwma'),389)
  assert.equal(proof.get('Variables/ta.iii'),1974)
  assert.equal(proof.has('Variables/ta.vwap'),false)
  const packed=readFileSync(new URL('../../testdata/pine-site-taiwan-volume-indicators-20261128-before.json.gz',import.meta.url))
  assert.equal(createHash('sha256').update(packed).digest('hex'),'580dd1576524b1751e46a66a15c7194f17e152e98761bb0a6070b5a42aebea98')
  const before=JSON.parse(gunzipSync(packed))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.deepEqual(before.totals.site,{compared:11786,differences:1712})
  assert.equal(taiwanVolumeIndicatorEvidence(before),undefined)
  assert.equal(taiwanVolumeIndicatorEvidence(report,'0'.repeat(64)),undefined)
  assert.equal(taiwanVolumeIndicatorEvidence({...report,runtime_sha256:'0'.repeat(64)},'0'.repeat(64)),undefined)
  for(const alter of [
    r=>r.cases.find(c=>c.id==='short-week').native.outputs.volume_weighted_ma.compared_sha256='0'.repeat(64),
    r=>r.cases.find(c=>c.id==='1min').inputs.matchingPrefix=300,
    r=>r.repeatedDaily.short.first=r.repeatedDaily.default.first,
  ]){
    const copy=structuredClone(report)
    alter(copy)
    assert.equal(taiwanVolumeIndicatorEvidence(copy),undefined)
  }
})

test('account-currency evidence requires original trade currencies, rate histories, local coverage and diagnostics',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-account-currency.json',parityDirectory)))
  const proof=taiwanAccountCurrencyEvidence(report,report.runtime_sha256)
  assert.ok(proof.has('strategy.cancel'))
  assert.match(proof.get('strategy.convert_to_symbol'),/本站台美匯率待補/)
  assert.equal(taiwanAccountCurrencyEvidence(report,'0'.repeat(64)),undefined)
  const packed=readFileSync(new URL('../../testdata/pine-site-taiwan-account-currency-20261128-before.json.gz',import.meta.url))
  assert.equal(createHash('sha256').update(packed).digest('hex'),'fe1c6ba8dcb49d2ea5c3a0cf84bc1091f83a6d3484905ed4d034040f3b455dfc')
  const before=JSON.parse(gunzipSync(packed))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.equal(before.extendedRateReference,report.extendedRateReference)
  assert.equal(taiwanAccountCurrencyEvidence(before),undefined)
  for(const mutate of [
    r=>r.cases.find(c=>c.id==='default-direct').outputs['TWD account'].replay_sha256='0'.repeat(64),
    r=>r.cases.find(c=>c.id==='usd-percent' && c.lane==='site').status='model',
    r=>r.cases.find(c=>c.id==='usd-percent' && c.lane==='native-rates').trades.checks.pnl.differences++,
    r=>r.cases.find(c=>c.id==='usd-contract' && c.lane==='native-rates').rate_sha256=r.rateReference,
    r=>r.cases.find(c=>c.lane==='common-history').outputs['Daily to account'].differences=0,
    r=>r.diagnostics[1].actual='NONE',
  ]){
    const copy=structuredClone(report)
    mutate(copy)
    assert.equal(taiwanAccountCurrencyEvidence(copy),undefined)
  }
})

test('drawing and lower-timeframe evidence requires original outputs and independently matched prices and minutes',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-drawing-arrays.json',parityDirectory)))
  const proof=taiwanDrawingArrayEvidence(report,report.runtime_sha256)
  for(const name of ['array.new_color','array.new_linefill','linefill.get_line1','linefill.get_line2','table.delete'])
    assert.ok(proof.has(name),name)
  assert.match(proof.get('request.security_lower_tf'),/30 根/)
  assert.equal(proof.has('linefill.set_color'),false)
  assert.equal(taiwanDrawingArrayEvidence(report,'0'.repeat(64)),undefined)
  for(const mutate of [
    r=>r.fixture_sha256='0'.repeat(64),
    r=>r.minuteAPI='0'.repeat(64),
    r=>r.cases[0].native.outputs['Default line'].replay_sha256='0'.repeat(64),
    r=>r.cases.at(-1).eligible.pop(),
    r=>r.cases.at(-1).site.matchedInputs.Children.compared++,
    r=>r.minuteComparison.differences.pop(),
  ]){
    const copy=structuredClone(report)
    mutate(copy)
    assert.equal(taiwanDrawingArrayEvidence(copy,report.runtime_sha256),undefined)
  }
})

test('v6 financial results are scoped to both gap modes, the issuer and the fiscal period',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-balance-sheets.json',parityDirectory)))
  const matched=taiwanBalanceSheetEvidence(report,report.runtime_sha256)
  assert.equal(matched.size,50)
  assert.deepEqual(matched.get('TOTAL_NON_CURRENT_LIABILITIES/FY'),['TWSE:2330','TWSE:2317','TPEX:6488','TWSE:0050'])
  assert.deepEqual(matched.get('CASH_N_EQUIVALENTS/FH'),['TWSE:2330','TWSE:0050'])
  assert.deepEqual(matched.get('PPE_TOTAL_NET/FQ'),['TWSE:2330','TWSE:2317','TWSE:0050'])
  assert.deepEqual(matched.get('CASH_N_SHORT_TERM_INVEST/FQ'),['TWSE:2317'])
  assert.deepEqual(matched.get('CASH_N_SHORT_TERM_INVEST/FY'),['TWSE:2330','TWSE:2317','TPEX:6488'])
  assert.deepEqual(matched.get('RETAINED_EARNINGS/FQ'),['TWSE:2330','TWSE:2317','TPEX:6488','TWSE:0050'])
  assert.equal(report.nativeRepeats.reduce((n,r)=>n+r.compared,0),18000)
  assert.ok(report.nativeRepeats.every(r=>r.changes.length===0))
  assert.equal(taiwanBalanceSheetEvidence(report,'0'.repeat(64)).size,0)
  for(const mutate of [
    r=>r.chart_inputs_sha256='0'.repeat(64),
    r=>r.cases.find(c=>c.stage==='after').api_sha256='0'.repeat(64),
    r=>r.cases.find(c=>c.id==='2317-fh'&&c.stage==='after').outputs['CASH_N_EQUIVALENTS on'].differences=0,
    r=>r.components.find(c=>c.id==='components-2330'&&c.stage==='after').outputs['FQ CASH_N_SHORT_TERM_INVEST event'].differences=0,
    r=>r.nativeRepeats.pop(),
    r=>r.history[0].firstOrdinal=0,
  ]){
    const copy=structuredClone(report)
    mutate(copy)
    assert.equal(taiwanBalanceSheetEvidence(copy,report.runtime_sha256).size,0)
  }
})

test('filed half-year evidence preserves missing values, issuer differences and excluded candles',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-half-year-balances.json',parityDirectory)))
  const result=taiwanHalfYearBalanceEvidence(report,report.runtime_sha256)
  const view=JSON.parse(readFileSync(new URL('pine-taiwan-half-year-workspace.json',parityDirectory)))
  assert.equal(verifyHalfYearWorkspace(view,report,view.renderer_sha256),true)
  assert.equal(verifyHalfYearWorkspace(view,report,'0'.repeat(64)),false)
  assert.equal(result.complete,false)
  assert.equal(result.independentBars,188)
  assert.equal(result.byField.size,9)
  for(const [honHai,wafers] of result.byField.values()){
    assert.deepEqual(wafers,{compared:376,matched:376,missing:283})
    assert.equal(honHai.compared,376)
    assert.equal(honHai.matched,376)
  }
  assert.equal(taiwanHalfYearBalanceEvidence(report,'0'.repeat(64)),undefined)
  const incomplete=structuredClone(report)
  incomplete.cases.pop()
  assert.equal(taiwanHalfYearBalanceEvidence(incomplete,report.runtime_sha256),undefined)
  report.cases.find(c=>c.tag==='HFW' && c.timeframe==='1D').after.matched--
  assert.equal(taiwanHalfYearBalanceEvidence(report,report.runtime_sha256),undefined)
})

test('a shortened or duplicated capture cannot pass the release check with zero recorded differences',()=>{
  const read=()=>JSON.parse(readFileSync(new URL('pine-series-parity.json',parityDirectory),'utf8'))
  const short=read()
  assert.doesNotThrow(()=>assertParityReport('series',short,short.runtime_sha256))
  const first=Object.values(short.captures[0].series)[0]
  first.compared--
  short.comparisons--
  assert.throws(()=>assertParityReport('series',short,short.runtime_sha256),/參考棒/)
  const duplicate=read()
  duplicate.captures[0]=duplicate.captures[1]
  assert.throws(()=>assertParityReport('series',duplicate,duplicate.runtime_sha256),/獨立/)
})

test('example lookup ignores annotations, comments, string contents and other namespaces',()=>{
  const source='//@version=6\nplot(ta.sma(close, 3)) // ta.ema\ntitle = """array.get\ntrue"""\nx = lib.ta.sma(0x1)\ny := "say \\"false\\""'
  const words=pineSpellings(source)
  for(const name of ['ta.sma','lib.ta.sma','plot','close',':='])assert.ok(words.includes(name),name)
  for(const name of ['ta.ema','array.get','true','false','sma','version'])assert.ok(!words.includes(name),name)
})

test('non-standard chart replay retains the same raw exports and open-candle discrepancies',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-series-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('series',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const capture=report.nativeSyntheticCharts.captures.find(c=>c.id==='taiwan-hour')
  const hash=capture.sha256
  capture.sha256='0'.repeat(64)
  assert.throws(check,/TradingView 合成行情/)
  capture.sha256=hash
  const open=report.nativeSyntheticCharts.captures.find(c=>c.id==='btc-open').checks.phDv
  open.lastTime-=86_400_000
  assert.throws(check,/TradingView 合成行情/)
  open.lastTime+=86_400_000
  const renko=report.nativeSyntheticCharts.renkoModes.captures.find(c=>c.id==='taiwan-v6')
  renko.closedBricks.checks.volume.compared--
  assert.throws(check,/TradingView Renko/)
  renko.closedBricks.checks.volume.compared++
  const elapsed=report.nativeSyntheticCharts.renkoModes.captures.find(c=>c.id==='btc-v5').projectionCloses[0]
  elapsed.actual=null
  assert.throws(check,/TradingView Renko/)
  elapsed.actual=elapsed.expected
  const sizes=report.nativeSyntheticCharts.priceSizes.pairs.find(c=>c.id==='taiwan-v6').history.pk
  sizes.compared--
  assert.throws(check,/TradingView 百分比格距/)
  sizes.compared++
  const grids=report.nativeSyntheticCharts.gridParameters
  const fraction=grids.captures.find(c=>c.id==='simple-fractions-v1').localPairs[0]
  fraction.finite--
  assert.throws(check,/TradingView ATR 參數/)
  fraction.finite++
  const range=grids.diagnostics.find(c=>c.id==='renko-101-v1')
  range.prepared=false
  assert.throws(check,/TradingView ATR 參數/)
})

test('each fiscal ID/period, economic field and region has a separate reference item',()=>{
  const reference=JSON.parse(readFileSync(new URL('../pine-data-reference.json',import.meta.url),'utf8'))
  const rows=dataCoverageRows()
  for(const [v,manual] of Object.entries(reference.versions)){
    const version=Number(v)
    const financial=rows.filter(row=>row.version===version&&row.kind==='財報欄位與期間')
    assert.equal(financial.length,Object.values(manual.financial).flat().length)
    assert.equal(financial.filter(row=>row.name.endsWith('/FQ')&&row.evidence).length,Object.keys(reference.builtinFQ).length)
    assert.ok(financial.find(row=>row.name==='TOTAL_REVENUE/FQ').evidence.includes('TaiwanStockFinancialStatements.Revenue'))
    assert.match(financial.find(row=>row.name==='TOTAL_REVENUE/TTM').status,/四季/)
    assert.match(financial.find(row=>row.name==='CASH_F_OPERATING_ACTIVITIES/TTM').status,/現金流申報/)
    assert.match(financial.find(row=>row.name==='CASH_F_INVESTING_ACTIVITIES/FH').evidence,
      /CashProvidedByInvestingActivities.*TestPineCashFlowTSMCFiledPeriods/)
    assert.match(financial.find(row=>row.name==='TOTAL_OPER_EXPENSE/FQ').evidence,
      /TaiwanStockFinancialStatements\.CostOfGoodsSold \+ TaiwanStockFinancialStatements\.OperatingExpenses/)
    assert.match(financial.find(row=>row.name==='COST_OF_GOODS/TTM').status,/四季.*核對台積電.*本站截止日/)
    assert.match(financial.find(row=>row.name==='PPE_TOTAL_NET/FY').evidence,/TaiwanStockBalanceSheet\.PropertyPlantAndEquipment/)
    assert.equal(financial.find(row=>row.name==='EARNINGS_PER_SHARE_BASIC/TTM').evidence,'')
    assert.ok(!financial.some(row=>row.name==='REVENUE_PER_EMPLOYEE/FQ'))
    assert.equal(rows.filter(row=>row.version===version&&row.kind==='經濟欄位').length,manual.economic.fields.length)
    assert.equal(rows.filter(row=>row.version===version&&row.kind==='經濟地區').length,manual.economic.regions.length)
  }
  assert.ok(coverageRows().some(row=>row.name==='TOTAL_REVENUE/FQ'))
  assert.ok(rows.some(row=>row.version===6&&row.kind==='支援中心財報欄位'&&row.name==='NAV/D'))
  assert.ok(rows.some(row=>row.version===6&&row.name==='EARNINGS_PER_SHARE/TTM'))
  assert.ok(rows.some(row=>row.version===6&&row.name==='AFTER_TAX_OTHER_INCOME/TTM'&&row.status.includes('差異')))
  assert.throws(assertPineRelease,/完整 Pine 相容驗收未完成/)
})

test('the Taiwan release lists only v6, with native stock evidence and unavailable-data semantics',()=>{
  const rows=coverageRows(undefined,{taiwanStocks:true})
  assert.ok(rows.length>1000&&rows.every(row=>row.version===6))
  const readEquity=name=>JSON.parse(readFileSync(new URL('pine-taiwan-honhai-equity-'+name+'.json',parityDirectory)))
  const before=readEquity('accounts'), study=readEquity('workspace'), replay=readEquity('window')
  const proof=taiwanEquityAccountEvidence(replay,study,before,replay.runtime_sha256,study.renderer_sha256)
  assert.equal(proof.complete,false)
  assert.equal(proof.bars,188)
  assert.equal(proof.accounts.size,19)
  for(const {field,status,body} of study.fields){
    const entry=rows.find(r=>r.name===field+'/FH')
    assert.ok(entry?.evidence.includes('pine-taiwan-honhai-equity-window.json'),field)
    assert.equal(status,200)
    assert.ok([5,6].includes(body.items.length))
    assert.ok(entry.status.includes('本站回傳 '+body.items.length+' 期資料'))
    assert.match(entry.status,/376\/376 筆相符/)
  }
  assert.equal(study.fields.filter(f=>f.body.items.length===5).length,5)
  assert.equal(taiwanEquityAccountEvidence(replay,study,before,'0'.repeat(64),study.renderer_sha256),undefined)
  const altered=structuredClone(study)
  altered.fields.find(f=>f.body.items.length===5).body.items.pop()
  assert.equal(taiwanEquityAccountEvidence(replay,altered,before,replay.runtime_sha256),undefined)
  const missing=structuredClone(replay)
  missing.cases.find(c=>c.timeframe==='1W' && c.tag==='HFE').nativeCandles.unexpectedEvents=[Date.UTC(2006,0,2,1)]
  assert.equal(taiwanEquityAccountEvidence(missing,study,before,replay.runtime_sha256),undefined)
  const fixture=name=>readFileSync(new URL('../testdata/'+name,parityDirectory))
  const window=JSON.parse(fixture(replay.native.file))
  const sourceCalendar=JSON.parse(fixture(replay.sourceCalendar.file))
  const rawExchange=JSON.parse(fixture(sourceCalendar.exchange.file)).archive
  for(const withheld of [replay.api.file,sourceCalendar.defaultAPI.file,rawExchange.file,window.exports.file,window.source.file]){
    const read=(file,hash)=>{
      if(file===withheld)return
      const bytes=fixture(file)
      if(createHash('sha256').update(bytes).digest('hex')===hash)return bytes
    }
    assert.equal(verifyEquityAccountReplay(replay,study,before,replay.runtime_sha256,study.renderer_sha256,read,()=>true),undefined)
  }
  const cli=fileURLToPath(new URL('../scripts/pine-coverage.mjs',import.meta.url))
  const csv=execFileSync(process.execPath,[cli],{encoding:'utf8',maxBuffer:16*1024*1024})
  const [header,...lines]=csv.trim().split(/\r?\n/)
  assert.equal(header,'version,kind,name,source,status,evidence')
  assert.equal(lines.length,rows.length)
  assert.ok(lines.every(line=>line.startsWith('"6",')))
  const scriptNames=rows.filter(row=>row.evidence.startsWith('pine-taiwan-script-names.json'))
  assert.equal(scriptNames.length,28)
  assert.ok(scriptNames.every(row=>row.status==='已通過官方對照'&&row.source==='TradingView Pine Editor'))
  assert.equal(scriptNames.find(row=>row.name==='$pick').kind,'不合法識別字')
  assert.equal(scriptNames.find(row=>row.name==='safe_add').kind,'此版本未宣告')
  assert.ok(rows.some(row=>row.name.startsWith('map.new')&&row.kind==='Functions'))
  for(const name of ['ta.mom','ta.roc','ta.change']){
    const row=rows.find(item=>item.name===name)
    assert.match(row.evidence,/pine-taiwan-momentum\.json/)
    assert.match(row.status,/73 個診斷相符/)
    assert.match(row.status,/盤中與收棒重載待驗證/)
  }
  for(const name of ['input.symbol','request.security_lower_tf','hl2','hlc3','ohlc4','hlcc4'])
    assert.match(rows.find(row=>row.name===name).evidence,/pine-taiwan-minute-constituents\.json/)
  for(const name of ['import','request.security','request.security_lower_tf']){
    const row=rows.find(r=>r.name===name)
    assert.match(row.evidence,/pine-taiwan-nested-stock-history\.json/)
    assert.match(row.evidence,/pine-taiwan-signed-volume\.json/)
    assert.match(row.evidence,/pine-taiwan-signed-volume-repeat\.json/)
  }
  assert.match(rows.find(r=>r.name==='request.security').evidence,/pine-taiwan-tuple-controls\.json/)
  const timestamp=rows.find(row=>row.kind==='Functions'&&row.name==='timestamp')
  assert.match(timestamp.evidence,/pine-taiwan-timestamps\.json/)
  assert.match(timestamp.status,/待驗證/)
  for(const name of ['polyline','polyline.new','polyline.delete','polyline.all']){
    const row=rows.find(r=>r.name===name)
    assert.match(row.evidence,/pine-taiwan-polylines\.json/)
    assert.match(row.evidence,/pine-taiwan-polyline-collection\.json/)
    assert.match(row.evidence,/pine-taiwan-polyline-allocation\.json/)
    assert.match(row.status,/待驗證/)
  }
  for(const name of ['last_bar_index','last_bar_time','bid','ask','timeframe.isticks','request.security','request.security_lower_tf']){
    const row=rows.find(r=>r.name===name)
    assert.match(row.evidence,/pine-taiwan-chart-endpoints\.json/)
    assert.notEqual(row.status,'已通過官方對照')
  }
  for(const name of ['array.new_line','linefill.all','request.security_lower_tf']){
    const row=rows.find(r=>r.name===name)
    assert.match(row.evidence,/pine-taiwan-drawing-arrays\.json/)
    assert.notEqual(row.status,'已通過官方對照')
  }
  for(const name of ['import','strategy.entry','request.security','request.security_lower_tf','request.financial','TOTAL_REVENUE/FQ'])
    assert.ok(rows.some(row=>row.name===name),name)
  assert.ok(!rows.some(row=>row.kind.includes('經濟')||row.name==='financial()'))
  assert.match(rows.find(row=>row.name==='request.economic').status,/缺值及錯誤/)
  assert.ok(!rows.some(row=>row.status==='已通過官方對照'&&row.evidence.includes('nativeCurrencyRates · constants')))
  const currencies=rows.filter(row=>row.kind==='Constants'&&row.name.startsWith('currency.'))
  const options=rows.filter(row=>row.kind==='Constants'&&/^(?:backadjustment|settlement_as_close)\./.test(row.name))
  assert.equal(options.length,6)
  assert.ok(options.every(row=>row.status==='已通過官方對照'&&row.evidence.includes('pine-taiwan-equity-ticker-options.json')))
  assert.equal(currencies.length,56)
  assert.ok(currencies.every(row=>row.status==='已通過官方對照'&&row.evidence.includes('pine-taiwan-currency-codes.json')))
  assert.ok(!rows.find(row=>row.name==='request.currency_rate').evidence.includes('pine-taiwan-currency-codes.json'))
  const equity=rows.find(row=>row.name==='syminfo.shares_outstanding_total')
  assert.match(equity.evidence,/pine-taiwan-issuer-equity\.json · v6/)
  assert.match(equity.evidence,/pine-taiwan-profile-capital\.json/)
  assert.match(equity.status,/各 300 根日 K/)
  assert.match(equity.status,/台半與富邦金/)
  assert.notEqual(equity.status,'已通過官方對照')
  const holders=rows.find(row=>row.name==='syminfo.shareholders')
  assert.match(holders.evidence,/pine-taiwan-holder-profiles\.json/)
  assert.match(holders.status,/1499 筆中仍有 342 筆差異/)
  assert.equal(rows.find(row=>row.name==='台積電季報與年報普通股、半年報缺值及跨股股數精度').status,'已通過官方對照')
  for(const period of ['FQ','FH','FY']){
    const field=rows.find(row=>row.kind==='財報欄位與期間'&&row.name==='TOTAL_SHARES_OUTSTANDING/'+period)
    assert.match(field.evidence,/pine-taiwan-common-shares\.json/)
    assert.match(field.status,/其他股票與期間待驗證/)
  }
  for(const period of ['FQ','FY']){
    const field=rows.find(row=>row.kind==='財報欄位與期間'&&row.name==='CASH_N_SHORT_TERM_INVEST/'+period)
    assert.match(field.evidence,/pine-taiwan-balance-sheets\.json/)
    assert.notEqual(field.status,'已通過官方對照')
  }
  const precisionFields=rows.filter(row=>row.kind==='財報欄位與期間'&&row.evidence.includes('pine-taiwan-financial-precision.json'))
  assert.deepEqual(precisionFields.map(row=>row.name).sort(),[
    'CURRENT_RATIO/FQ','EQUITY_TO_ASSET/FQ','QUICK_RATIO/FQ','TOTAL_INVENTORY/FQ','TOTAL_INVENTORY/FY',
  ])
  assert.ok(precisionFields.every(row=>row.status!=='已通過官方對照'))
  const nine=rows.find(row=>row.name==='九種圖表週期的當棒及前棒價格')
  assert.equal(nine.status,'已通過官方對照')
  for(const name of ['strategy.long','strategy.short']){
    const row=rows.find(r=>r.name===name)
    assert.equal(row.status,'已通過官方對照')
    assert.match(row.evidence,/pine-taiwan-equity-extremes\.json/)
  }
  for(const name of ['true','false','order.ascending','order.descending']){
    const row=rows.find(r=>r.kind==='Constants'&&r.name===name)
    assert.equal(row.status,'已通過官方對照')
    assert.match(row.evidence,/pine-taiwan-(arrays|equity-extremes)\.json/)
  }
  for(const name of ['strategy.max_drawdown','strategy.max_drawdown_percent','strategy.max_runup','strategy.max_runup_percent']){
    const row=rows.find(r=>r.name===name)
    assert.match(row.status,/盤中即時重算待驗證/)
    assert.match(row.status,/109 次模擬強制平倉/)
    assert.match(row.evidence,/pine-taiwan-equity-extremes\.json/)
    assert.match(row.evidence,/pine-taiwan-margin-calls\.json/)
  }
  const outstanding=rows.filter(row=>row.status!=='已通過官方對照'||!row.evidence)
  assert.throws(assertPineRelease,new RegExp('台股 Pine v6 清單共 '+rows.length+' 項，仍有 '+outstanding.length+' 項'))
})

test('strategy equity requires each native chart, same-input candles, fee timing and the paired trade ledger',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-equity-extremes.json',parityDirectory)))
  const check=r=>taiwanEquityExtremesEvidence(r,report.runtime_sha256)
  assert.equal(check(report),true)
  assert.equal(report.complete,report.exactPlotDifferences===0)
  assert.equal(report.exactPlotDifferences,0)
  assert.equal(taiwanEquityExtremesEvidence(report,'0'.repeat(64)),false)
  const bytes=readFileSync(new URL('../testdata/pine-site-taiwan-equity-extremes-20261128-before.json.gz',parityDirectory))
  assert.equal(createHash('sha256').update(bytes).digest('hex'),'c3f2e2245d0fe780375f0dc0b47f848582cbf3ecc7f886108f504475266e022d')
  const before=JSON.parse(gunzipSync(bytes))
  const feeCase=r=>r.cases.find(c=>c.kind==='fees')
  assert.equal(feeCase(before).outputs['Max drawdown'].differences,31)
  assert.equal(feeCase(before).outputs['Max drawdown percent'].differences,31)
  assert.equal(feeCase(before).totals.differences,62)
  assert.equal(feeCase(report).outputs['Max drawdown'].values[9],6)
  for(const mutate of [
    r=>{r.cases[1]=r.cases[0]},
    r=>{r.complete=!r.complete},
    r=>{feeCase(r).outputs['Max drawdown'].exactDifferences++},
    r=>{r.candles_sha256='0'.repeat(64)},
    r=>{feeCase(r).outputs['Max drawdown'].values[9]=feeCase(before).outputs['Max drawdown'].values[9]},
    r=>{feeCase(r).outputs['Entry basis'].values[0]=0},
    r=>{feeCase(r).outputs.Position.values.pop()},
    r=>{feeCase(r).fills[1].side='short'},
    r=>{feeCase(r).fills[0].commission+=0.02},
    r=>{feeCase(r).fills[0].entry.time++},
    r=>{feeCase(r).fills.at(-1).exit=feeCase(r).fills[0].exit},
  ]){
    const changed=structuredClone(report)
    mutate(changed)
    assert.equal(check(changed),false)
  }
})

test('v6 account and assignment arithmetic matches all 26 exported columns exactly',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-equity-arithmetic.json',parityDirectory)))
  const check=r=>taiwanEquityArithmeticEvidence(r,report.runtime_sha256)
  assert.equal(check(report),true)
  const raw=readFileSync(new URL('../testdata/pine-site-taiwan-equity-arithmetic-20261128-before.json.gz',parityDirectory))
  assert.equal(createHash('sha256').update(raw).digest('hex'),'f9c28a6af035e9d97c7e6a22f2c3924fa26db9f24edaaafc8fff7cfad6a530a7')
  const before=JSON.parse(gunzipSync(raw))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.equal(before.exactPlotDifferences,2653)
  assert.equal(report.exactPlotDifferences,0)
  assert.equal(taiwanEquityArithmeticEvidence(before,before.runtime_sha256),false)
  const original=JSON.parse(readFileSync(new URL('pine-taiwan-equity-extremes.json',parityDirectory)))
  assert.equal(original.candles_sha256,report.candles_sha256)
  for(const capture of original.cases){
    const repeated=report.cases.find(c=>c.kind===capture.kind)
    assert.equal(repeated.trades_sha256,capture.trades_sha256)
    for(const [title,output] of Object.entries(capture.outputs)){
      assert.equal(repeated.outputs[title].replay_sha256,output.replay_sha256,capture.kind+' '+title)
    }
  }
  for(const [kind,title] of [['market','Max runup percent'],['fees','Closed net'],['fees','Open fees'],['brackets','Open basis delta']]){
    const altered=structuredClone(report)
    altered.cases.find(c=>c.kind===kind).outputs[title]=before.cases.find(c=>c.kind===kind).outputs[title]
    assert.equal(check(altered),false,kind+' '+title)
  }
})

test('Taiwan v6 liquidations require the full chart, the native signals and every high-precision trade amount',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-margin-calls.json',parityDirectory)))
  const check=r=>taiwanMarginCallEvidence(r,report.runtime_sha256)
  assert.equal(check(report),true)
  assert.equal(taiwanMarginCallEvidence(report,'0'.repeat(64)),false)
  assert.deepEqual(report.cases.map(c=>c.totals.compared),[7800,7800,8400,9900])
  assert.deepEqual(report.cases.map(c=>c.totals.missing),[244,220,220,220])
  assert.deepEqual(report.cases.map(c=>c.fills.filter(f=>f.exit?.comment==='Margin call').length),[35,39,35,35])
  assert.deepEqual(report.cases[3].tradeAmounts,{compared:276,differences:0})
  const raw=readFileSync(new URL('../testdata/pine-site-taiwan-margin-calls-20261128-before.json.gz',parityDirectory))
  assert.equal(createHash('sha256').update(raw).digest('hex'),'4c38a421d6e1c14d98ca7951d398825da528ca44ba5794c2195cd98672dd80f6')
  const before=JSON.parse(gunzipSync(raw))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.equal(before.exactPlotDifferences,9032)
  assert.equal(before.cases[3].tradeAmounts.differences,240)
  assert.equal(taiwanMarginCallEvidence(before,before.runtime_sha256),false)
  for(const mutate of [
    r=>{r.cases[0].fills.find(f=>f.exit?.comment==='Margin call').exit.comment='Scheduled'},
    r=>{r.cases[1].outputs['Account drawdown'].values.pop()},
    r=>{r.cases[2].fills[0].pnl+=0.01},
    // A cent is invisible in this trade CSV. The original Pine outputs
    // independently catch it even if both trade lists have been altered.
    r=>{for(const c of r.cases.slice(2))c.fills[0].pnl+=0.01},
    r=>{r.cases[3].outputs['Previous fee'].values.pop()},
    r=>{delete r.cases[3].tradeAmounts},
  ]){
    const changed=structuredClone(report)
    mutate(changed)
    assert.equal(check(changed),false)
  }
})

test('v6 sorting constants retain the native order of equal values and missing values on the same stock bars',()=>{
  const r=JSON.parse(readFileSync(new URL('pine-taiwan-arrays.json',parityDirectory)))
  const check=()=>taiwanSortIndexEvidence(r,r.runtime_sha256)
  assert.equal(check(),true)
  assert.equal(taiwanSortIndexEvidence(r,'0'.repeat(64)),false)
  const row=r.cases.find(c=>c.id==='mutation-v6').sortIndices[0]
  const native=row.at(-1)
  row[row.length-1]=native.split(':').reverse().join(':')
  assert.equal(check(),false)
  row[row.length-1]=native
  row[6]++
  assert.equal(check(),false)
})

test('v6 annual shares require both original daily exports and every gap on the same stock bars',async()=>{
  const {taiwanAnnualShareEvidence}=await import('../scripts/pine-coverage.mjs')
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-annual-shares.json',parityDirectory)))
  const check=r=>taiwanAnnualShareEvidence(r,report.runtime_sha256)
  assert.equal(check(report),true)
  assert.equal(taiwanAnnualShareEvidence(report,'0'.repeat(64)),false)
  for(const change of [
    c=>c.prices.eligible.shift(),
    c=>{c.site.columns['AS GWC release'].missing=0},
    c=>{c.nativeChart.columns['AS HonHai FY'].replay='0'.repeat(64)},
    c=>{c.before.status='model'},
  ]){
    const changed=structuredClone(report)
    change(changed.cases.find(c=>c.source==='annual' && c.id==='repeat'))
    assert.equal(check(changed),false)
  }
})

test('share-profile evidence retains the four exact direct series and the native values for unresolved issuers',async()=>{
  const {taiwanProfileCapitalEvidence}=await import('../scripts/pine-coverage.mjs')
  const read=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=read('pine-taiwan-profile-capital.json'), legend=read('pine-taiwan-profile-capital-legend.json')
  const valid=(r,ui)=>taiwanProfileCapitalEvidence(r,ui,report.runtime_sha256,legend.renderer_sha256)
  assert.equal(valid(report,legend),true)
  for(const change of [
    r=>r.cases.find(c=>c.id==='direct-2330-repeat').chart.sameInput.pop(),
    r=>{r.cases.find(c=>c.id==='direct-6488').after.sameChart['QS fraction'].replay='0'.repeat(64)},
    r=>{r.cases.find(c=>c.id==='direct-2881').after.sameChart['QS total'].differences=0},
  ]){
    const changed=structuredClone(report)
    change(changed)
    assert.equal(valid(changed,legend),false)
  }
  const changed=structuredClone(legend)
  changed.cases.find(c=>c.id==='direct-5425').native[4]=null
  assert.equal(valid(report,changed),false)
})

test('reported share evidence distinguishes a strict missing series and the measured fractional residual',()=>{
  const read=()=>JSON.parse(readFileSync(new URL('pine-taiwan-common-shares.json',parityDirectory)))
  const report=read()
  assert.equal(taiwanCommonShareEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanCommonShareEvidence(report,'0'.repeat(64)),false)
  for(const mutate of [
    r=>{r.cutoff='2026-11-12'},
    r=>{r.cases.find(c=>c.lane==='after'&&c.id==='etf').outputs['Strict shares'].missing=0},
    r=>{r.cases.find(c=>c.lane==='after'&&c.id==='precision').outputs['GWC integer delta'].replay_sha256='0'.repeat(64)},
    r=>{r.cases.find(c=>c.lane==='after'&&c.id==='half-year').api_sha256=r.cases[0].api_sha256},
    r=>r.cases.pop(),
  ]){
    const changed=read()
    mutate(changed)
    assert.equal(taiwanCommonShareEvidence(changed,report.runtime_sha256),false)
  }
})

test('shareholder coverage requires source-matched issuers, sparse weekly bars, both charts and their displayed results',()=>{
  const read=name=>JSON.parse(readFileSync(new URL(name,parityDirectory)))
  const report=read('pine-taiwan-holder-profiles.json')
  const legend=read('pine-taiwan-holder-profiles-legend.json')
  const check=(r,u,hash=report.runtime_sha256,renderer=legend.renderer_sha256)=>taiwanShareholderEvidence(r,u,hash,renderer)
  assert.deepEqual(check(report,legend),{compared:1499,differences:342})
  assert.equal(check(report,legend,'0'.repeat(64)),undefined)
  assert.equal(check(report,legend,report.runtime_sha256,'0'.repeat(64)),undefined)
  for(const change of [
    (r,u,c)=>{c.outputs['HonHaiW holders'].replay_sha256='0'.repeat(64)},
    (r,u,c)=>{delete c.outputs['HonHaiW holders'].sameCandles},
    (r,u,c)=>{c.inputs.HonHaiW.gaps--},
    (r,u,c)=>{c.inputs.ETF.mismatches.push(c.inputs.ETF.mismatches[0])},
    (r,u,c)=>{c.inputs.ETF.mismatches.length=0},
    (r,u,c)=>{c.site_sha256=r.cases[0].site_sha256},
    (r,u,c)=>{c.outputs['Chart holders'].sameCandles.differences=0},
    (r,u)=>{u.cases.find(x=>x.chart==='TWSE_DLY:2330').values[7]=64891},
    r=>{r.cases=r.cases.filter(c=>c.lane!=='after'||c.chart!=='TPEX:5425')},
    r=>{r.records_sha256='0'.repeat(64)},
  ]){
    const r=structuredClone(report),u=structuredClone(legend)
    change(r,u,r.cases.find(c=>c.lane==='after'&&c.program==='shareholders'&&c.chart==='TWSE_DLY:2330'))
    assert.equal(check(r,u),undefined)
  }
})

test('Taiwan currency constants require matching native titles, replay points and original chart inputs',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-currency-codes.json',parityDirectory)))
  const check=(hash=report.runtime_sha256)=>taiwanCurrencyCodeEvidence(report,hash)
  assert.equal(check().size,56)
  assert.equal(check('0'.repeat(64)).size,0)
  report.outputs['CV TWD [TWD]'].replay_sha256=report.outputs['CV USD [USD]'].replay_sha256
  assert.equal(check().has('currency.TWD'),false)
  report.seriesTitles.push('CV USD [USD]')
  assert.equal(check().size,54)
  assert.ok(check().has('currency.NONE'))
  report.inputs.site_sha256='0'.repeat(64)
  assert.equal(check().size,0)
})

test('balance ratio evidence distinguishes verified amounts from all-missing and unavailable fiscal history',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-balance-ratios.json',parityDirectory)))
  const fields=taiwanBalanceRatioEvidence(report,report.runtime_sha256)
  assert.equal(fields.size,9)
  for(const field of ['CURRENT_RATIO','QUICK_RATIO','EQUITY_TO_ASSET']){
    for(const period of ['FQ','FY'])assert.deepEqual(fields.get(field+'/'+period),{values:['2330','2317','6488'],missing:['0050']})
    assert.deepEqual(fields.get(field+'/FH'),{values:[],missing:['2330','0050']})
  }
  assert.equal(taiwanBalanceRatioEvidence(report,'0'.repeat(64)).size,0)
  report.dailyFields.find(r=>r.status==='pending').status='matched-values'
  assert.equal(taiwanBalanceRatioEvidence(report,report.runtime_sha256).size,0)
})
test('v6 profit margins distinguish verified values, missing half-years and invalid requests',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-profit-margins.json',parityDirectory)))
  const check=r=>taiwanProfitMarginEvidence(r,report.runtime_sha256)
  const fields=check(report)
  assert.equal(fields.size,11)
  assert.deepEqual(fields.get('GROSS_MARGIN/FQ'),{values:['2330','6488'],missing:['0050']})
  assert.deepEqual(fields.get('NET_MARGIN/TTM'),{values:['2330','2317','6488'],missing:['0050']})
  for(const id of ['GROSS_MARGIN','OPERATING_MARGIN','NET_MARGIN'])
    assert.deepEqual(fields.get(id+'/FH'),{values:[],missing:['2330','0050']})
  assert.equal(fields.has('OPERATING_MARGIN/TTM'),false)
  assert.equal(report.totals.diagnosticsMatched,4)
  for(const [id,count] of [['matrix-2330-1D',16800],['precision-2330-1D',3600],['precision-6488-1D',3600]]){
    const row=report.cases.find(c=>c.id===id)
    assert.equal(row.priceInputs.eligible.length,300)
    assert.equal(row.site.compared,count)
    assert.equal(row.site.differences,0)
  }
  assert.ok(report.totals.samePrices.differences>0)
  const packed=readFileSync(new URL('../testdata/pine-site-taiwan-profit-margins-20261128-before-replay.json.gz',parityDirectory))
  assert.equal(createHash('sha256').update(packed).digest('hex'),'cd1e26a11c810e889131452d52fa92c0d4a5157738c8ca46204a427f8d1c0eb4')
  const before=JSON.parse(gunzipSync(packed))
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+report.fixture,parityDirectory)))
  const {priorBackendManifest,supportingSources,...currentInputs}=fixture
  const archived=readFileSync(new URL('../testdata/'+priorBackendManifest.file,parityDirectory))
  const digest=value=>createHash('sha256').update(value).digest('hex')
  assert.equal(digest(archived),priorBackendManifest.sha256)
  const historical=gunzipSync(archived)
  assert.equal(digest(historical),before.fixture_sha256)
  assert.equal(priorBackendManifest.manifest_sha256,before.fixture_sha256)
  const {supportingSources:previousSources,...originalInputs}=JSON.parse(historical)
  assert.deepEqual(originalInputs,currentInputs)
  assert.deepEqual(supportingSources.map(s=>s.file),previousSources.map(s=>s.file))
  assert.equal(before.totals.diagnosticsMatched,0)
  assert.equal(before.totals.site.models,2)
  assert.equal(check(before).size,0)
  assert.equal(taiwanProfitMarginEvidence(report,'0'.repeat(64)).size,0)
  report.dailyFields.find(f=>f.status==='pending').status='matched-values'
  assert.equal(check(report).size,0)
})

test('v6 Taiwan cost evidence separates fiscal periods, carried history, missing values and precision differences',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-revenue-costs.json',parityDirectory)))
  const fields=taiwanRevenueCostEvidence(report,report.runtime_sha256)
  for(const period of ['FQ','FY'])assert.deepEqual(fields.get('COST_OF_GOODS/'+period),{values:['2317','2330','6488'],missing:['0050']})
  assert.deepEqual(fields.get('COST_OF_GOODS/FH'),{values:[],missing:['2330','0050']})
  assert.deepEqual(fields.get('COST_OF_GOODS/TTM'),{values:['2330','6488'],missing:['0050']})
  assert.equal(fields.size,4)
  const costs=report.cases.find(c=>c.id==='costs-2330-1D-300')
  assert.equal(costs.priceInputs.eligible.length,300)
  assert.equal(costs.site.compared,9600)
  assert.equal(costs.site.differences,0)
  const longer=report.cases.find(c=>c.id==='costs-2330-1D-600')
  assert.equal(longer.priceInputs.siteBars,600)
  assert.equal(longer.priceInputs.eligible.length,300)
  assert.equal(longer.site.differences,0)
  const peer=report.dailyFields.find(r=>r.ticker==='TWSE:2317'&&r.period==='TTM')
  assert.equal(peer.differences,0)
  assert.equal(peer.componentDifferences,163)
  assert.equal(peer.status,'pending')
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+report.fixture,parityDirectory)))
  const repeats=fixture.captures.filter(c=>c.priorExport)
  assert.equal(repeats.length,2)
  for(const c of repeats){
    assert.equal(c.csv_sha256,c.priorExport.csv_sha256)
    assert.equal(c.priorByteIdentical,true)
  }
  const packed=readFileSync(new URL('../testdata/pine-site-taiwan-revenue-costs-20261128-before-replay.json.gz',parityDirectory))
  assert.equal(createHash('sha256').update(packed).digest('hex'),'d7674523242f6782ca1f23ff6a9866ff9298e29f1a6672794573fde0597ee70d')
  const before=JSON.parse(gunzipSync(packed))
  assert.equal(before.fixture_sha256,report.fixture_sha256)
  assert.deepEqual(before.api,fixture.api.before)
  assert.equal(before.cases.find(c=>c.id===costs.id).site.differences,2117)
  assert.equal(before.totals.samePrices.differences,37798)
  assert.equal(report.totals.samePrices.differences,27179)
  assert.equal(taiwanRevenueCostEvidence(report,'0'.repeat(64)).size,0)
  assert.equal(taiwanRevenueCostEvidence(before,report.runtime_sha256).size,0)
  costs.site.columns['COST_OF_GOODS FQ on'].replay_sha256='0'.repeat(64)
  assert.equal(taiwanRevenueCostEvidence(report,report.runtime_sha256).size,0)
})

test('v6 financial precision is verified only on recorded chart inputs',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-taiwan-financial-precision.json',parityDirectory)))
  const before=JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-site-taiwan-financial-precision-20261128-before.json.gz',import.meta.url))))
  assert.equal(taiwanFinancialPrecisionEvidence(report,report.runtime_sha256),true)
  assert.equal(taiwanFinancialPrecisionEvidence(report,before.runtime_sha256),false)
  const fixture=JSON.parse(readFileSync(new URL('../testdata/'+report.fixture,parityDirectory)))
  const ref=fixture.priorBackendManifest
  const compressed=readFileSync(new URL('../testdata/'+ref.file,parityDirectory))
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
  assert.equal(digest(compressed),ref.sha256)
  const prior=gunzipSync(compressed)
  assert.equal(digest(prior),before.fixture_sha256)
  assert.equal(ref.manifest_sha256,before.fixture_sha256)
  const {supportingSources:oldSources,...originalInputs}=JSON.parse(prior)
  const {supportingSources:newSources,priorBackendManifest,...currentInputs}=fixture
  assert.deepEqual(currentInputs,originalInputs)
  assert.deepEqual(newSources.map(s=>s.file),oldSources.map(s=>s.file))
  assert.deepEqual(newSources.filter(s=>s.file!=='internal/httpapi/pine_events.go'),
    oldSources.filter(s=>s.file!=='internal/httpapi/pine_events.go'))
  assert.notEqual(before.financialAPI.sha256,report.financialAPI.sha256)
  assert.deepEqual(report.totals.sameInputs,{models:87,compared:55946,differences:0})
  assert.equal(report.totals.native.differences,0)
  assert.equal(before.totals.sameInputs.differences,9211)
  assert.equal(before.totals.native.differences,29435)
  assert.equal(report.cases.find(c=>c.id==='2330-1-1440').priceInputs.eligible,0)
  assert.ok(report.totals.site.differences>0)
  report.cases.find(c=>c.id==='2330-1W-13').site.columns.Current.replay_sha256='0'.repeat(64)
  assert.equal(taiwanFinancialPrecisionEvidence(report,report.runtime_sha256),false)
})

test('v6 stock dataset signatures can be verified independently of older versions and macroeconomic series',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  report.results=report.results.filter(r=>r.version===6&&!r.category.includes('經濟'))
  const check=()=>assertTaiwanV6DatasetSyntax(report,report.runtime_sha256)
  assert.ok(check().has(JSON.stringify(['財報欄位與期間','TOTAL_REVENUE/FQ'])))
  const index=report.results.findIndex(r=>r.category==='財報欄位與期間'&&r.name==='TOTAL_REVENUE/FQ')
  const [revenue]=report.results.splice(index,1)
  assert.throws(check,/缺少/)
  report.results.push(revenue,revenue)
  assert.throws(check,/重複/)
  report.results.pop()
  revenue.matched=9
  assert.throws(check,/差異/)
})

test('archived Taiwan stock coverage retains per-version evidence and local stock datasets',()=>{
  const rows=coverageRows(undefined,{taiwanStocks:true,allVersions:true})
  for(const name of ['financial()','TOTAL_REVENUE/FQ','BASIC_SHARES_OUTSTANDING/FY','GROSS_MARGIN/TTM','RESEARCH_AND_DEV/FQ'])
    assert.ok(rows.some(row=>row.name===name),name)
  for(const name of ['NAV/D','REVENUE_PER_EMPLOYEE/FQ','TOTAL_ASSETS/TTM'])
    assert.ok(rows.every(row=>row.name!==name),name)
  assert.ok(rows.some(row=>row.version===6 && row.name==='request.security'))
  assert.ok(rows.some(row=>row.version===6 && row.name==='request.financial'))
  const arrowRows=rows.filter(row=>row.evidence.includes('pine-taiwan-price-arrows.json'))
  const trades=rows.filter(row=>row.evidence.includes('pine-taiwan-trade-records.json'))
  const tradeValues=rows.filter(row=>row.evidence.includes('pine-taiwan-trade-values.json'))
  const unavailable=['strategy.closedtrades.exit_price','strategy.opentrades.entry_price','strategy.opentrades.entry_time']
  for(const version of [1,2,3,4]){
    assert.deepEqual(tradeValues.filter(r=>r.version===version&&r.kind==='此版本未宣告'&&r.status==='已通過官方對照')
      .map(r=>r.name).sort(),unavailable)
    assert.ok(rows.some(r=>r.version===version&&r.name==='strategy.opentrades.profit'&&
      r.kind==='此版本未宣告'&&r.status.includes('待同版原生診斷')))
  }
  for(const version of [5,6]){
    for(const name of ['strategy.opentrades.capital_held','strategy.opentrades.commission','strategy.closedtrades.max_drawdown_percent'])
      assert.ok(tradeValues.some(r=>r.version===version&&r.name===name&&r.status.includes('盤中重算仍待核對')))
  }
  assert.deepEqual(trades.filter(row=>row.version<=4).map(row=>[row.version,row.name,row.kind,row.status]),
    [1,2,3,4].map(v=>[v,'strategy.closedtrades.exit_comment','此版本未宣告','已通過官方對照']))
  for(const version of [5,6]){
    const fields=trades.filter(row=>row.version===version&&row.name.includes('trades.'))
    assert.equal(fields.length,9)
    assert.ok(fields.every(row=>row.status.includes('盤中重算仍待對照')))
    for(const name of ['strategy.entry','strategy.order','strategy.exit','strategy.close','strategy.close_all'])
      assert.ok(trades.some(row=>row.version===version&&row.name===name))
  }
  assert.deepEqual(arrowRows.map(row=>[row.version,row.name]),[1,2,3,4,5,6].map(v=>[v,'plotarrow']))
  assert.ok(arrowRows.every(row=>row.status.includes('像素高度')&&row.status!=='已通過官方對照'))
  const filings=rows.filter(row=>row.evidence.includes('pine-tsmc-filing-shares.json'))
  assert.deepEqual(filings.filter(row=>row.status==='已通過官方對照').map(row=>[row.version,row.kind,row.name]),
    [1,2,3].map(v=>[v,'此版本未宣告','financial']))
  for(const version of [4,5,6]){
    assert.ok(filings.some(row=>row.version===version&&row.name===(version===4?'financial':'request.financial')&&
      row.status!=='已通過官方對照'))
    const field=version===4?'financial()':'DILUTED_SHARES_OUTSTANDING/FQ'
    assert.ok(filings.some(row=>row.version===version&&row.name===field&&row.status.includes('2026-11-27')&&
      !row.status.includes('單季來源差異待驗收')))
  }
  const secondsRows=rows.filter(row=>row.evidence.includes('pine-taiwan-timeframe-seconds.json'))
  assert.deepEqual(secondsRows.map(row=>[row.version,row.name]).sort(),[
    [5,'timeframe.from_seconds'],[5,'timeframe.in_seconds'],[6,'timeframe.from_seconds'],[6,'timeframe.in_seconds'],
  ])
  const argumentsRows=rows.filter(row=>row.evidence.includes('pine-taiwan-timeframe-arguments.json'))
  const mainPeriods=rows.filter(row=>row.name==='timeframe.main_period')
  assert.deepEqual(mainPeriods.map(row=>row.version),[1,2,3,4,5,6])
  assert.ok(mainPeriods.every(row=>row.evidence.includes('pine-taiwan-declared-main-period.json')))
  assert.ok(mainPeriods.slice(0,5).every(row=>row.kind==='此版本未宣告'&&row.status==='已通過官方對照'))
  const mainTickers=rows.filter(row=>row.name==='syminfo.main_tickerid')
  assert.deepEqual(mainTickers.map(row=>row.version),[1,2,3,4,5,6])
  assert.ok(mainTickers.every(row=>row.evidence.includes('pine-taiwan-nested-ticker.json')))
  assert.ok(mainTickers.slice(0,5).every(row=>row.kind==='此版本未宣告'&&row.status==='已通過官方對照'))
  assert.deepEqual(rows.filter(row=>row.evidence.includes('pine-taiwan-legacy-calendar-deltas.json')).map(row=>[row.version,row.name]).sort(),
    [1,2,3,4].flatMap(v=>['change','security','time'].map(name=>[v,name])))
  assert.deepEqual(rows.filter(row=>row.evidence.includes('pine-taiwan-calendar-transitions.json')).map(row=>[row.version,row.name]).sort(),
    [5,6].flatMap(v=>['request.security','timeframe.change'].map(name=>[v,name])))
  assert.deepEqual(argumentsRows.map(row=>[row.version,row.name]).sort(),[5,6].flatMap(v=>
    ['runtime.error','timeframe.from_seconds','timeframe.in_seconds'].map(name=>[v,name])))
  assert.deepEqual(rows.filter(r=>r.evidence.includes('pine-taiwan-chart-types.json')).map(r=>[r.version,r.name]).sort(),
    [5,6].flatMap(v=>['heikinashi','kagi','linebreak','pnf','range','renko','standard'].map(s=>[v,'chart.is_'+s])))
  assert.deepEqual(rows.filter(row=>row.evidence.includes('pine-taiwan-issuer-profiles.json')).map(row=>[row.version,row.name]).sort(),
    ['currency','description','industry','isin','sector','tickerid'].map(field=>[6,'syminfo.'+field]))
  const volumeEvidence=row=>row.name==='format.volume'&&row.evidence.includes('pine-taiwan-volume-format-legend.json')
  const plotStyles=rows.filter(row=>row.evidence.includes('pine-taiwan-plot-styles.json'))
  const paths=rows.filter(row=>row.evidence.includes('pine-taiwan-candle-paths.json'))
  assert.deepEqual(paths.filter(row=>row.name==='plot').map(row=>row.version),[1,2,3,4,5,6])
  assert.deepEqual(paths.filter(row=>row.name.endsWith('stepline_diamond')).map(row=>row.version),[5,6])
  assert.ok(paths.every(row=>row.kind!=='此版本未宣告'&&!row.name.includes('area')))
  assert.deepEqual(plotStyles.filter(row=>row.name==='plot').map(row=>row.version),[1,2,3,4,5,6])
  assert.deepEqual(plotStyles.filter(row=>row.kind==='Constants'&&row.name.endsWith('stepline_diamond')).map(row=>row.version),[5,6])
  assert.deepEqual(plotStyles.filter(row=>row.kind==='此版本未宣告').map(row=>[row.version,row.name,row.status]),
    [[2,'stepline','已通過官方對照'],[4,'plot.style_stepline_diamond','已通過官方對照']])
  const trixRows=rows.filter(row=>row.evidence.includes('pine-taiwan-trix.json'))
  for(const version of [1,2,3,4,5,6]){
    const selected=trixRows.filter(row=>row.version===version)
    const lookup=selected.filter(row=>row.kind==='此版本未宣告')
    assert.deepEqual(lookup.map(row=>[row.name,row.status]),[[version<=4?'trix':'ta.trix','已通過官方對照']])
    assert.deepEqual(selected.filter(row=>row.kind!=='此版本未宣告').map(row=>row.name).sort(),
      version<=4?['change','cross','ema','log']:['math.log','ta.change','ta.cross','ta.ema'])
  }
  const volumeRows=rows.filter(volumeEvidence)
  assert.deepEqual(volumeRows.map(row=>row.version),[4,5,6])
  assert.ok(volumeRows.every(row=>row.evidence.includes('pine-taiwan-quote-strings.json') &&
    row.evidence.includes('pine-taiwan-format-constants.json')))
  for (const version of [4,5,6]) {
    const quoteRows=rows.filter(row=>row.version===version && row.evidence.includes('pine-taiwan-quote-strings.json'))
    assert.deepEqual(quoteRows.map(row=>row.name).sort(),[
      'format.inherit','format.mintick','format.percent','format.price','format.volume',version===4?'tostring':'str.tostring',
    ])
  }
  const wrongRenderer=coverageRows(undefined,{taiwanStocks:true,allVersions:true,rendererHash:'0'.repeat(64)})
  assert.ok(!wrongRenderer.some(volumeEvidence))
  assert.ok(!wrongRenderer.some(row=>row.evidence.includes('pine-taiwan-candle-paths.json')))
  const crossRows=rows.filter(row=>row.evidence.includes('pine-taiwan-cross-ranges.json'))
  for(const version of [1,2,3,4,5,6]){
    const functions=crossRows.filter(row=>row.version===version)
    const prefix=version>=5?'ta.':''
    const expected=['cross','crossover','crossunder','sma',...(version>=4?['range']:[])].map(fn=>prefix+fn)
    if(version>=4)expected.push(version===4?'security':'request.security')
    assert.deepEqual(functions.map(row=>row.name).sort(),expected.sort())
    assert.ok(functions.every(row=>row.kind===(version<=2?'內建':'Functions')))
  }
  const sessionRows=rows.filter(row=>row.evidence.includes('pine-taiwan-session-flags.json'))
  const hourGridRows=rows.filter(row=>row.evidence.includes('pine-taiwan-hour-grid.json'))
  const assignmentRows=rows.filter(row=>row.evidence.includes('pine-taiwan-assignments.json'))
  const typedAssignmentRows=rows.filter(row=>row.evidence.includes('pine-taiwan-typed-assignments.json'))
  const accountRows=rows.filter(row=>row.evidence.includes('pine-taiwan-strategy-account.json'))
  const feeRows=rows.filter(row=>row.evidence.includes('pine-taiwan-strategy-fees.json'))
  const sizingRows=rows.filter(row=>row.evidence.includes('pine-taiwan-strategy-sizing.json'))
  for(const version of [1,2,3,4,5,6]){
    const markers=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-signal-markers.json'))
    const selectors=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-field-selectors.json'))
    const weeklyModes=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-weekly-merge-inputs.json'))
    const priceMath=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-price-math.json'))
    const strategyConstants=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-strategy-constants.json'))
    assert.deepEqual(strategyConstants.map(row=>row.name).sort(),[
      'strategy.commission.cash_per_contract','strategy.commission.cash_per_order','strategy.commission.percent',
      'strategy.direction.all','strategy.direction.long','strategy.direction.short','strategy.oca.cancel','strategy.oca.none','strategy.oca.reduce',
    ])
    assert.ok(strategyConstants.every(row=>row.status==='已通過官方對照'))
    const mixed=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-mixed-oca.json'))
    assert.deepEqual(mixed.map(row=>row.name).sort(),['strategy.close_all','strategy.oca.cancel','strategy.oca.none','strategy.oca.reduce','strategy.order'])
    assert.deepEqual(priceMath.map(row=>row.name).sort(),['abs','avg','ceil','floor','max','min','round','sign'].map(n=>version>=5?'math.'+n:n))
    assert.ok(priceMath.every(row=>row.status.includes('正負價差、缺值及多空條件')))
    if(version===3||version===4){
      assert.deepEqual(weeklyModes.filter(row=>row.status==='已通過官方對照').map(row=>row.name).sort(),
        ['barmerge.gaps_off','barmerge.gaps_on','barmerge.lookahead_off','barmerge.lookahead_on'])
      assert.ok(weeklyModes.some(row=>row.name==='security'&&row.status!=='已通過官方對照'&&row.status.includes('拒編結果')))
      assert.ok(weeklyModes.some(row=>row.name==='input'&&row.status.includes('布林預設值')))
    }else assert.deepEqual(weeklyModes,[])
    const expectedSelectors=version<3?[]:['session.regular','session.extended','adjustment.none','adjustment.splits','adjustment.dividends']
    if(version>=4)expectedSelectors.push('dividends.gross','dividends.net','earnings.actual','earnings.estimate','splits.numerator','splits.denominator')
    if(version>=5)expectedSelectors.push('earnings.standardized')
    assert.deepEqual(selectors.map(row=>row.name).sort(),expectedSelectors.sort())
    assert.ok(selectors.every(row=>row.kind==='Constants'&&row.status==='已通過官方對照'))
    assert.deepEqual(markers.filter(r=>r.status==='已通過官方對照').map(r=>r.name).sort(),[
      ...['absolute','abovebar','belowbar','bottom','top'].map(s=>'location.'+s),
      ...['arrowdown','arrowup','circle','cross','diamond','flag','labeldown','labelup','square','triangledown','triangleup','xcross'].map(s=>'shape.'+s),
    ].sort())
    assert.ok(markers.some(r=>r.name==='plotshape'&&r.status.includes('十二種樣式')))
    const glyph=markers.find(r=>r.name==='plotshape')
    assert.equal(glyph.evidence.includes('pine-taiwan-marker-glyphs.json'),version===4||version===6)
    if(version===6)assert.match(glyph.status,/箭頭輪廓樣本逐列相符 \d+ \/ \d+/)
    const stockSizes=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-stock-sizes.json'))
    const drawings=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-drawing-constants.json'))
    assert.equal(drawings.length,version<4?0:version===4?40:41)
    assert.ok(drawings.every(row=>row.kind==='Constants'&&row.status==='已通過官方對照'))
    assert.equal(drawings.some(row=>row.name==='label.style_text_outline'),version>=5)
    assert.deepEqual(stockSizes.filter(row=>row.status==='已通過官方對照').map(row=>row.name).sort(),
      ['size.auto','size.huge','size.large','size.normal','size.small','size.tiny'])
    if(version===6)assert.match(glyph.status,/124 \/ 124，邊緣覆蓋量 47376 個像素有 0 個差異/)
    const momentum=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-window-momentum.json'))
    const kd=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-stochastic.json'))
    const benchmark=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-weekly-benchmark.json'))
    assert.deepEqual(benchmark.map(row=>row.name).sort(),version>=5?['request.security','ta.sma']:['security','sma'])
    const weekly=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-twenty-week.json'))
    assert.deepEqual(weekly.map(row=>row.name).sort(),version>=5?
      ['request.security','ta.sma','ta.vwma','ta.wma']:['security','sma','vwma','wma'])
    const volumes=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-etf-volume.json'))
    assert.deepEqual(volumes.map(row=>row.name).sort(),[version>=5?'request.security':'security','volume'])
    assert.deepEqual(kd.map(r=>r.name).sort(),['crossover','crossunder','sma','stoch'].map(name=>(version>=5?'ta.':'')+name))
    assert.deepEqual(momentum.map(row=>row.name).sort(),version<=4?['cmo','cog']:['ta.cmo','ta.cog'])
    if(version<=3)assert.ok(momentum.some(row=>row.name==='cmo'&&row.kind==='此版本未宣告'&&row.status==='已通過官方對照'))
    const positions=rows.filter(row=>row.version===version&&row.evidence.includes('pine-taiwan-strategy-positions.json'))
    assert.deepEqual(positions.map(row=>row.name).sort(),['strategy.max_contracts_held_all',
      'strategy.max_contracts_held_long','strategy.max_contracts_held_short','strategy.position_entry_name'])
    const entryName=positions.find(row=>row.name==='strategy.position_entry_name')
    assert.ok(entryName.status.includes(version<=3?'歷史索引的編譯診斷':'前棒的進場名稱'))
    const sizing=sizingRows.filter(row=>row.version===version)
    const sampleNames=['strategy.default_entry_qty','strategy.entry','strategy.order','strategy.position_size']
    assert.ok(sampleNames.every(name=>sizing.some(row=>row.name===name)))
    const constants=sizing.filter(row=>!sampleNames.includes(row.name))
    assert.deepEqual(constants.map(row=>row.name).sort(),['strategy.cash','strategy.commission.cash_per_contract',
      'strategy.commission.cash_per_order','strategy.commission.percent','strategy.fixed','strategy.percent_of_equity'])
    assert.ok(constants.filter(row=>!row.name.startsWith('strategy.commission.')).every(row=>row.status==='已通過官方對照'))
    for(const fee of constants.filter(row=>row.name.startsWith('strategy.commission.')))
      assert.ok(fee.status==='已通過官方對照'||fee.status.includes('已核對手續費常數的字串值'))
    const helper=sizing.find(row=>row.name==='strategy.default_entry_qty')
    assert.equal(helper.kind,version<=4?'此版本未宣告':'Functions')
    assert.equal(helper.status==='已通過官方對照',version<=4)
    const feeNames=feeRows.filter(row=>row.version===version).map(row=>row.name)
    assert.deepEqual(feeNames.sort(),['strategy.commission.cash_per_contract','strategy.commission.cash_per_order',
      'strategy.commission.percent','strategy.equity','strategy.eventrades','strategy.grossloss','strategy.losstrades',
      'strategy.netprofit','strategy.openprofit','strategy.wintrades'])
    const sample=accountRows.filter(row=>row.version===version)
    assert.equal(sample.length,23)
    const unavailable=sample.filter(row=>row.kind==='此版本未宣告')
    assert.equal(unavailable.length,version<=4?10:0)
    assert.ok(unavailable.every(row=>row.status==='已通過官方對照'))
    assert.ok(sample.some(row=>row.name==='strategy.equity'&&row.kind!=='此版本未宣告'))
    assert.equal(sample.find(row=>row.name==='strategy.avg_trade')?.kind,version<=4?'此版本未宣告':'Variables')
  }
  assert.equal(typedAssignmentRows.length,18)
  for(const version of [1,2,3])assert.deepEqual(typedAssignmentRows.filter(r=>r.version===version).map(r=>r.name),['運算子與優先序'])
  for(const version of [4,5,6]){
    const names=typedAssignmentRows.filter(row=>row.version===version).map(row=>row.kind+' '+row.name)
    assert.deepEqual(names.sort(),['Functions na','Operators +','Operators +=','Operators /=','Operators =='])
  }
  assert.equal(assignmentRows.length,18)
  for(const version of [1,2,3]){
    assert.deepEqual(assignmentRows.filter(row=>row.version===version).map(row=>[row.kind,row.name]),[['執行語意','運算子與優先序']])
  }
  for(const version of [4,5,6]){
    const sample=assignmentRows.filter(row=>row.version===version)
    assert.deepEqual(sample.map(row=>row.name).sort(),['+=','-=','*=','/=','%='].sort())
    assert.ok(sample.every(row=>row.kind==='Operators'&&row.status!=='已通過官方對照'))
  }
  for(const version of [1,2,3,4,5,6]){
    const names=['syminfo.mintick',version<=4?'security':'request.security']
    if(version>=3)names.push('syminfo.pointvalue')
    if(version===4)names.push('round_to_mintick')
    if(version>=5)names.push('syminfo.minmove','syminfo.pricescale','math.round_to_mintick','str.tostring','format.mintick')
    if(version===6)names.push('syminfo.mincontract')
    assert.deepEqual(hourGridRows.filter(row=>row.version===version).map(row=>row.name).sort(),names.sort())
  }
  assert.equal(sessionRows.length,19)
  for(const version of [4,5,6]){
    const expected=['session.ismarket','session.ispremarket','session.ispostmarket']
    if(version>=5)expected.push('session.isfirstbar','session.isfirstbar_regular','session.islastbar','session.islastbar_regular')
    const covered=sessionRows.filter(row=>row.version===version)
    assert.deepEqual(covered.filter(row=>row.kind==='Variables').map(row=>row.name).sort(),expected.sort())
    assert.deepEqual(covered.filter(row=>row.kind==='Functions').map(row=>row.name),version>=5?['request.security_lower_tf']:[])
  }
  const panelRows=rows.filter(row=>row.evidence.includes('pine-taiwan-panel-constants.json'))
  const constants=panelRows.filter(row=>row.kind==='Constants'||row.kind==='內建')
  for(const version of [1,2,3,4,5,6]){
    const names=constants.filter(row=>row.version===version&&row.status==='已通過官方對照').map(row=>row.name)
    assert.equal(names.filter(name=>name.startsWith('size.')).length,6)
    assert.equal(names.filter(name=>name.startsWith('position.')).length,version>=4?9:0)
  }
  assert.ok(rows.every(row=>row.name!=='request.economic' && !row.kind.includes('經濟')))
  assert.ok(rows.every(row=>!row.evidence.includes('nativeEconomic')))
  const weeklyRequests=rows.filter(row=>row.name===(row.version<5?'security':'request.security'))
  assert.deepEqual(weeklyRequests.map(row=>row.version),[1,2,3,4,5,6])
  assert.ok(weeklyRequests.every(row=>row.evidence.includes('pine-taiwan-weekly-monthly.json')))
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  delete report.nativeEconomic
  assert.throws(()=>assertParityReport('dataset-syntax',report,report.runtime_sha256),/經濟資料/)
  assert.doesNotThrow(()=>assertParityReport('dataset-syntax',report,report.runtime_sha256,{taiwanStocks:true}))
  delete report.nativeCompanyEvents
  assert.throws(()=>assertParityReport('dataset-syntax',report,report.runtime_sha256,{taiwanStocks:true}),/股利、分割/)
})

test('Taiwan synthetic release checks Taiwan results and retains Taiwan differences',()=>{
  const {nativeSyntheticCharts:grids}=JSON.parse(readFileSync(new URL('pine-series-parity.json',parityDirectory),'utf8'))
  assert.throws(()=>assertTaiwanSyntheticResults(grids),/台股 Renko 格距/)
  const renko=grids.renkoModes.captures.find(c=>c.id==='taiwan-v6')
  for(const width of renko.widths.confirmedATR)width.boxMatched=true
  assert.throws(()=>assertTaiwanSyntheticResults(grids),/台股百分比格距/)
  for(const capture of grids.priceSizes.pairs.filter(c=>c.symbol.startsWith('TWSE_DLY:'))){
    for(const group of [capture.history,capture.forming])for(const series of Object.values(group))series.differences=0
  }
  assert.doesNotThrow(()=>assertTaiwanSyntheticResults(grids))
  const tw=grids.captures.find(c=>c.id==='taiwan-v4')
  tw.differences=1
  assert.throws(()=>assertTaiwanSyntheticResults(grids),/台股合成行情/)
})

test('a release color requires the pinned source, both RGBA observations and the exact runtime',()=>{
  const report={runtime_sha256:'1'.repeat(64),captures:[{
    script:'v6/golden/harness_v6_language.pine',reference:'v6/golden/harness_v6_language.BTCUSDT.1.log',
    source_sha256:'4c1742b9f9ee045b6ef862a6b5b8782769b954def167017b73c3260337f21f5a',
    reference_sha256:'2616cde89f50e9a13373d896bd0dfcda3704e6ae289014b1b9f805e618b8e6f1',
    bars:2500,loggedBars:2500,headerExact:true,status:'model',
    colors:{red:{rgb:{value:0xf23645,compared:2500,differences:0},transparency:{value:0,compared:2500,differences:0}}},
  }]}
  const check=hash=>colorEvidence(report,6,'Constants','color.red',hash)
  assert.equal(check(report.runtime_sha256)[0],'已通過官方對照')
  assert.equal(check('2'.repeat(64)),undefined)
  report.captures[0].colors.red.transparency.differences++
  assert.ok(check(report.runtime_sha256)[0].includes('透明度待逐項對照'))
  report.captures[0].reference_sha256='3'.repeat(64)
  assert.equal(check(report.runtime_sha256),undefined)
})

test('documented opacity retains an open compatibility item until the original script logs transparency',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-language-parity.json',parityDirectory),'utf8'))
  const check=version=>colorEvidence(report,version,'Constants','color.blue',report.runtime_sha256)
  for(const version of [5,6])assert.match(check(version)?.[0],/透明度待 TradingView 同版紀錄/)
  const v5=report.captures[0]
  v5.palette.checks.blue.hex='2196F3'
  assert.match(check(5)?.[0],/透明度/)
  v5.palette.checks.blue.hex='2962FF'
  v5.colors.blue.rgb.differences++
  assert.equal(check(5),undefined)
})

test('a sort order needs both the original column and the same-bars explicit constant replay',()=>{
  const r=JSON.parse(readFileSync(new URL('pine-language-parity.json',parityDirectory),'utf8'))
  const check=(v,name)=>sortOrderEvidence(r,v,'Constants','order.'+name,r.runtime_sha256)
  for(const v of [5,6])for(const name of ['ascending','descending'])assert.equal(check(v,name)?.[0],'已通過官方對照')
  r.captures[0].sortOrder.checks.ascending.field='sort_desc'
  assert.equal(check(5,'ascending'),undefined)
  r.captures[1].checks.sf_by_index_desc.differences++
  assert.equal(check(6,'descending'),undefined)
})

test('xloc needs both original coordinate logs and the chart model using the matching coordinate type',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-language-parity.json',parityDirectory),'utf8'))
  const check=(version,name,hash=report.runtime_sha256)=>drawingCoordinateEvidence(report,version,'Constants','xloc.'+name,hash)
  assert.equal(check(5,'bar_time'),undefined)
  assert.equal(check(5,'bar_index')?.[0],'已通過官方對照')
  assert.equal(check(6,'bar_index')?.[0],'已通過官方對照')
  assert.equal(check(6,'bar_time')?.[0],'已通過官方對照')
  assert.equal(check(6,'bar_time','0'.repeat(64)),undefined)
  report.captures[0].checks.set_xloc_x1.compared--
  assert.equal(check(5,'bar_index'),undefined)
  report.captures[1].drawingXLoc.bar_time.xloc='bar_index'
  assert.equal(check(6,'bar_time'),undefined)
})

test('a registered country or stock source does not certify any official parity',()=>{
  const rows=dataCoverageRows([
    {function_name:'economic',symbol:'TW',field:'GDP',period:'',unit:'TWD',source:'fixture/TW-GDP'},
    {function_name:'financial',symbol:'TWSE:2330',field:'TOTAL_REVENUE',period:'TTM',unit:'TWD',source:'fixture/2330-TTM'},
  ]).filter(row=>row.version===6&&row.kind.startsWith('已登錄'))
  assert.deepEqual(rows.map(row=>row.name),['TW/GDP','TWSE:2330/TOTAL_REVENUE/TTM'])
  assert.ok(rows.every(row=>row.status.includes('待官方對照')&&row.evidence.includes('fixture/')))
})

test('a literal needs the correct switch branch in the pinned v6 capture',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-language-parity.json',parityDirectory),'utf8'))
  const check=(version,name)=>booleanEvidence(report,version,'Constants',name,report.runtime_sha256)
  assert.equal(check(6,'true')[0],'已通過官方對照')
  assert.equal(check(6,'false')[0],'已通過官方對照')
  assert.equal(check(5,'true'),undefined)
  report.captures.find(c=>c.booleans).booleans.false.compared--
  assert.equal(check(6,'false'),undefined)
})

test('security parity requires the recorded input revisions and the terminal live bar',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  report.captures[0].summaryExact=false
  assert.throws(check,/即時棒/)
  report.captures[0].summaryExact=true
  report.revisions[0].capture=report.revisions[0].exchange
  assert.throws(check,/輸入/)
})

test('security parity requires the three original request feeds and both v6 limits',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const v5=report.requestCounts.v5, extended=report.requestCounts.v6.extended
  const weekly=v5.reads.pop()
  assert.throws(check,/重複請求/)
  v5.reads.push(weekly)
  extended.results[1].reads.push(['bars','BINANCE:BTCUSDT','65'])
  assert.throws(check,/請求上限/)
})

test('dynamic request evidence requires compile-time rejection and all confirmed library prices',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const requests=report.dynamicRequests
  requests.invalid[0].reads.push(['bars','OANDA:EURUSD','5'])
  assert.throws(check,/動態請求作用域/)
  requests.invalid[0].reads.pop()
  requests.library.runs[1].checks.close.values--
  assert.throws(check,/函式庫週 K/)
})

test('same-chart request evidence requires collection snapshots and every realtime frame',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const state=report.requestedState
  const collection=state.runs.find(run=>run.name==='collection-snapshots').checks.previous
  collection.differences++
  assert.throws(check,/集合快照/)
  collection.differences--
  state.live.frames.splice(2,1)
  assert.throws(check,/即時回滾/)
})

test('request argument evidence requires every empty tuple and invalid intrabar expression',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const empty=report.requestOperands.runs.find(run=>run.name==='empty-tuple').checks.closeSize
  empty.compared--
  assert.throws(check,/空陣列/)
  empty.compared++
  report.requestOperands.diagnostics[0].rendered=true
  assert.throws(check,/低週期拒編/)
})

test('TradingView request logs verify caller mutations, data resolution and timestamps on every bar',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const run=report.tradingViewArguments.cases.find(run=>run.id==='v6-dynamic')
  run.checks.chartCount.differences++
  assert.throws(check,/請求副作用/)
  run.checks.chartCount.differences--
  run.checks.requested_closeTime.compared--
  assert.throws(check,/開收棒時間/)
  run.checks.requested_closeTime.compared++
  run.reads[0][2]='5'
  assert.throws(check,/商品資料/)
})

test('legacy request scope evidence retains every captured bar and diagnostic position',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const validate=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(validate)
  const scopes=report.nativeLegacyRequestBudget.scopes
  const plotted=scopes.captures.find(c=>c.id==='v4-loop-index').check
  plotted.compared--
  assert.throws(validate,/作用域/)
  plotted.compared++
  const multiline=scopes.compilations.find(c=>c.id==='v3-loop-multiline')
  multiline.message=multiline.message.replace('第 5 行','第 8 行')
  assert.throws(validate,/作用域/)
})

test('legacy loop transfer evidence retains missing bars and the invalid symbol read',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const validate=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(validate)
  const transfers=report.nativeLegacyRequestBudget.transfers
  const empty=transfers.captures.find(c=>c.id==='v4-local-values').checks['Transfer empty break']
  empty.missing--
  assert.throws(validate,/迴圈跳轉/)
  empty.missing++
  transfers.runtimeErrors[0].reads=[]
  assert.throws(validate,/迴圈跳轉/)
})

test('legacy request extraction evidence pins replay inputs and the exact native diagnostic',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const validate=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(validate)
  const extraction=report.nativeLegacyRequestBudget.extraction
  extraction.captures[0].inputBars--
  assert.throws(validate,/巢狀迴圈/)
  extraction.captures[0].inputBars++
  const revision=extraction.captures[0].hostDifferences.shift()
  assert.throws(validate,/巢狀迴圈/)
  extraction.captures[0].hostDifferences.unshift(revision)
  extraction.compilations[0].matched=false
  assert.throws(validate,/編譯|元組/)
})

test('request tuple evidence pins the independently exported weekly feed and the compiler position',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const validate=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(validate)
  const tuples=report.nativeLegacyRequestBudget.tuples
  tuples.requestedData.deliveredBars--
  assert.throws(validate,/獨立週 K/)
  tuples.requestedData.deliveredBars++
  const weekly=tuples.captures[0].checks['Tuple weekly first gap previous']
  weekly.missing--
  assert.throws(validate,/獨立週 K/)
  weekly.missing++
  tuples.compilations.find(c=>c.id==='v4-local-request').message='Undeclared identifier'
  assert.throws(validate,/編譯診斷/)
})

test('intrabar evidence retains each engine version, independent source candles and the invalid timeframe diagnostic',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-security-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('security',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const evidence=report.nativeIntrabars
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeIntrabars'))
  assert.equal(rows.length,8)
  assert.deepEqual([...new Set(rows.map(row=>row.version))],[1,2,3,4,5,6])
  const ends=evidence.captures[0].tuples['3'].end
  ends.compared--
  assert.throws(check,/原生低週期陣列/)
  ends.compared++
  evidence.diagnostic.matched=false
  assert.throws(check,/無效週期對照/)
  evidence.diagnostic.matched=true
  const gaps=report.nativeIntrabarGaps
  gaps.captures[0].tuples['2'].volume.excluded=0
  assert.throws(check,/來源差異/)
  gaps.captures[0].tuples['2'].volume.excluded=1
  gaps.invalid[0].diagnostic.matched=false
  assert.throws(check,/無效商品對照/)
  gaps.invalid[0].diagnostic.matched=true
  report.nativeLiveIntrabars.checks['2'].array.compared--
  assert.throws(check,/即時跨棒值與陣列/)
  report.nativeLiveIntrabars.checks['2'].array.compared++
  const boundary=report.nativeV5Boundary
  const boundaryRows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeV5Boundary'))
  assert.deepEqual(boundaryRows.map(row=>[row.version,row.name]),[[5,'request.security'],[5,'request.security_lower_tf']])
  assert.ok(boundaryRows.every(row=>row.status!=='已通過官方對照'))
  boundary.reload.verifiedInputFields--
  assert.throws(check,/即時開收棒、重載/)
  boundary.reload.verifiedInputFields++
  boundary.live.checks['3'].array.compared--
  assert.throws(check,/相同成交輸入/)
  boundary.live.checks['3'].array.compared++
  const modernBoundary=report.nativeV6Boundary
  const modernRows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeV6Boundary'))
  assert.deepEqual(modernRows.map(row=>[row.version,row.name]),[[6,'request.security'],[6,'request.security_lower_tf']])
  assert.ok(modernRows.every(row=>row.status!=='已通過官方對照'))
  modernBoundary.live.sameChartChanges.byTimeframe['3']--
  assert.throws(check,/子棒獨立更新/)
  modernBoundary.live.sameChartChanges.byTimeframe['3']++
  modernBoundary.reload.logged--
  assert.throws(check,/Pine v6 逐次開收棒、重載/)
  modernBoundary.reload.logged++
  const recheck=report.twseIntrabarRecheck
  recheck.previousSuspect.chart[6]=11000
  assert.throws(check,/來源差異紀錄/)
  recheck.previousSuspect.chart[6]=6000
  recheck.currentSuspect.request2m.push(1795399080000)
  assert.throws(check,/09:58 的原生日誌/)
})

test('strategy parity verifies pending orders and fills at the newly observed high or low',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativeSecondaryBroker
  const statuses=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeSecondaryBroker'))
  assert.ok(statuses.some(row=>row.version===6&&row.name==='strategy.entry'))
  assert.ok(statuses.every(row=>row.status!=='已通過官方對照'))
  replay.live.checks.orderState.differences++
  assert.throws(check,/委託等待/)
  replay.live.checks.orderState.differences--
  replay.live.orders.fills[0].waiting=0
  assert.throws(check,/委託等待/)
  replay.live.orders.fills[0].waiting=1
  const witnesses=replay.live.tradePriceDifferences[0].witnesses
  const original=witnesses.pop()
  assert.throws(check,/原生成交價差異/)
  witnesses.push(original)
  const callback=report.nativeFillCallback
  callback.logs.differences++
  assert.throws(check,/成交回呼的新低成交價/)
  callback.logs.differences--
  callback.closePriceDifferences[0].expectedTick++
  assert.throws(check,/成交回呼的新低成交價/)
})

test('historical conditional orders require both native captures and keep magnifier execution pending',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256)
  const magnifier=rows.filter(row=>row.name==='use_bar_magnifier')
  assert.deepEqual(magnifier.map(row=>row.version),[5,6])
  assert.ok(magnifier.every(row=>row.status.includes('待實作')&&row.status!=='已通過官方對照'))
  assert.match(magnifier[1].evidence,/magnifierRestriction/)
  const replay=report.nativeConditionalOrders
  replay.captures[0].checks.lower.compared--
  assert.throws(check,/停損限價/)
  replay.captures[0].checks.lower.compared++
  const cancelled=replay.captures[1].nativeCases.find(order=>order.name==='CancelShort')
  cancelled.fill={id:'CancelShort',time:cancelled.probe,price:cancelled.limit,quantity:-0.01}
  assert.throws(check,/互斥委託/)
  cancelled.fill=null
  replay.localMagnifier.status='model'
  assert.throws(check,/放大 K 棒/)
})

test('browser captures verify each modern palette and merge constant and both v1 diagnostics',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-session-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('session',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativePaletteMerge
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativePaletteMerge') && row.status==='已通過官方對照')
  assert.equal(rows.filter(row=>[5,6].includes(row.version)&&row.name.startsWith('color.')).length,34)
  assert.equal(rows.filter(row=>[5,6].includes(row.version)&&row.name.startsWith('barmerge.')).length,8)
  assert.equal(rows.filter(row=>row.version===1&&row.name==='for').length,1)
  const transparency=replay.captures[0].palette.blue.t
  transparency.compared--
  assert.throws(check,/TradingView 網頁/)
  transparency.compared++
  const merge=replay.captures[1].checks.hour_gaps_on_lookahead_off
  merge.differences++
  assert.throws(check,/TradingView 網頁/)
  merge.differences--
  replay.rejectedV1.pop()
  assert.throws(check,/TradingView 網頁/)
})

test('session-clock evidence requires the timestamps, missing values and same-version captures',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-session-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('session',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativeSessionClocks
  assert.deepEqual([...new Set(replay.captures.map(c=>c.version))].sort(),[1,2,3,4,5,6])
  const clockRows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeSessionClocks'))
  assert.equal(clockRows.length,10)
  assert.ok(clockRows.every(row=>row.status!=='已通過官方對照'))
  replay.captures[0].checks.splitshiftOpen.firstValid+=60_000
  assert.throws(check,/棒時間或缺值/)
})

test('footprint parity requires a secondary-only feed and rejection of a second dataset',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-footprint-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('footprint',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const context=report.requestedContext.runs[0]
  context.reads.push(['footprints',context.symbol,'1'])
  assert.throws(check,/資料讀取/)
  context.reads.pop()
  context.both.status='model'
  assert.throws(check,/跨環境配額/)
})

test('percentage commission requires the pinned v6 ledger, every fee and profit, and partial liquidation remainders',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-margin-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('margin',report,report.runtime_sha256)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.name==='strategy.commission.percent')
  assert.equal(rows.find(row=>row.version===6)?.status,'已通過官方對照')
  assert.deepEqual(rows.filter(row=>row.evidence.includes('commissionPercent')).map(row=>row.version),[6])
  for(const version of [1,2,3,4,5]){
    const row=rows.find(row=>row.version===version)
    assert.match(row.evidence,/pine-taiwan-strategy-constants\.json/)
    assert.ok(!row.evidence.includes('pine-margin-parity.json'))
  }
  assert.doesNotThrow(check)
  const fees=report.captures[0].commissionPercent
  fees.marginRemainders--
  assert.throws(check,/百分比手續費/)
  fees.marginRemainders++
  fees.profitDifferences++
  assert.throws(check,/逐筆損益/)
})

test('OCA evidence requires matching native ledger IDs and a fill when the second group is distinct',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const oca=report.captures.find(c=>c.ocaCancel).ocaCancel
  oca.observed[0][1]='P'
  assert.throws(check,/OCA 策略/)
  oca.observed[0][1]='Q'
  oca.extraSlot.separate.filled=false
  assert.throws(check,/OCA 策略/)
})

test('live broker evidence requires the native executions, close-only behavior and reloaded ledger',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  const [closeOnly,everyTick]=report.nativeLiveBroker.captures
  assert.doesNotThrow(check)
  closeOnly.uncapturedOpens.compared--
  assert.throws(check,/即時成交/)
  closeOnly.uncapturedOpens.compared++
  everyTick.liveLogs.emittedBatches--
  assert.throws(check,/即時成交/)
  everyTick.liveLogs.emittedBatches++
  everyTick.historyLedger.trades++
  assert.throws(check,/重載對照/)
})

test('fill recalculation evidence requires the native executions and all recorded price inputs',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  const replay=report.nativeFillRecalc
  const delayed=replay.captures.find(c=>!c.processOnClose)
  assert.doesNotThrow(check)
  delayed.ticks--
  assert.throws(check,/成交後重算/)
  delayed.ticks++
  delayed.liveLogs.emitted--
  assert.throws(check,/成交後重算/)
  delayed.liveLogs.emitted++
  replay.tape.sha256='0'.repeat(64)
  assert.throws(check,/收盤成交對照/)
})

test('historical fill evidence requires the original execution order and forming-bar window',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('strategy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativeHistoricalFills
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeHistoricalFills'))
  assert.deepEqual(rows.filter(row=>row.name==='calc_on_every_history_tick').map(row=>row.version),[6])
  assert.ok(rows.every(row=>row.status!=='已通過官方對照'))
  const delayed=replay.captures.find(c=>!c.onClose)
  delayed.exactSequence=false
  assert.throws(check,/歷史成交回呼/)
  delayed.exactSequence=true
  replay.windows[0].seedState=24
  assert.throws(check,/載入計算範圍/)
  replay.windows[0].seedState=21
  replay.localRestriction.status='model'
  assert.throws(check,/歷史成交回呼/)
})

test('each dataset syntax entry needs its own coverage independently of the output count',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  report.results[0]=report.results[1]
  assert.throws(check,/重複/)
})

test('economic reports require the native gap positions, matching diagnostics and issuer data',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeEconomic'))
  assert.ok(rows.some(row=>row.kind==='經濟欄位'&&row.name==='INTR'&&row.status.includes('央行公告')))
  assert.ok(rows.every(row=>row.status!=='已通過官方對照'))
  assert.equal(rows.filter(row=>row.evidence.includes('dgbasMonthly')).length,8)
  const replay=report.nativeEconomic
  const interest=replay.captures[0].checks['Economic v5 TWINTR sparse']
  interest.missing--
  assert.throws(check,/經濟資料逐棒對照/)
  interest.missing++
  const diagnostic=replay.diagnostics.find(d=>d.id==='missing-pair')
  diagnostic.localMessage='Invalid symbol'
  assert.throws(check,/原生診斷/)
  diagnostic.localMessage=diagnostic.message
  const volume=replay.rateCandles.captures[0].checks['Fed v6 USINTR volume']
  volume.missing--
  assert.throws(check,/經濟資料逐棒對照/)
  volume.missing++
  replay.fedPolicyRate.matched--
  assert.throws(check,/經濟資料逐棒對照/)
  replay.fedPolicyRate.matched++
  const shutdown=replay.blsMonthly.captures.find(c=>c.id==='week-v6').shutdown
  shutdown.plots[1]=324.8
  assert.throws(check,/BLS 歷史版本/)
  shutdown.plots[1]=null
  replay.blsMonthly.series.find(s=>s.field==='NFP').revisions--
  assert.throws(check,/BLS 歷史版本/)
  replay.blsMonthly.series.find(s=>s.field==='NFP').revisions++
  const labor=replay.dgbasMonthly.captures.find(c=>c.id==='week-v6').forming.siteVsNative['TW UR on']
  labor.first.actual=null
  assert.throws(check,/主計總處月資料/)
  labor.first.actual=3.33
  const cpi=replay.dgbasMonthly.series.find(s=>s.field==='CPI').differences
  const lastCpiDifference=cpi.pop()
  assert.throws(check,/主計總處月資料/)
  cpi.push(lastCpiDifference)
  replay.cbcPolicyRate.matched--
  assert.throws(check,/央行利率來源/)
})

test('company event evidence retains both chart periods, original close times and explicit missing records',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativeCompanyEvents
  const v4Hour=replay.captures.find(c=>c.version===4&&c.timeframe==='60')
  v4Hour.checks.chart_close_time.compared--
  assert.throws(check,/股利、分割與收棒時間對照/)
  v4Hour.checks.chart_close_time.compared++
  replay.actions.find(c=>c.name==='etf_net').changes.at(-1).value=0
  assert.throws(check,/股利、分割與收棒時間對照/)
})

test('actual EPS evidence pins the native clocks, exact event bars and live availability',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const earnings=report.nativeActualEarnings
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeActualEarnings'))
  assert.ok(rows.length>0 && rows.every(row=>row.status.includes('實際 EPS 已逐棒相符')&&row.status!=='已通過官方對照'))
  const fiveMinute=earnings.captures.find(c=>c.timeframe==='5').checks.on_off
  assert.deepEqual(fiveMinute.pulseTimes.actual[0],{
    time:Date.parse('2026-04-16T09:00:00+08:00'),value:22.08,
  })
  fiveMinute.pulseTimes.actual[0].time+=60_000
  assert.throws(check,/實際 EPS 逐棒對照/)
  fiveMinute.pulseTimes.actual[0].time-=60_000
  earnings.timing.captures[0].pulses++
  assert.throws(check,/實際 EPS 逐棒對照/)
  earnings.timing.captures[0].pulses--
  earnings.availability.values[0][0]=22.08
  assert.throws(check,/實際 EPS 逐棒對照/)
})

test('cash flow replay requires each period, historical gap and native log',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.kind==='財報欄位與期間'&&row.evidence.includes('nativeCashFlows'))
  assert.equal(rows.length,24)
  assert.ok(rows.filter(row=>row.name.endsWith('/FH')).every(row=>/半年值為 na/.test(row.status)))
  assert.ok(rows.filter(row=>!row.name.endsWith('/FH')).every(row=>/申報金額有差異/.test(row.status)))
  const replay=report.nativeCashFlows
  const fresh=replay.captures[0].checks.oH.on
  fresh.missing--
  assert.throws(check,/TradingView 現金流/)
  fresh.missing++
  const carried=replay.captures[1].checks.iY.off
  carried.skipped--
  assert.throws(check,/TradingView 現金流/)
  carried.skipped++
  replay.captures[1].loggedRows++
  assert.throws(check,/TradingView 現金流/)
})

test('fiscal statements require the browser export, first-bar value and known issuer differences',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-dataset-syntax.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('dataset-syntax',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const replay=report.nativeFiscalStatements
  const first=replay.captures.find(c=>c.id==='crosshour-v6').checks.ppeSparse
  first.firstValid+=60*60*1000
  assert.throws(check,/TradingView 網頁財報/)
  first.firstValid-=60*60*1000
  const raw=replay.captures[0].export_sha256
  replay.captures[0].export_sha256='0'.repeat(64)
  assert.throws(check,/TradingView 網頁財報/)
  replay.captures[0].export_sha256=raw
  const issuer=replay.issuer.rows.find(r=>r.status==='different-amount')
  issuer.status='same'
  assert.throws(check,/台積電原始申報差異/)
})

test('native numeric evidence retains the display boundary, exact constants and compile cases',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-language-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('language',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const numeric=report.nativeNumeric
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeNumeric'))
  assert.equal(rows.filter(row=>row.status==='已通過官方對照').length,12)
  const randomRows=rows.filter(row=>row.name==='math.random')
  assert.equal(randomRows.length,2)
  assert.ok(randomRows.every(row=>row.status.includes('無種子及即時更新待驗收')))
  const boundary=numeric.limits.captures[0].checks.pnb1_value
  boundary.missing--
  assert.throws(check,/數值序列、繪圖界線與編譯診斷/)
  boundary.missing++
  const rphi=numeric.monthly.captures.find(c=>c.version===4).checks.pn4_rphi
  rphi.maxError=Number.EPSILON/2
  assert.throws(check,/數值序列、繪圖界線與編譯診斷/)
  rphi.maxError=0
  numeric.limits.diagnostics[1].executions[0].rendered=true
  assert.throws(check,/數值序列、繪圖界線與編譯診斷/)
})

test('native legacy evidence pins the default version, missing values, and the v4 branch behavior',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-legacy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('legacy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeLegacy'))
  assert.equal(rows.filter(row=>row.status==='已通過官方對照'&&['true','false','na'].includes(row.name)).length,10)
  assert.deepEqual(rows.filter(row=>row.name==='offset').map(row=>row.version),[1,2,3,4])
  assert.ok(rows.filter(row=>row.name==='offset').every(row=>row.status!=='已通過官方對照'))
  const replay=report.nativeLegacy
  const implicit=replay.captures.find(c=>c.id==='v1-default')
  implicit.explicitVersion=true
  assert.throws(check,/TradingView 同版本/)
  implicit.explicitVersion=false
  const wma=replay.captures[0].checks.wma4
  wma.firstValid++
  assert.throws(check,/TradingView 同版本/)
  wma.firstValid--
  replay.changedTernaries.sma_ternary=0
  assert.throws(check,/TradingView 同版本/)
})

test('native realtime evidence requires the full queue, confirmation and historical restart',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-session-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('session',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeRealtime'))
  assert.deepEqual(rows.filter(row=>row.name==='即時更新與 rollback').map(row=>row.version),[5,6])
  assert.ok(rows.some(row=>row.version===5&&row.name==='barstate.isnew'))
  assert.ok(rows.every(row=>row.status!=='已通過官方對照'))
  const v5=report.nativeRealtime.captures[0]
  v5.queuedUpdates=false
  assert.throws(check,/即時開棒、收棒及重載/)
  v5.queuedUpdates=true
  v5.models--
  assert.throws(check,/即時開棒、收棒及重載/)
  v5.models++
  v5.historyLogs.orderExact=false
  assert.throws(check,/即時開棒、收棒及重載/)
})

test('native monthly evidence requires first-bar outputs and the original diagnostic phase',()=>{
  const report=JSON.parse(readFileSync(new URL('pine-legacy-parity.json',parityDirectory),'utf8'))
  const check=()=>assertParityReport('legacy',report,report.runtime_sha256)
  assert.doesNotThrow(check)
  const rows=coverageRows(report.runtime_sha256).filter(row=>row.evidence.includes('nativeMonthly'))
  assert.equal(rows.filter(row=>row.name==='歷史逐棒執行').length,6)
  assert.ok(rows.find(row=>row.version===3 && row.name==='highest').evidence.includes('series-highest-v3'))
  assert.ok(rows.find(row=>row.version===4 && row.name==='highest').evidence.includes('changing_high'))
  assert.ok(rows.find(row=>row.version===6 && row.name==='math.sum').evidence.includes('window_sum'))
  assert.ok(rows.every(row=>row.status!=='已通過官方對照'))
  const replay=report.nativeMonthly
  const highest=replay.captures[0].checks.dense_high
  highest.firstValid=replay.firstBar
  assert.throws(check,/月 K 起始暖機/)
  highest.firstValid=794019600000
  const error=replay.diagnostics.find(d=>d.id==='zero-offset-v4')
  error.prepared=false
  assert.throws(check,/月 K 起始暖機/)
  error.prepared=true
  error.nativeMessage='offset() failed'
  assert.throws(check,/月 K 起始暖機/)
})

test('a v4 boolean or modern direction constant needs an identified native fill',()=>{
  const r=JSON.parse(readFileSync(new URL('pine-strategy-parity.json',parityDirectory),'utf8'))
  const evidence=(v,name)=>orderConstantEvidence(r,v,v===4?'Keywords':'Constants',name,r.runtime_sha256)
  for(const name of ['true','false'])assert.equal(evidence(4,name)?.[0],'已通過官方對照')
  for(const name of ['true','false'])assert.equal(evidence(5,name)?.[0],'已通過官方對照')
  for(const v of [5,6])for(const name of ['strategy.long','strategy.short'])assert.equal(evidence(v,name)?.[0],'已通過官方對照')
  r.captures.find(c=>c.version===4).boolOrders.false[0].matched=false
  assert.equal(evidence(4,'false'),undefined)
  const c=r.captures.find(c=>c.version===5&&c.directions)
  c.closeTiming[1].exit++
  assert.equal(evidence(5,'true'),undefined)
  c.directions.long.entry[0].actual=-1
  assert.equal(evidence(5,'strategy.long'),undefined)
  c.typeChecks.booleanAssignment.status='model'
  assert.equal(evidence(5,'strategy.short'),undefined)
})

test('replays pin their input history, version semantics, and secondary timeframe',()=>{
  for(const [kind,change] of [
    ['volume',r=>{r.captures[3].series.obv.mode='increment'}],
    ['legacy',r=>{r.captures[2].checks.probe_ternary_both_arms.v5ReferenceDifferences=0}],
    ['legacy',r=>{r.rejectedV1Loops[1].status='model'}],
    ['language',r=>{r.matrixDefaults.checks.g4.expected=1}],
    ['language',r=>{r.unusedArrayRead.executions[1].triggered.bars=10}],
    ['session',r=>{r.captures[1].checks.close_60_default.referenceColumn='h60'}],
    ['session',r=>{r.declarationTimeframes[2].referenceColumn='c60'}],
    ['session',r=>{r.intrabarInputDifferences=[]}],
    ['session',r=>{r.lookaheadConstants.checks.h60.mode='on'}],
    ['session',r=>{r.lookaheadConstants.distinct.hour=0}],
    ['session',r=>{r.gapConstants.checks.hour_close.values--}],
    ['session',r=>{r.gapConstants.checks.daily_ff.referenceColumn='cd'}],
    ['series',r=>{r.gridAtr.actualFirstValid--}],
    ['series',r=>{r.gridAtr.implementation_sha256='1'.repeat(64)}],
    ['margin',r=>{r.captures[0].checks.netprofit_change.maxError=1e-7}],
    ['request-depth',r=>{r.captures[0].liveModels=1}],
  ]){
    const r=JSON.parse(readFileSync(new URL('pine-'+kind+'-parity.json',parityDirectory),'utf8'))
    assert.doesNotThrow(()=>assertParityReport(kind,r,r.runtime_sha256))
    change(r)
    assert.throws(()=>assertParityReport(kind,r,r.runtime_sha256))
  }
})
