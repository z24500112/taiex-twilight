// node --experimental-strip-types scripts/pine-taiwan-etf-volume.cjs <preview> <report>
const assert = require('node:assert/strict')
const {readFile,writeFile} = require('node:fs/promises')
const {input,capture,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {verified,clockBars} = require('./pine-taiwan-window-momentum.cjs')
const {exportRows,compare} = require('./pine-taiwan-weekly-benchmark.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser,executeChart} = require('../web/tests/browser/pine-test-browser.cjs')

const index = bars => new Map(bars.map(bar=>[bar.time,bar]))
const json = async ref => JSON.parse(await verified(ref.file,ref.sha256))
const dayKey = time => new Date(time+8*3600000).toISOString().slice(0,10)

function traceVolumeDifferences(run,rows,columns,nativeDay,nativeWeek,daily,weekly) {
  const exceptions=[]
  const sourceColumns={'Day shares':'Day time','Week shares':'Week time','Prior week shares':'Prior week time',
    'Closed week shares':'Closed week time'}
  for(const [j,name] of columns.entries()) {
    const points=new Map(run.plots[name]?.map(p=>[p.time,p.value]))
    for(const {bar,values} of rows) {
      const actual=points.get(bar.time), expected=values[j]
      if(actual===expected)continue
      const stamp=values[columns.indexOf(sourceColumns[name])]
      const isDay=name==='Day shares'
      const tv=(isDay?nativeDay:nativeWeek).get(stamp), site=(isDay?daily:weekly).get(stamp)
      const explained=!!tv&&!!site&&expected===tv.volume&&actual===site.volume
      exceptions.push({time:bar.time,field:name,sourceTime:stamp,native:expected,site:actual,explained})
    }
  }
  return exceptions
}

async function main() {
  const [preview,output] = process.argv.slice(2)
  assert.ok(preview && output)
  const fixture = 'pine-tv-taiwan-etf-volume-20261127.json'
  const bytes = await input(fixture), spec = JSON.parse(bytes)
  const benchmark = await json(spec.benchmark), clock = await json(benchmark.chartInputs)
  const siteInputs = await json(clock.site), receipt = await json(spec.siteAPI)
  await verified(spec.official.file,spec.official.sha256)
  const facts = JSON.parse(await readFile('internal/httpapi/pine_twse_block_history.json','utf8'))['00981A']
  for (const row of receipt) {
    const fact=facts.find(f=>f.date===row.date)
    assert.ok(fact&&row.volume===fact.total&&row.non_block_volume===fact.total-fact.single-fact.basket,row.date)
  }
  const feed = await siteFeed(siteInputs,null,receipt)
  try {
    const market = {symbol:spec.symbol,timeframe:spec.timeframe,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const peer = {symbol:spec.peer,session:spec.session}, peerInfo = await feed.lookupSymbolInfo(spec.peer)
    const dailyRef = siteInputs.captures.find(c=>c.symbol===spec.peer && c.timeframe==='1D')
    const [dailyRows,weekRows,days,earlier,siteMain,siteD,siteW] = await Promise.all([capture(dailyRef),
      exportRows(benchmark.weeklyInputs),clockBars(clock.clock),clockBars(clock.warmup),feed.loadRange(market,{}),
      feed.loadRange({...peer,timeframe:'1D'},{}),feed.loadRange({...peer,timeframe:'1W'},{})])
    const end = dailyRef.columns.indexOf('TR6_end'), shares = dailyRef.columns.indexOf('TR6_volume')
    assert.ok(end>=0 && shares>=0)
    const nativeD = dailyRows.map(({bar,values})=>({...bar,closeTime:values[end],volume:values[shares]}))
    const cutoff = Date.parse(spec.cutoff+'T23:59:59.999+08:00')
    const nativeW = weekRows.map(({bar,values:[closeTime,volume]})=>({...bar,closeTime,volume,forming:closeTime>cutoff}))
    const prior = earlier.filter(b=>b.time<days[0].time).slice(-5)
    assert.equal(prior.length,5)
    const chart = [...prior,...days]
    const siteChart = siteMain.filter(b=>b.time>=chart[0].time && b.time<=chart.at(-1).time)
    assert.equal(chart.length,siteChart.length)
    assert.ok(chart.every((b,i)=>sameBar(b,siteChart[i])&&!siteChart[i].forming))
    const daily = index(siteD), weekly = index(siteW), nativeDay = index(nativeD), nativeWeek = index(nativeW)
    assert.deepEqual([...weekly.keys()],[...nativeWeek.keys()])
    assert.deepEqual(nativeD.map(b=>b.time),siteD.filter(b=>b.time>=nativeD[0].time&&b.time<=nativeD.at(-1).time).map(b=>b.time))
    const dailyDifferences = []
    for (const b of nativeD) {
      const local = daily.get(b.time)
      assert.ok(sameOHLC(b,local) && b.closeTime===local.closeTime && !local.forming)
      if (b.volume!==local.volume) {
        const fact = facts.find(f=>f.date===dayKey(b.time))
        assert.ok(fact && fact.total-fact.single-fact.basket===local.volume)
        dailyDifferences.push({date:fact.date,time:b.time,official:fact,site:local.volume,native:b.volume})
      }
    }
    const weeklyDifferences = []
    const covered = nativeW.filter(b=>b.time>=nativeD[0].time)
    for (const b of covered) {
      const local=weekly.get(b.time), children=nativeD.filter(d=>d.time>=b.time&&d.time<b.closeTime)
      assert.ok(children.length && children.at(-1).time<=cutoff && b.forming===local.forming)
      assert.ok(sameOHLC(b,local) && b.closeTime===local.closeTime)
      assert.equal(children.reduce((sum,d)=>sum+d.volume,0),b.volume)
      assert.equal(children.reduce((sum,d)=>sum+daily.get(d.time).volume,0),local.volume)
      if (b.volume!==local.volume) weeklyDifferences.push({time:b.time,native:b.volume,site:local.volume,
        sourceDates:children.filter(d=>daily.get(d.time).volume!==d.volume).map(d=>dayKey(d.time))})
    }
    const report = {fixture,fixture_sha256:sha(bytes),cutoff:spec.cutoff,chartBars:days.length,peerDays:nativeD.length,
      auditedWeeks:covered.length,formingWeeks:covered.filter(b=>b.forming).map(b=>b.time),dailyDifferences,weeklyDifferences,
      siteAPI:spec.siteAPI,official:spec.official,cases:[],benchmark:[]}
    const feeds = {}
    for (const [lane,d,w] of [['native',nativeD,nativeW],['site',siteD,siteW]]) {
      feeds[lane]=[['D',d],['W',w]].flatMap(([tf,bars])=>[tf,'1'+tf].map(timeframe=>
        ({symbol:peer.symbol,timeframe,bars,symbolInfo:peerInfo})))
    }
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for (const [test,refs] of [['volume',spec.captures],['benchmark',benchmark.captures]]) {
        for (const ref of refs) {
          const rows = await exportRows(ref), columns=ref.columns
          assert.equal(rows.length,days.length)
          assert.ok(rows.every(({bar,values},i)=>sameOHLC(bar,days[i]) && values[0]===days[i].volume))
          const excluded = new Map()
          for (const [i,{bar,values}] of rows.entries()) {
            if (test==='volume') {
              // The chart export identifies the ETF bars actually selected by TradingView, including sparse gaps_on.
              const ds=values[columns.indexOf('Day time')]
              assert.ok(nativeDay.has(ds))
              const ws=['Week time','Prior week time','Closed week time'].filter(c=>columns.includes(c))
                .map(c=>values[columns.indexOf(c)]).filter(time=>time!==null)
              assert.ok(ws.every(stamp=>nativeWeek.has(stamp)))
              if (!sameBar(nativeDay.get(ds),daily.get(ds)) || ws.some(stamp=>!sameBar(nativeWeek.get(stamp),weekly.get(stamp))))
                excluded.set(bar.time,'different daily or weekly ETF volume')
            } else {
              // Same conservative lookback as the original price benchmark. The partial week now has matching OHLCV at cutoff.
              const current=nativeW.findLastIndex(b=>b.time<=bar.time),old=nativeW.findLastIndex(b=>b.time<=chart[i].time)
              const start=Math.min(current-5,old-2)
              assert.ok(start>=0)
              if (nativeW.slice(start,current+1).some(b=>!sameBar(b,weekly.get(b.time))))
                excluded.set(bar.time,'different ETF weekly volume within lookback')
            }
          }
          const source=(await verified(ref.program,ref.source_sha256)).toString('utf8')
          const sample={version:ref.version,program:ref.program,excluded:[...excluded.keys()]}
          for (const lane of test==='volume'?['native','site']:['site']) {
            const run=await executeChart(page,source,lane==='native'?chart:siteChart,market,false,columns,feeds[lane],[],
              'static',{},[],{reads:true,fullDiagnostic:true})
            sample[lane]=compare(run,rows,columns,lane==='native'?new Map():excluded)
            if(lane==='site') {
              sample.allInputs=compare(run,rows,columns,new Map())
              if(test==='volume'&&run.status==='model')
                sample.inputDifferences=traceVolumeDifferences(run,rows,columns,nativeDay,nativeWeek,daily,weekly)
            }
          }
          report[test==='volume'?'cases':'benchmark'].push(sample)
        }
      }
    })
    report.passed=report.cases.concat(report.benchmark).every((c,i)=>{
      const ref=(i<6?spec:benchmark).captures[i%6]
      return c.site.status==='model'&&c.site.totals?.compared===(days.length-c.excluded.length)*ref.columns.length&&
        c.site.totals.differences===0&&(i>=6?c.allInputs.totals.differences===0:
        c.native.status==='model'&&c.native.totals.compared===days.length*ref.columns.length&&c.native.totals.differences===0&&
        c.inputDifferences.length===c.allInputs.totals.differences&&c.inputDifferences.every(d=>d.explained))
    })
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,cases:report.cases.map(c=>[c.version,c.native.totals,c.site.totals,c.allInputs.totals]),
      benchmark:report.benchmark.map(c=>c.site.totals)}))
    if(!report.passed)process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
