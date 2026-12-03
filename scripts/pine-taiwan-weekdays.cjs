// node --experimental-strip-types scripts/pine-taiwan-weekdays.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {executeChart, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {capture, input, sameOHLC, sha} = require('./pine-taiwan-price-sources.cjs')
const {marketOf, sameBar, totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')

const fixtureName = 'pine-tv-taiwan-weekdays-20261126.json'

async function readExport(spec, programs) {
  const columns = spec.programs.flatMap(id => programs[id].columns)
  return {columns, rows:await capture({...spec, columns})}
}

function compareRun(run, columns, samples, volumeColumn, previousColumn) {
  if (run.status !== 'model') return {status:run.status, message:run.message}
  const checks = {}
  for (const [name, expectedIndex] of columns) {
    const points = new Map(run.plots[name]?.map(point => [point.time, point.value]))
    const check = {compared:0, missing:0, differences:0, firstValid:null}
    for (const {row, preceding} of samples) {
      if (name === previousColumn && !preceding) continue
      const expected = row.values[expectedIndex], time = row.bar.time
      if (name === volumeColumn) assert.ok(Number.isFinite(expected))
      const actual = points.get(time)
      check.compared++
      if (expected === null) check.missing++
      else check.firstValid ??= time
      if (points.has(time) && actual === expected) continue
      check.differences++
      check.examples ??= []
      if (check.examples.length < 4) check.examples.push({time,expected,actual:actual??null,present:points.has(time)})
    }
    checks[name] = check
  }
  return {status:'model', checks, totals:totals(Object.values(checks))}
}

function compareRepeat(repeat, current) {
  const indexes = repeat.columns.map(name => current.columns.indexOf(name))
  assert.ok(indexes.every(i => i >= 0))
  const main = new Map(current.rows.map(row => [row.bar.time,row]))
  const result = {bars:0, differentQuotes:0, compared:0, differences:0}
  for (const row of repeat.rows) {
    const other = main.get(row.bar.time)
    if (!other) continue
    if (!sameOHLC(row.bar,other.bar)) {result.differentQuotes++; continue}
    result.bars++
    for (const [i,j] of indexes.entries()) {
      result.compared++
      if (row.values[i] !== other.values[j]) result.differences++
    }
  }
  return result
}

// Exercise rollback and append on the normal worker protocol. The interim
// close-time revision is a regression input. Only the restored, confirmed
// frames have corresponding observations in the native historical export.
async function checkWeeklyRevisions(preview, fixture, feed, sources) {
  const spec = fixture.captures.find(c => c.timeframe === '1W')
  const {rows,columns} = await readExport(spec,fixture.programs)
  const market = marketOf({...fixture,timeframe:'1W'})
  const site = await feed.loadRange(market,{})
  const native = new Map(rows.map(row => [row.bar.time,row]))
  const same = bar => {
    const row = native.get(bar.time)
    return row && !bar.forming && sameBar({...row.bar,volume:row.values[columns.indexOf('WK6_volume')],
      closeTime:row.values[columns.indexOf('WK6_end')]},bar)
  }
  const index = site.findIndex((bar,i) => i>=6 && site[i+1] && site.slice(i-6,i+2).every(same) &&
    bar.closeTime-bar.time>2*86400000)
  assert.ok(index>=6,'Need eight consecutive matching weekly bars')
  const history = site.slice(index-6,index), closed = site[index], next = site[index+1]
  const interim = {...closed,closeTime:closed.closeTime-86400000,forming:true}
  const updates = [{bars:[...history,interim],replayAt:interim.closeTime-100},
    {bars:[...history,closed],replayAt:closed.closeTime},{bars:[...history,closed,next],replayAt:next.closeTime}]
  await withPineBrowser(preview,async (page,runtime) => {
    for (const id of ['TZ4','TZ5','TZ6']) {
      const names = [id+'_trading',id+'_trading_prev']
      const run = await executeChart(page,sources[id],history,market,false,names,[],[],'live',{},updates,
        {frames:true,replayStartAt:history.at(-1).closeTime})
      assert.equal(run.status,'model',run.message)
      assert.equal(run.frames.length,4)
      for (const [frame,bar] of [[2,closed],[3,next]]) for (const name of names) {
        const points = run.frames[frame][fixture.programs[id].columns.indexOf(name)]
        const value = points.find(p => p.time === bar.time)?.value
        assert.equal(value,native.get(bar.time).values[columns.indexOf(name)],name+' at '+bar.time)
      }
      console.log(runtime,id,'confirmed weekly values matched after revision and append')
    }
  })
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const bytes = await input(fixtureName), fixture = JSON.parse(bytes)
  const {programs} = fixture, sources = {}
  for (const [id, spec] of Object.entries(programs)) {
    const source = await input(spec.file)
    assert.equal(sha(source), spec.sha256)
    sources[id] = source.toString('utf8')
  }
  const {feed, hashes} = await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes, fixture.site)
    if (destination === '--check-revisions') {
      await checkWeeklyRevisions(preview,fixture,feed,sources)
      return
    }
    const report = {fixture:fixtureName, fixture_sha256:sha(bytes), site_sha256:hashes, cutoff:fixture.cutoff, cases:[], inputs:[], repeats:[]}
    await withPineBrowser(preview, async (page, runtime) => {
      report.runtime_sha256 = runtime
      for (const spec of fixture.captures) {
        const {timeframe} = spec
        const market = marketOf({...fixture,timeframe})
        const [current,site,symbolInfo] = await Promise.all([readExport(spec,programs),
          feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{}), feed.lookupSymbolInfo(fixture.symbol)])
        const {rows,columns} = current
        const closeIndex = columns.indexOf('WK6_end')
        const volumes = spec.programs.map(id => columns.indexOf(id+'_volume'))
        const chart = rows.map(({bar,values}) => {
          const volume = values[volumes[0]], closeTime = values[closeIndex]
          assert.ok(Number.isFinite(volume) && volumes.every(i => values[i] === volume))
          assert.ok(Number.isSafeInteger(closeTime) && closeTime > bar.time)
          return {...bar,volume,closeTime}
        })
        const siteIndex = new Map(site.map((bar,i) => [bar.time,i]))
        const nativeSamples = rows.map((row,i) => ({row,preceding:i>0}))
        const siteSamples = [], excluded = {outside:0,forming:0,different:0}
        for (const [i,row] of rows.entries()) {
          const j = siteIndex.get(row.bar.time)
          if (j === undefined) excluded.outside++
          else if (site[j].forming) excluded.forming++
          else if (!sameBar(chart[i],site[j])) excluded.different++
          else siteSamples.push({row,preceding:i>0 && j>0 && !site[j-1].forming && sameBar(chart[i-1],site[j-1])})
        }
        report.inputs.push({timeframe,first:spec.first,last:spec.last,native:chart.length,site:siteSamples.length,excluded})
        for (const repeat of fixture.repeats.filter(r => r.timeframe === timeframe)) {
          const other = await readExport(repeat,programs)
          report.repeats.push({file:repeat.file, ...compareRepeat(other,current)})
        }
        for (const [id,program] of Object.entries(programs)) {
          const pairs = program.columns.map(name => [name,columns.indexOf(name)])
          assert.ok(pairs.every(([,i]) => i >= 0))
          const execute = (bars,context) => executeChart(page,sources[id],bars,context,false,program.columns)
          const compare = (run,samples) => compareRun(run,pairs,samples,id+'_volume',id+'_trading_prev')
          const native = compare(await execute(chart,market),nativeSamples)
          const local = compare(await execute(site,{...market,symbolInfo}),siteSamples)
          report.cases.push({id,timeframe,native,site:local})
          console.log(timeframe,id,JSON.stringify([native.totals??native,local.totals??local]))
        }
      }
    })
    report.summary = Object.fromEntries(['native','site'].map(lane => [lane,{
      models:report.cases.filter(c => c[lane].status === 'model').length,
      ...totals(report.cases.flatMap(c => Object.values(c[lane].checks??{})))
    }]))
    await writeFile(destination, JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
  } finally { feed.destroy() }
}

if (require.main === module) main().catch(error => {console.error(error);process.exitCode=1})
