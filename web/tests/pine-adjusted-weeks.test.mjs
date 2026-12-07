import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {currentCaptures,day,verifyAdjustedWeeks,weekReport} from '../scripts/pine-adjusted-weeks.mjs'
import {currentReplayFiles,verifyWeekReplay,weekReplayReport} from '../scripts/pine-week-replay.mjs'
import {closedWindowsReport,verifyClosedWindows} from '../scripts/pine-closed-windows.mjs'
import {tradeMinutesReport} from '../scripts/pine-trade-minutes.mjs'
import {colorChannelsReport,verifiedColorChannels} from '../scripts/pine-color-channels.mjs'
import {ocaFillsReport,verifiedOcaFills} from '../scripts/pine-oca-fills.mjs'

const packaged=new URL('../testdata/',import.meta.url)
const inputs=existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url)
const read=(name,hash)=>{
  const bytes=readFileSync(new URL(name,inputs))
  if(createHash('sha256').update(bytes).digest('hex')===hash)return bytes
}

test('pre-2021 bars and changing native requests stay outside the Taiwan stock comparison',()=>{
  execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/pine-cross-market-fills.mjs',import.meta.url))])
  const result=JSON.parse(readFileSync(new URL('../reports/pine-taiwan-cross-market-fills.json',inputs)))
  assert.deepEqual([result.from,result.through,result.captures,result.chartRuns],['2021-01-01','2026-12-02',80,54])
  for(const code of ['2330','3321']){
    const id='TWSE_DLY:'+code+'/1D', chart=result.cases[id]
    assert.equal(day(chart.siteFirst),'2021-08-02')
    assert.ok(chart.nativeWindows.halts.before2021.count>0)
    assert.deepEqual(result.repeats[id].halts.changes.map(c=>c.date),['2026-11-30','2026-12-01','2026-12-02'])
    assert.ok(result.repeats[id].halts.changes.every(c=>c.hostUnchanged && c.fields.length))
    if(code==='2330') {
      const last=result.repeats[id].halts.changes.at(-1)
      assert.deepEqual([last.initialVariants,last.repeatVariants],[2,1])
    }
    const weekly=chart.requests['halts/TWSE_DLY:00662/1W']
    assert.ok(weekly.coverage.conflictingNativeRuns.count===3 && weekly.coverage.comparable.count>0)
  }
  for(const chart of Object.values(result.cases)){
    const measures=[...Object.values(chart.requests),chart.strategy.priceGrid,chart.strategy.states,chart.strategy.closedTrades]
    for(const m of measures){
      const included=m.coverage?.comparable || m.ranges?.matched
      for(const [start,end] of included?.ranges??[])assert.ok(day(start)>=result.from && day(end)<=result.through)
    }
  }
  assert.equal(result.totals.lowerArrays.compared,0)
  assert.equal(result.matchedClosedTrades,14)
})

test('the first stock-page SMA requires 20 matching source weeks inside the Taiwan verification period',()=>{
  const report=weekReport(read),tsmc=report.cases.find(c=>c.id==='2330/1D')
  const scope=tsmc.coverage.tsmc,first=scope.comparable.ranges[0][0]
  assert.equal(report.verificationStart,'2021-01-01')
  assert.equal(day(tsmc.coverage.host.comparable.ranges[0][0]),'2021-08-02')
  assert.equal(day(first),'2021-12-17')
  assert.equal(day(scope.comparable.ranges.at(-1)[1]),report.through)
  assert.equal(scope.warmup.count,92)
  assert.equal(scope.comparable.count,1195)
  assert.ok(scope.warmup.ranges.every(([,end])=>end<first))
  assert.equal(report.resumption.hostOHLCV,'differentHostValues')
  assert.deepEqual(report.resumption.siteAfter,report.resumption.expected)
  assert.equal(report.totals.priorEmptyStringDifferences,5870)
  assert.equal(report.totals.emptyStringDifferences,0)
  assert.equal(verifyAdjustedWeeks(report,read).totals.sameTSMCWindows,1800)
  // Moving a warm-up bar into the passing count invalidates the report.
  scope.warmup.count--
  scope.comparable.count++
  assert.equal(verifyAdjustedWeeks(report,read),undefined)
})

