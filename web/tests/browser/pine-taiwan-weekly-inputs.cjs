// node --experimental-strip-types web/tests/browser/pine-taiwan-weekly-inputs.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {input, sha, verified, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart} = require('./pine-test-browser.cjs')
const {observations, compare} = require('./pine-taiwan-signed-volume.cjs')
const {byTime, sameBar} = require('./pine-taiwan-financial-precision.cjs')

const fixture = 'pine-tv-taiwan-weekly-inputs-20261129.json'
const peer = 'TWSE_DLY:2317'
const prices = ['open', 'high', 'low', 'close']
const id = (symbol, timeframe) => symbol + '/' + timeframe
const nativeRows = (ref, titles) => observations({...ref, firstOrdinal:0, lastOrdinal:ref.activeRows-1}, titles)

// Read the observed child candles, including their clocks and volume. The
// native weekly chart's own OHLC comes from the chart export's base columns.
function weeklyInputs(rows, titles) {
  const days = [], groups = new Map()
  for (const {bar, values} of rows) {
    const get = key => values[titles.indexOf('WI '+key)]
    for (const field of prices) assert.equal(get(field), bar[field])
    const count = get('days'), children = []
    assert.ok(Number.isInteger(count) && count > 0 && count <= 6)
    for (let slot=0; slot<6; slot++) {
      const fields = ['time','end',...prices,'volume'].map(f => get(slot+' '+f))
      if (slot >= count) {
        assert.ok(fields.every(v => v === null))
        continue
      }
      assert.ok(fields.every(Number.isFinite))
      const [time, closeTime, open, high, low, close, volume] = fields
      assert.ok(time >= bar.time && closeTime > time && closeTime <= bar.closeTime)
      assert.ok(!days.length || days.at(-1).closeTime <= time)
      const child = {time, closeTime, open, high, low, close, volume, forming:false}
      children.push(child)
      days.push(child)
    }
    groups.set(bar.time, children)
    const aggregate = [children[0].open, Math.max(...children.map(b=>b.high)),
      Math.min(...children.map(b=>b.low)), children.at(-1).close]
    assert.deepEqual(prices.map(f=>get('from '+f)), aggregate)
  }
  return {days, groups}
}

function inventory(rows, titles, market, children, dailyMarket) {
  const site = byTime(market.bars), siteDays = byTime(dailyMarket.bars)
  const indexes = new Map(market.bars.slice(-rows.length).map((b,i)=>[b.time,i]))
  const inputs = {matched:[], matchedCandles:[], unmatched:[], dailyCount:0, pricesOffCent:0, dailyAggregateOffCent:0}
  for (const {bar,values} of rows) {
    const parent = site.get(bar.time), days = children.groups.get(bar.time)
    const sameChildren = days.filter(d => sameBar(d,siteDays.get(d.time))).length
    const physical = dailyMarket.bars.filter(d => d.time>=bar.time && d.time<bar.closeTime)
    const sameIndex = indexes.get(bar.time)===values[0]
    const sameCandles = sameBar(parent,bar) && !bar.forming && !parent.forming &&
      sameChildren===days.length && physical.length===days.length
    if (sameCandles) inputs.matchedCandles.push(bar.time)
    if (sameCandles && sameIndex) inputs.matched.push(bar.time)
    else inputs.unmatched.push({time:bar.time, nativeDays:days.length, siteDays:physical.length, sameDays:sameChildren,
      sameBar:sameBar(parent,bar), sameIndex, forming:bar.forming||parent?.forming===true})
    inputs.dailyCount+=days.length
    inputs.pricesOffCent+=prices.filter(f=>values[titles.indexOf('WI offset '+f)]!==0).length
    inputs.dailyAggregateOffCent+=prices.filter(f=>values[titles.indexOf('WI from offset '+f)]!==0).length
  }
  return inputs
}

// Trace every raw monthly discrepancy through the original script's field,
// the independent cross-stock probe, and the independently exported 2317 bars.
function traceBox(rows, titles, result, peerRows, peerTitles, weeks, domesticWeeks) {
  const fields = {'PX peer high':'high','PX peer low':'low','PX peer close':'close',
    'PX top':'high','PX bottom':'low','PX copy top':'close'}
  const traces = []
  for (const [title,stats] of Object.entries(result.columns)) {
    for (const [i,actual] of stats.changes??[]) {
      const {bar,values} = rows[i], probe = peerRows[i]
      assert.equal(probe.bar.time, bar.time)
      const field = fields[title], week = values[titles.indexOf('PX peer start')]
      assert.ok(field, title)
      if (title==='PX copy top') assert.equal(values[titles.indexOf('PX copy right')],week)
      const end = values[titles.indexOf('PX peer end')]
      const read = key => probe.values[peerTitles.indexOf('WP prior '+key)]
      const native = weeks.get(week), site = domesticWeeks.get(week)
      assert.deepEqual([read('time'),native?.time,site?.time,read('end'),native?.closeTime,site?.closeTime],
        [week,week,week,end,end,end])
      const expected = values[titles.indexOf(title)]
      assert.deepEqual([expected, read(field), native[field], site[field]], [expected,expected,expected,actual])
      assert.notEqual(expected,actual)
      traces.push({bar:bar.time,title,field,week,end,site:actual,native:expected,offset:read(field+' offset')})
    }
  }
  return traces
}

