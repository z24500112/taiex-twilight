// node --experimental-strip-types scripts/pine-taiwan-true-range.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {index,inputAudit} = require('./pine-taiwan-volume-history.cjs')
const {executeChart,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixtureName = 'pine-tv-taiwan-true-range-20261126.json'
const absoluteTolerance = 1e-12
const equal = (a,b) => a===b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=absoluteTolerance)

async function siteFeed(fixture, reference, etfReceipt = []) {
  const {createPineFeed} = await import('../web/src/pine-feed.ts')
  const data = {}
  for(const [key,ref] of Object.entries(fixture.site)) {
    const raw = await input(ref.file)
    assert.equal(sha(raw),ref.sha256,ref.file)
    data[key] = JSON.parse(ref.file.endsWith('.gz') ? gunzipSync(raw) : raw)
  }
  const stockDays = new Map(data.stockHistory.prices.map(p=>[p.date,p]))
  for(const row of [...data.oldVolumes,...data.recentVolumes]) stockDays.set(row.date,row)
  const etfDays = new Map(data.etf.prices.map(row=>[row.date,row]))
  for(const row of etfReceipt) {
    const saved = etfDays.get(row.date)
    assert.equal(row.symbol,'00981A')
    assert.ok(saved && ['open','high','low','close','market','source'].every(field=>saved[field]===row[field]))
    assert.equal(row.volume,saved.source_volume)
    assert.equal(row.volume_basis,'twse_non_block')
    etfDays.set(row.date,row)
  }
  const prices = {'2330':[...stockDays.values()], '00981A':[...etfDays.values()]}
  const instruments = {'2330':data.stock.instrument.find(i=>i.symbol==='2330'),'00981A':data.etf.instrument}
  if (reference) {
    assert.equal(reference.date,fixture.cutoff)
    const row = instruments[reference.symbol]
    assert.ok(row && row.kind===reference.kind && row.market===reference.market)
    instruments[reference.symbol] = {...row,pine_reference_price:reference.officialReference ?? reference.priorClose}
  }
  assert.equal(data.etf.prices[0].date,data.etf.instrument.listed_on)
  assert.deepEqual(data.minutePeriods.source,fixture.site.recent)
  const latest = data.minutePeriods.minutes
  const minutes = Object.fromEntries(Object.entries(data.stock.minutes).map(([period,rows])=>{
    const current = latest[period]
    assert.ok(current.length && current[0].date===data.minutePeriods.dates[0])
    return [period,[...rows.filter(row=>row.date<current[0].date),...current]]
  }))
  return createPineFeed(fixture.cutoff,async url=>{
    const {pathname,searchParams:q} = new URL(url,'http://localhost')
    const [,kind,code,sub] = pathname.split('/')
    if(kind==='instruments') return instruments[code]
    if(kind==='prices') return {items:prices[code].filter(row=>row.date<=q.get('end'))}
    if(kind==='pine-calendar') return {items:data.calendar.filter(row=>row.date>=q.get('from')&&row.date<=q.get('to'))}
    if(pathname==='/realtime/candles/2330/date'){
      const through=q.get('date')
      const days=Object.values(minutes).flat().map(row=>row.date).filter(date=>date<=through)
      return {date:days.sort().at(-1)??null}
    }
    if(kind==='realtime' && code==='candles' && sub==='2330')
      return {items:minutes[q.get('interval')].filter(row=>row.date<=q.get('date'))}
    throw Error('Missing site replay data '+url)
  })
}