test('replay qualifies minute SMAs only after both measured request windows contain the same 20 weeks',()=>{
  const report=weekReplayReport(read)
  const chart=id=>report.cases.find(c=>c.id===id)
  assert.equal(chart('2330/60').checks.tsmc.compared,64)
  assert.equal(chart('3321/60').checks.tsmc.compared,13)
  assert.equal(day(chart('2330/60').nativeEnd.sources[4][0]),'2026-06-08')
  assert.equal(day(chart('2330/60').siteEnd.sources[4][0]),'2026-06-01')
  assert.equal(chart('3321/1').sameEnd,false)
  assert.equal(chart('3321/1').coverage.tsmc.differentChartEnd.count,chart('3321/1').matchedHosts)
  assert.deepEqual(chart('2330/1').strings,{compared:6,beforeDifferences:6,afterDifferences:0})
  assert.equal(report.verificationStart,'2021-01-01')
  assert.equal(day(chart('2330/1D').coverage.tsmc.comparable.ranges[0][0]),'2021-12-17')
  assert.equal(verifyWeekReplay(report,read).totals.differences,0)
  chart('3321/1').sameEnd=true
  assert.equal(verifyWeekReplay(report,read),undefined)
})

test('the current build is measured again on its own stock page against the same native exports',()=>{
  const load=name=>JSON.parse(readFileSync(new URL('../reports/'+name,inputs)))
  const history=verifyAdjustedWeeks(load('pine-taiwan-adjusted-weeks.json'),read)
  const weekly=load('pine-taiwan-adjusted-weeks-current.json'),replay=load('pine-taiwan-week-replay-current.json')
  const current=verifyAdjustedWeeks(weekly,read,currentCaptures)
  const t=current.totals
  assert.deepEqual([t.tsmcDifferences,t.rawDifferences,t.adjustedDifferences,t.emptyStringDifferences],[0,0,0,0])
  assert.ok(t.sameTSMCWindows && t.sameRawWindows && t.sameAdjustedWindows)
  // The run before the fix stays the 2026-12-03 one, on its own capture.
  assert.equal(weekly.prior_runtime_sha256,load('pine-taiwan-adjusted-weeks.json').prior_runtime_sha256)
  assert.notEqual(weekly.evidence.workspace.file,weekly.evidence.before.file)
  const replayed=verifyWeekReplay(replay,read,currentReplayFiles)
  assert.equal(replayed.runtime,current.runtime)
  assert.equal(replayed.renderer,current.renderer)
  assert.equal(replayed.priorRuntime,history.runtime)
  assert.deepEqual([replayed.totals.differences,replayed.totals.afterStringDifferences],[0,0])
  // Neither report verifies as the other capture set, nor once its counts change.
  assert.equal(verifyAdjustedWeeks(weekly,read),undefined)
  assert.equal(verifyWeekReplay(replay,read),undefined)
  weekly.totals.sameAdjustedWindows++
  assert.equal(verifyAdjustedWeeks(weekly,read,currentCaptures),undefined)
})

test('closed sessions qualify typed tuple gaps only on independently matched chart and request windows',()=>{
  const report=closedWindowsReport(read)
  assert.equal(report.verificationStart,'2021-01-01')
  assert.equal(report.through,'2026-12-02')
  assert.deepEqual(report.totals,{nativeBars:57611,minuteHosts:6393,minuteTuples:44425,
    missingMinuteTuples:37109,calendarMeans:5264,beforeDifferences:37109,differences:0})
  const minute=report.cases.find(c=>c.key==='2330/1')
  assert.deepEqual(minute.windows[1],{limit:0,first:null,last:null,comparable:true})
  const sparse=report.cases.find(c=>c.key==='3321/1')
  assert.notEqual(sparse.nativeEnd,sparse.siteEnd)
  assert.equal(sparse.comparableHosts,0)
  assert.ok(verifyClosedWindows(report,read))
  sparse.comparableHosts++
  assert.equal(verifyClosedWindows(report,read),undefined)
})