async function main() {
  const [preview, output] = process.argv.slice(2)
  assert.ok(preview && output)
  const raw = await input(fixture), spec = JSON.parse(raw)
  const previous = JSON.parse(await verified(spec.previousBox))
  const base = JSON.parse(await verified(spec.marketFixture))
  const calendar = JSON.parse(await verified(base.calendar))
  const sources = {}, captures = new Map(), requests = new Map()
  for (const [name,ref] of Object.entries(spec.sources)) sources[name] = (await verified(ref)).toString('utf8')
  for (const c of spec.captures) {
    captures.set(c.id, await nativeRows(c,spec.titles[c.source]))
    for (const timeframe of [c.timeframe,'1D']) requests.set(id(c.symbol,timeframe),{symbol:c.symbol,timeframe})
  }
  const old = previous.captures.find(c=>c.id===spec.previousBox.capture)
  const original = await nativeRows(old,spec.titles.box)
  const comparable = rows => rows.map(({bar,values})=>[bar.time,bar.closeTime,...prices.map(f=>bar[f]),bar.volume,...values])
  const repeats = {}
  for (const c of spec.captures.filter(c=>c.repeatOf || c.source==='box')) {
    const other = c.repeatOf ? captures.get(c.repeatOf) : original
    const captured = comparable(captures.get(c.id))
    assert.deepEqual(captured,comparable(other),c.id)
    repeats[c.id] = {comparedTo:c.repeatOf??old.file, rows:captured.length, digest:sha(JSON.stringify(captured))}
  }
  const feeds = await siteMarkets(spec,spec.market,null,[...requests.values()],{calendar,allowForming:true})
  const markets = new Map(feeds.map(m=>[id(m.symbol,m.timeframe),m]))
  const nativeWeekly = captures.get('weekly-2317-1W').map(r=>r.bar)
  const weeks = byTime(nativeWeekly), domesticWeek = markets.get(id(peer,'1W'))
  const report = {fixture,fixture_sha256:sha(raw),market:spec.market,repeats,cases:[],directDaily:{}}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for (const ref of spec.captures) {
      const {symbol,timeframe,source} = ref, rows = captures.get(ref.id), titles = spec.titles[source]
      const m = markets.get(id(symbol,timeframe))
      const run = (chart, feed) => executeChart(page,sources[source],chart.bars,chart,false,titles,feed,[],'static',{},[],
        {seriesTitles:true,fullDiagnostic:true,plotRange:[ref.first,ref.last]})
      const site = await run(m, feeds)
      const item = {id:ref.id, csv_sha256:ref.csv_sha256, site:compare(site,titles,rows)}
      const nativeChart = {...m,bars:rows.map(r=>r.bar)}
      if (source==='weekly') {
        const children = weeklyInputs(rows,titles)
        const daily = markets.get(id(symbol,'1D'))
        item.inputs = inventory(rows,titles,m,children,daily)
        // Only the echoed bar_index depends on the history before this week.
        // Every remaining expression uses the current candle or its own days.
        const eligible = new Set(item.inputs.matched), candles = new Set(item.inputs.matchedCandles)
        item.aligned = compare(site,titles,rows.filter(r=>candles.has(r.bar.time)),
          new Map([['WI index',rows.filter(r=>eligible.has(r.bar.time))]]))
        // This lane measures computation on the recorded inputs. Its child
        // slots are the recorded request data, so site equality is kept separate.
        const childFeed = {...daily,bars:children.days}
        const replay = await run(nativeChart,[childFeed,nativeChart])
        item.recorded = compare(replay,titles,rows)
        const direct = captures.get('weekly-'+symbol.split(':')[1]+'-1D')
        if (timeframe==='1W' && !ref.repeatOf && direct) {
          const map = byTime(children.days), aligned = direct.filter(r=>sameBar(r.bar,map.get(r.bar.time)))
          report.directDaily[symbol]={direct:direct.length,same:aligned.length,first:direct[0].bar.time,last:direct.at(-1).bar.time}
        }
      } else {
        // For both the box and price probe, the remote bars come solely from
        // the separate 2317 chart's base OHLC and direct volume/clock plots.
        const remote = {...domesticWeek,bars:nativeWeekly}
        const replay = await run(nativeChart,[remote,nativeChart])
        item.nativeInputs = compare(replay,titles,rows)
        const host = byTime(m.bars)
        item.host = {same:[],different:[],forming:[]}
        for (const {bar} of rows) {
          const siteBar = host.get(bar.time)
          item.host[sameBar(bar,siteBar)?'same':'different'].push(bar.time)
          if (bar.forming || siteBar?.forming) item.host.forming.push(bar.time)
        }
        const fixedHost = await run(m,[remote,m])
        item.nativePeerOnly = compare(fixedHost,titles,rows)
        if (source==='box') item.trace = traceBox(rows,titles,item.site,captures.get('peer-2330-1M'),spec.titles.peer,
          weeks,byTime(domesticWeek.bars))
      }
      report.cases.push(item)
      console.log(ref.id, 'site',item.site.differences??item.site.message,
        'recorded', (item.recorded??item.nativeInputs).differences??(item.recorded??item.nativeInputs).message,
        'matched candles', item.inputs?.matchedCandles.length??'-')
    }
  })
  await writeFile(output,JSON.stringify(report)+'\n')
  for (const c of report.cases) {
    assert.equal(c.site.status,'model',c.id)
    for (const result of [c.nativeInputs,c.nativePeerOnly,c.recorded,c.aligned].filter(Boolean)) {
      assert.equal(result.status,'model',c.id)
      assert.equal(result.differences,0,c.id)
    }
    if (c.trace) assert.equal(c.trace.length,c.site.differences,c.id)
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