function compare(run,program,rows,bars,replay,onSite,columns,cutoff) {
  const result = {status:run.status,checks:{},excluded:{},cases:{firstCalculation:0,gap:0,flat:0}}
  if(run.status!=='model') return {...result,message:run.message}
  const local = new Map(replay.map((b,i)=>[b.time,i]))
  const start = program.limit ? Math.max(0,bars.length-program.limit) : 0
  const localStart = program.limit ? Math.max(0,replay.length-program.limit) : 0
  const sameWindow = !program.limit || bars.slice(start).length===replay.length-localStart &&
    bars.slice(start).every((b,i)=>b.time===replay[localStart+i].time)
  const priorColumn = columns.indexOf(program.columns.find(c=>c.endsWith('_previous_close')))
  const volumeColumn = columns.indexOf(program.columns.find(c=>c.endsWith('_volume')))
  const originKnown = priorColumn>=0 && rows[start].values[priorColumn]===null
  const outputs = program.columns.map(name=>({
    name, field:name.slice(name.indexOf('_')+1), column:columns.indexOf(name),
    points:new Map(run.plots[name]?.map(p=>[p.time,p.value]))
  }))
  assert.ok(outputs.every(c=>c.column>=0))
  for(const [i,{bar,values}] of rows.entries()) {
    assert.equal(values[volumeColumn]!==null,i>=start)
    const si = local.get(bar.time)
    const paired = !onSite || (si!==undefined && !replay[si].forming && sameBar(bars[i],replay[si]))
    if(i>=start && paired && sameWindow && bars[i].closeTime<=cutoff) {
      if(i===start && originKnown && (!onSite||si===localStart)) result.cases.firstCalculation++
      if(bars[i].high===bars[i].low) result.cases.flat++
      if(i>start && (!onSite || si>localStart && sameBar(bars[i-1],replay[si-1])) &&
        (bars[i-1].close>bar.high || bars[i-1].close<bar.low)) result.cases.gap++
    }
    for(const {name,field,column,points} of outputs) {
      let reason
      const depth = ['end','volume'].includes(field) ? 0 : /(?:prior|1)$/.test(field) ? 2 : 1
      if(i<start) {
        assert.equal(values[column],null)
        if(!onSite || sameWindow) assert.equal(points.get(bar.time)??null,null,name+' before calculation window')
        continue
      }
      if(bars[i].closeTime>cutoff) reason='period ends after cutoff'
      else if(!sameWindow) reason='different calculation window'
      else if(!paired) reason='different or unavailable site OHLCV or session'
      for(let lag=1;!reason && lag<=depth;lag++) {
        if(i-lag<start) {
          if(!originKnown || (onSite && si-lag>=localStart)) reason='preceding history unavailable or different'
        } else if(onSite && (si-lag<localStart || replay[si-lag].forming || !sameBar(bars[i-lag],replay[si-lag]))) {
          reason='different or unavailable preceding site input'
        }
      }
      if(reason) {
        result.excluded[reason]=(result.excluded[reason]??0)+1
        continue
      }
      const expected = values[column], actual = points.get(bar.time)
      record(result.checks,name,bar.time,expected,actual,equal)
      if(Number.isFinite(expected) && Number.isFinite(actual)) {
        const check=result.checks[name]
        check.maxAbsoluteError=Math.max(check.maxAbsoluteError??0,Math.abs(expected-actual))
      }
    }
  }
  result.totals = totals(Object.values(result.checks))
  return result
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const bytes = await input(fixtureName), fixture = JSON.parse(bytes)
  const feed = await siteFeed(fixture)
  const report = {fixture:fixtureName,fixture_sha256:sha(bytes),absoluteTolerance,cases:[],chartInputs:[],repeats:[],diagnostics:[]}
  try {
    const sources = {}
    for(const [tag,p] of Object.entries({...fixture.programs,...fixture.conditionalPrograms,...fixture.diagnostics})) {
      const source = await input(p.file)
      assert.equal(sha(source),p.sha256,p.file)
      sources[tag]=source.toString('utf8')
    }
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of [...fixture.captures,...fixture.conditionalCaptures]) {
        const {symbol,timeframe,columns} = spec
        const conditional = fixture.conditionalCaptures.includes(spec)
        const programs = conditional ? fixture.conditionalPrograms : fixture.programs
        const market = marketOf({...fixture,...spec,mintick:symbol.endsWith(':2330')?5:0.01})
        if(symbol.endsWith(':00981A')) market.symbolInfo.type='fund'
        const [rows,site,symbolInfo] = await Promise.all([capture(spec),
          feed.loadRange(market,{}),feed.lookupSymbolInfo(symbol)])
        const clock = conditional?'TS6':'TR6'
        const volume = columns.indexOf(clock+'_volume'), end = columns.indexOf(clock+'_end')
        const bars = rows.map(({bar,values})=>({...bar,volume:values[volume],closeTime:values[end]}))
        assert.ok(bars.every(b=>Number.isFinite(b.volume) && b.closeTime>b.time))
        const cutoff=Date.parse(fixture.cutoff+'T23:59:59.999+08:00')
        const audit=inputAudit(index(bars.filter(b=>b.closeTime<=cutoff)),index(site))
        const nativeTail=bars.slice(-32).map(b=>b.time), siteTail=site.slice(-32).map(b=>b.time)
        report.chartInputs.push({file:spec.file,...audit,window32:{
          nativeOnly:nativeTail.filter(t=>!siteTail.includes(t)),siteOnly:siteTail.filter(t=>!nativeTail.includes(t))
        }})
        for(const alternate of fixture.repeats.filter(a=>!conditional && a.symbol===symbol && a.timeframe===timeframe)) {
          const repeated = await capture(alternate)
          assert.deepEqual(alternate.columns,columns)
          assert.deepEqual(repeated,rows,alternate.file)
          report.repeats.push({file:alternate.file,rows:rows.length,fields:rows.length*columns.length})
        }
        if(conditional && timeframe==='1') {
          for(const [tag,p] of Object.entries(fixture.diagnostics)) {
            const run=await executeChart(page,sources[tag],bars,market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
            report.diagnostics.push({tag,status:run.status,message:run.message??null,expected:p.message})
          }
        }
        for(const [tag,p] of Object.entries(programs)) {
          const sample={symbol,timeframe,tag,version:p.version}
          for(const lane of ['native','site']) {
            const onSite=lane==='site', replay=onSite?site:bars
            const run=await executeChart(page,sources[tag],replay,onSite?{...market,symbolInfo}:market,false,p.columns)
            sample[lane]=compare(run,p,rows,bars,replay,onSite,columns,cutoff)
          }
          report.cases.push(sample)
          console.log(symbol,timeframe,tag,...['native','site'].map(k=>JSON.stringify(sample[k].totals??sample[k].message)))
        }
      }
    })
    report.summary=Object.fromEntries(['native','site'].map(lane=>[lane,{
      models:report.cases.filter(c=>c[lane].status==='model').length,...totals(report.cases.flatMap(c=>Object.values(c[lane].checks)))
    }]))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(report.summary)
    if(Object.values(report.summary).some(s=>s.models!==report.cases.length || !s.compared || s.differences) ||
      report.diagnostics.some(d=>d.status!=='diagnostic' || !d.message?.endsWith(d.expected))) process.exitCode=1
  } finally { feed.destroy() }
}
module.exports = {siteFeed}
if (require.main === module) main().catch(e=>{console.error(e);process.exitCode=1})
