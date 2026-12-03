const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture, input, sha, sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {verified, clockBars} = require('./pine-taiwan-window-momentum.cjs')
const {exportRows} = require('./pine-taiwan-weekly-benchmark.cjs')
const {sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {executeChart, withPineBrowser, compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')

const read = async ref => JSON.parse(await verified(ref.file, ref.sha256))

function checkPlots(plots, columns, rows, excluded, offset = 3) {
  const included = rows.filter(row => !excluded.has(row.bar.time))
  const checks = Object.fromEntries(columns.map((name, i) => {
    const points = new Map(plots[name]?.map(p => [p.time, p]))
    return [name, compareChartSeries(included.map(r => points.get(r.bar.time)), included, i + offset, (a,b) => a === b)]
  }))
  return {checks, totals:totals(Object.values(checks))}
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-weekly-merge-inputs-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const defaultsFixture = 'pine-tv-taiwan-weekly-merge-inputs-20261127-defaults.json'
  const defaultsBytes = await input(defaultsFixture), defaults = JSON.parse(defaultsBytes)
  assert.deepEqual(defaults.chartFixture,{file:fixture,sha256:sha(bytes)})
  const etf = await read(spec.siteInputs), benchmark = await read(etf.benchmark), reference = await read(benchmark.chartInputs)
  const feed = await siteFeed(await read(reference.site), null, await read(etf.siteAPI))
  try {
    const market = {symbol:spec.symbol, session:spec.session, timeframe:spec.timeframe, symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const peer = {symbol:spec.peer, session:spec.session}
    const [days, cachedDays, weekRows, siteWeeks, peerInfo] = await Promise.all([
      clockBars(reference.clock), feed.loadRange(market, {}), exportRows(benchmark.weeklyInputs),
      feed.loadRange({...peer, timeframe:'1W'}, {}), feed.lookupSymbolInfo(peer.symbol)])
    const siteDays = cachedDays.filter(b => b.time >= days[0].time && b.time <= days.at(-1).time)
    assert.equal(days.length, siteDays.length)
    days.forEach((bar, i) => assert.ok(sameBar(bar, siteDays[i]) && !siteDays[i].forming))
    const cutoff = Date.parse(spec.siteCutoff+'T23:59:59.999+08:00')
    const weeks = weekRows.map(({bar, values:[closeTime, volume]}) => ({...bar, closeTime, volume, forming:closeTime>cutoff}))
    assert.deepEqual(weeks.map(b=>b.time), siteWeeks.map(b=>b.time))
    const excluded = {native:new Map(), site:new Map()}
    for (const day of days) {
      const current = weeks.findLastIndex(b => b.time <= day.time)
      // A delayed merge can read the preceding week, and close[1] looks back another week.
      assert.ok(current >= 2)
      const window = weeks.slice(current-2, current+1)
      if (window.some(b=>b.forming)) {
        for (const lane of Object.values(excluded)) lane.set(day.time, 'ETF week still open at site cutoff')
      } else if (window.some((b,i)=>!sameBar(b,siteWeeks[current-2+i]))) {
        excluded.site.set(day.time, 'different ETF OHLCV or session bounds within lookback')
      }
    }
    const report = {fixture, fixture_sha256:sha(bytes), siteCutoff:spec.siteCutoff, closedChartBars:days.length,
      defaultsFixture, defaultsFixture_sha256:sha(defaultsBytes),
      excluded:Object.fromEntries(Object.entries(excluded).map(([lane, reasons])=>[lane, [...reasons]])), cases:[], comparisons:[], defaults:[], diagnostics:[]}
    await withPineBrowser(preview, async (page, hash) => {
      report.runtime_sha256 = hash
      for (const ref of spec.captures) {
        const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
        const result = {version:ref.version, program:ref.program, liveRows:{}}
        const columns = ref.default.columns.slice(3)
        assert.deepEqual(ref.default.columns.slice(0,3), ['Plot','Plot','Plot'])
        assert.deepEqual(ref.reverse.columns, ref.default.columns)
        const exports = {}
        for (const mode of ['default','reverse']) {
          const raw = await capture(ref[mode]), closed = raw.filter(r=>r.bar.time<=cutoff)
          result.liveRows[mode] = raw.filter(r=>r.bar.time>cutoff)
          assert.equal(closed.length, days.length)
          closed.forEach(({bar,values},i)=>{
            assert.deepEqual(values.slice(0,3), [null,null,null])
            assert.ok(sameOHLC(bar,days[i]) && values[3+columns.indexOf('Shares')]===days[i].volume)
          })
          exports[mode] = closed
        }
        for (const [i, row] of exports.default.entries()) {
          assert.deepEqual(row.bar, exports.reverse[i].bar)
          assert.deepEqual(row.values.slice(0,-2), exports.reverse[i].values.slice(0,-2))
        }
        for (const [lane, data] of Object.entries({native:weeks, site:siteWeeks})) {
          const feeds = ['W','1W'].map(timeframe=>({...peer, timeframe, symbolInfo:peerInfo, bars:data}))
          const args = [page, source, lane==='native'?days:siteDays, market, false, columns, feeds, [], 'static', {}, []]
          const first = await executeChart(...args, {inputs:true, reads:true, fullDiagnostic:true})
          if (first.status !== 'model') { result[lane] = {status:first.status, message:first.message}; continue }
          const [setting] = first.inputs
          assert.equal(setting.title, 'Reverse modes')
          assert.equal(setting.defval, false)
          assert.ok(first.reads.some(([kind,symbol,frame])=>kind==='bars' && symbol===spec.peer && ['W','1W'].includes(frame)))
          const rerun = await executeChart(...args, {inputUpdates:[{[setting.key]:true}], fullDiagnostic:true})
          assert.equal(rerun.status,'model',rerun.message)
          assert.equal(rerun.inputFrames.length,2)
          assert.equal(rerun.inputFrames[1].values[setting.key],true)
          const original = checkPlots(first.plots,columns,exports.default,excluded[lane])
          assert.deepEqual(checkPlots(rerun.inputFrames[0].plots,columns,exports.default,excluded[lane]), original)
          result[lane] = {status:'model', reads:first.reads, default:original, reverse:checkPlots(rerun.inputFrames[1].plots,columns,exports.reverse,excluded[lane])}
        }
        report.cases.push(result)
      }
      for (const [group,refs] of Object.entries({comparisons:spec.comparisons,defaults:defaults.captures})) {
        for (const ref of refs) {
          const raw = await capture(ref), rows = raw.filter(r=>r.bar.time<=cutoff)
          const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
          const columns = ref.columns.slice(2)
          assert.deepEqual(ref.columns.slice(0,3), ['Plot','Plot','Shares'])
          assert.equal(rows.length,days.length)
          rows.forEach(({bar,values},i)=>assert.ok(sameOHLC(bar,days[i]) && values[2]===days[i].volume))
          const result = {version:ref.version, program:ref.program, liveRows:raw.filter(r=>r.bar.time>cutoff)}
          let changedRows
          if (ref.changed) {
            const changed = await capture(ref.changed)
            changedRows = changed.filter(row=>row.bar.time<=cutoff)
            assert.deepEqual(ref.changed.columns, ref.columns)
            assert.equal(changedRows.length, rows.length)
            changedRows.forEach(({bar,values},i)=>{
              assert.deepEqual(bar, rows[i].bar)
              assert.deepEqual(values.slice(0,3), rows[i].values.slice(0,3))
            })
            result.changedLiveRows = changed.filter(row=>row.bar.time>cutoff)
          }
          for (const [lane, bars] of Object.entries({native:days,site:siteDays})) {
            const args = [page,source,bars,market,false,columns,[],[],'static',{},[]]
            const run = await executeChart(...args,{fullDiagnostic:true,inputs:!!changedRows})
            result[lane] = run.status==='model' ? checkPlots(run.plots,columns,rows,new Map(),2) : {status:run.status,message:run.message}
            if (changedRows && run.status==='model') {
              const names = Object.keys(ref.changed.checkboxes)
              assert.deepEqual(run.inputs.map(input=>input.title),names.map(label=>label.toLowerCase()))
              const update = Object.fromEntries(run.inputs.map(({key},i)=>[key,ref.changed.checkboxes[names[i]]]))
              const rerun = await executeChart(...args,{inputUpdates:[update],fullDiagnostic:true})
              const [first,second] = rerun.inputFrames??[]
              if (second) {
                assert.deepEqual(checkPlots(first.plots,columns,rows,new Map(),2),result[lane])
                result[lane].changed = checkPlots(second.plots,columns,changedRows,new Map(),2)
                result[lane].changedValues = run.inputs.map(({key})=>second.values[key])
              } else result[lane].changed = {status:rerun.status,message:rerun.message}
              result[lane].inputs=run.inputs.map(({title,type,defval})=>({title,type,defval}))
            }
          }
          report[group].push(result)
        }
      }
      for (const ref of spec.diagnostics) {
        const source = (await verified(ref.program,ref.source_sha256)).toString('utf8')
        const feeds = ['W','1W'].map(timeframe=>({...peer, timeframe, symbolInfo:peerInfo, bars:siteWeeks}))
        const run = await executeChart(page,source,siteDays,market,false,[],feeds,[],'static',{},[],{reads:true,fullDiagnostic:true})
        report.diagnostics.push({version:ref.version, program:ref.program, status:run.status, prepared:run.prepared,
          reads:run.reads, message:run.message, matched:run.status==='diagnostic' && !run.prepared && run.reads?.length===0 &&
            run.message?.split('\n').some(line=>line.endsWith(ref.message))})
      }
    })
    report.passed = report.cases.every(c=>['native','site'].every(l=>c[l].status==='model' &&
      ['default','reverse'].every(k=>c[l][k].totals.compared>0 && c[l][k].totals.differences===0))) &&
      report.comparisons.every(c=>[c.native,c.site].every(l=>l.totals?.compared===17*days.length && l.totals.differences===0)) &&
      report.defaults.every(c=>[c.native,c.site].every(l=>l.totals?.compared===9*days.length && l.totals.differences===0 &&
        l.changed?.totals?.compared===9*days.length && l.changed.totals.differences===0 && l.changedValues?.join() === 'true,false,true,false' &&
        l.inputs?.length===4 && l.inputs.every(({title,type,defval},i)=>title===['gaps_off','gaps_on','lookahead_off','lookahead_on'][i] && type==='bool' && defval===(i%2===1)))) &&
      report.diagnostics.every(d=>d.matched)
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(c=>[c.version,c.native.default?.totals??c.native,c.site.reverse?.totals??c.site]),
      diagnostics:report.diagnostics.map(d=>[d.version,d.status,d.prepared,d.message])}))
    if (!report.passed) process.exitCode=1
  } finally { feed.destroy() }
}
main().catch(error=>{console.error(error);process.exitCode=1})