test('listed-stock trade minutes preserve unknown volume and match native requests only within the common calculation window',()=>{
  const report=tradeMinutesReport(read)
  assert.equal(report.verificationStart,'2021-01-01')
  const {sampled,depth}=report
  assert.deepEqual([sampled.silent,sampled.removed,sampled.unknownVolume],[3790,3790,32])
  assert.equal(sampled.nativeLast.at(-1)[0],sampled.localLast.at(-1)[0])
  assert.notEqual(sampled.nativeLast.at(-2)[0],sampled.localLast.at(-2)[0])
  assert.deepEqual(report.totals,{compared:9370,empty:2833,minutes:19158,differences:0})
  const minute=report.cases.find(c=>c.symbol==='TWSE_DLY:2330' && c.frame==='1')
  assert.ok(minute.hostCoverage.beforeSiteDeclaration.count>0)
  assert.ok(depth.cases.every(c=>c.differences===0 && c.extraSiteBars===0))
  assert.equal(depth.cases.find(c=>c.key==='L_chart_17' && c.timeframe==='1D').nativeBars,17)
  assert.equal(depth.cases.find(c=>c.key==='L_listed_17' && c.timeframe==='1D').nativeBars,13)
  assert.ok(report.closed.ends.every(c=>c.nativeEnd===c.siteEnd))
  assert.equal(report.closed.totals.minuteTuples,48935)
})

test('v6 colors match native channel and alpha bytes on equal Taiwan bars, including constant and series missing operands',()=>{
  const report=colorChannelsReport(read)
  assert.equal(report.verificationStart,'2021-01-01')
  assert.equal(report.captures,35)
  assert.equal(report.repeats.filter(r=>r.identical).length,7)
  assert.deepEqual(report.totals,{
    channels:{compared:10245,beforeDifferences:337,differences:0},
    rounding:{compared:6752,beforeDifferences:1216,differences:0},
    alphaBytes:{compared:5688,beforeDifferences:3472,differences:0},
    operands:{compared:740,beforeDifferences:240,differences:0},
  })
  const daily=report.cases['channels/2330/1D'].coverage
  assert.equal(day(daily.comparable.ranges[0][0]),'2021-08-02')
  assert.equal(daily.missingSiteBar.count,138)
  assert.equal(report.cases['channels/3321/1'].coverage.missingNativeBar.count,329)
  assert.equal(report.cases['channels/3321/1W'].coverage.unconfirmed.count,1)
  assert.equal(Object.keys(report.named).length,17)
  assert.ok(Object.values(report.named).every(c=>c.compared===10245&&c.differences===0))
  assert.deepEqual(report.grid['alphaBytes/at'],{compared:1020,beforeDifferences:748,differences:0})
  assert.ok(verifiedColorChannels(report,read,report.runtime_sha256,report.renderer_sha256))
  assert.equal(verifiedColorChannels(report,read,report.previous_runtime_sha256,report.renderer_sha256),undefined)
  report.grid['operands/missing'].differences++
  assert.equal(verifiedColorChannels(report,read,report.runtime_sha256,report.renderer_sha256),undefined)
})

test('v6 explicit OCA cancellation matches native position history and the trade list on independently matched reset windows',()=>{
  const report=ocaFillsReport(read)
  assert.equal(report.verificationStart,'2021-01-01')
  assert.equal(report.exports,40)
  assert.deepEqual(report.totals,{nativeBars:15991,comparable:7816,beforeDifferences:14,differences:0,trades:2723,tradeBarsBefore:8,tradeBarsAfter:0})
  assert.ok(report.repeats.every(r=>r.logs&&r.trades))
  const daily=report.cases['2330/1D'],first=daily.changed[0]
  assert.equal(day(daily.hostCoverage.comparable.ranges[0][0]),'2021-08-02')
  assert.equal(day(daily.windowCoverage.comparable.ranges[0][0]),'2021-08-03')
  assert.equal(day(first.time),'2025-04-10')
  assert.equal(first.before[0],'0,NaN,0,2,0,-50')
  assert.equal(first.native[0],'4,850,1,1,60,-110')
  assert.deepEqual(first.native,first.after)
  const minute=report.cases['2330/1']
  assert.ok(minute.delayedLimitB['cancel/phase4']>0)
  assert.equal(minute.delayedLimitB['cancel/phase5'],undefined)
  assert.ok(minute.delayedLimitB['reduce/phase5']>0&&minute.delayedLimitB['none/phase5']>0)
  assert.equal(report.cases['3321/60'].outputs.compared,0)
  assert.ok(verifiedOcaFills(report,read,report.runtime_sha256,report.renderer_sha256))
  assert.equal(verifiedOcaFills(report,read,report.previous_runtime_sha256,report.renderer_sha256),undefined)
  report.totals.differences++
  assert.equal(verifiedOcaFills(report,read,report.runtime_sha256,report.renderer_sha256),undefined)
})
