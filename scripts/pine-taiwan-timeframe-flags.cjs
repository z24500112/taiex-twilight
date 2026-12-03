// node --experimental-strip-types scripts/pine-taiwan-timeframe-flags.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {capture,input,sameOHLC,sha} = require('./pine-taiwan-price-sources.cjs')
const {readReference} = require('./pine-taiwan-peer-prices.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')
const {index,readOutput,compareRepeat,inputAudit,peerFeeds,equalExport} = require('./pine-taiwan-volume-history.cjs')
const {executeChart,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixtureName = 'pine-tv-taiwan-timeframe-flags-20261126.json'
const cutoffTime = date => Date.parse(date+'T23:59:59.999+08:00')
async function packedData(ref) {
  const data = await input(ref.file)
  assert.equal(sha(data),ref.packed_sha256)
  return JSON.parse(gunzipSync(data))
}

async function recentFeed(fixture,base) {
  const ref = fixture.recent
  const [recent,stock,peer] = await Promise.all([packedData(ref),packedData(ref.baseline),readReference(ref.peerBaseline)])
  const nextDays = ['2026-11-25','2026-11-26']
  for (const symbol of ['2330','00662']) assert.deepEqual(recent.prices[symbol].map(p=>p.date), nextDays)
  assert.equal(recent.cutoff,nextDays[1])
  assert.ok(recent.minutes.every(row=>nextDays.includes(row.date) && row.source==='official' && !row.forming))
  const prices = base.prices['00662'].map(p=>p.date===peer.cutoff ? peer.prices[0] : p)
  const snapshot = await openHaltReplayFeed(fixture,{asOf:recent.cutoff,stockMinutes:{1:recent.minutes},
    stockPrices:[...stock.prices,...recent.prices['2330']],etfPrices:[...prices,...recent.prices['00662']]})
  return {feed:snapshot.feed,cutoff:recent.cutoff}
}

function compare(run, program, output, chart, peers, site, cutoff) {
  const result = {status:run.status,checks:{},excluded:{}}
  if(run.status !== 'model') return {...result,message:run.message}
  for (const name of program.columns) {
    const [prefix,field] = name.split('_'), scope = prefix.startsWith('EF') ? 'C' : field, col = output.columns.indexOf(name)
    const clock = output.columns.indexOf(prefix+'_'+scope+'_time')
    const points = new Map(run.plots[name]?.map(p=>[p.time,p.value]))
    assert.ok(col >= 0 && (scope==='C' || clock >= 0))
    for(const {bar,values} of output.rows) {
      const main = chart.native.bars[chart.native.positions.get(bar.time)]
      const local = chart.site.bars[chart.site.positions.get(bar.time)]
      let reason
      if(!sameOHLC(bar,main)) reason='different or unavailable native chart input'
      else if(main.closeTime>cutoff) reason='after analysis cutoff'
      else if(site && (!sameBar(main,local)||local.forming)) reason='different or unavailable site chart input'
      else if(scope!=='C') {
        const peer = peers[scope], time = values[clock]
        const ref = peer.native.bars[peer.native.positions.get(time)], other = peer.site.bars[peer.site.positions.get(time)]
        if(main.time<peer.first || main.closeTime>peer.last || !ref) reason='outside confirmed peer history'
        else if(site && (!sameBar(ref,other)||other.forming)) reason='different or unavailable site peer input'
      }
      if(reason) {
        const excluded = result.excluded[name] ??= {}
        excluded[reason] = (excluded[reason]??0)+1
        continue
      }
      assert.ok(points.has(bar.time),name+' '+bar.time)
      record(result.checks,name,bar.time,values[col],points.get(bar.time),equalExport)
    }
  }
  result.totals = totals(Object.values(result.checks))
  return result
}

async function main() {
  const [dist,dest] = process.argv.slice(2)
  assert.ok(dist && dest)
  const bytes = await input(fixtureName), fixture = JSON.parse(bytes)
  const base = await openHaltReplayFeed(fixture)
  const recent = await recentFeed(fixture,base)
  try {
    assert.deepEqual(base.hashes,fixture.site)
    const sources = {}
    const programs = [...Object.entries(fixture.programs),...Object.entries(fixture.earlyPrograms).map(([v,p])=>['early'+v,p])]
    for(const [v,program] of [...programs,['diagnostic',fixture.diagnostic]]) {
      const code = await input(program.file)
      assert.equal(sha(code),program.sha256)
      sources[v] = code.toString('utf8')
    }
    const report = {fixture:fixtureName,fixture_sha256:sha(bytes),site_sha256:base.hashes,recent:fixture.recent,
      chartInputs:{},peerInputs:{},repeats:[],cases:[]}
    const peers = new Map()
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.captures) {
        const {timeframe,window} = spec, useRecent = timeframe==='1' && !window
        const {feed,cutoff:day} = useRecent ? recent : {feed:base.feed,cutoff:fixture.cutoff}
        const cutoff = cutoffTime(day), market = marketOf({...fixture,timeframe})
        if(!peers.has(day)) {
          const peer = await peerFeeds(fixture,feed,cutoff)
          peers.set(day,peer);report.peerInputs[day]=peer.audit
        }
        const peer = peers.get(day)
        const [output,site,symbolInfo] = await Promise.all([readOutput(fixture,spec),
          feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{}),feed.lookupSymbolInfo(fixture.symbol)])
        const earlyCapture = !window && fixture.earlyCaptures.find(c=>c.timeframe===timeframe)
        const earlyOutput = earlyCapture && {columns:earlyCapture.columns,rows:await capture(earlyCapture)}
        for(const repeat of fixture.repeats.filter(c=>!window && c.timeframe===timeframe))
          report.repeats.push(await compareRepeat(fixture,repeat,output))
        const end = output.columns.indexOf('TF6_C_end'), vol = output.columns.indexOf('TF6_C_volume')
        const bars = output.rows.map(({bar,values})=>({...bar,closeTime:values[end],volume:values[vol]}))
        assert.ok(bars.every(b=>b.closeTime>b.time && Number.isFinite(b.volume)))
        const chart = {native:index(bars),site:index(site)}
        const replay = {native:bars.filter(b=>b.closeTime<=cutoff),
          site:site.filter(b=>b.time>=spec.first && b.time<=spec.last && b.closeTime<=cutoff)}
        const selected = !window ? output : {...output,rows:output.rows.filter(({bar})=>bar.time>=window.start && bar.time<=window.end)}
        const selectedBars = !window ? replay.native : replay.native.filter(b=>b.time>=window.start && b.time<=window.end)
        if(window) assert.ok(selectedBars.length && selected.rows.length===selectedBars.length)
        report.chartInputs[window?spec.file:timeframe] = {cutoff:day,...inputAudit(index(selectedBars),chart.site)}
        if(timeframe==='1D') {
          const run = await executeChart(page,sources.diagnostic,replay.native,market,false,[],peer.feeds.native,[],
            'static',{},[],{fullDiagnostic:true})
          report.diagnostic = {status:run.status,message:run.message??null,expected:fixture.diagnostic.message}
        }
        for(const [id,program] of programs) {
          const early = id.startsWith('early')
          if(early ? !earlyOutput : !spec.versions.includes(Number(id))) continue
          const sample = {timeframe,version:Number(early?id.slice(5):id),program:id,cutoff:day}
          if(window) sample.capture=spec.file
          for(const lane of ['native','site']) {
            const onSite = lane==='site'
            const run = await executeChart(page,sources[id],replay[lane],onSite ? {...market,symbolInfo} : market,
              false,program.columns,peer.feeds[lane],[],'static',{},[],{fullDiagnostic:true})
            sample[lane] = compare(run,program,early?earlyOutput:selected,chart,peer.markets,onSite,cutoff)
          }
          report.cases.push(sample)
          console.log(timeframe,id,JSON.stringify([sample.native.totals??sample.native.message,sample.site.totals??sample.site.message]))
        }
      }
    })
    report.summary = Object.fromEntries(['native','site'].map(lane=>[lane,{
      models:report.cases.filter(c=>c[lane].status==='model').length,
      ...totals(report.cases.flatMap(c=>Object.values(c[lane].checks)))
    }]))
    await writeFile(dest,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary:report.summary,diagnostic:report.diagnostic}))
    const expected = fixture.captures.reduce((n,c)=>n+c.versions.length,0) + fixture.earlyCaptures.length*Object.keys(fixture.earlyPrograms).length
    if(Object.values(report.summary).some(s=>s.models!==expected || s.differences) ||
      report.repeats.some(r=>r.differences||r.differentQuotes||!r.overlap) ||
      report.diagnostic.status==='model' || !report.diagnostic.message?.includes("Undeclared identifier 'timeframe.isticks'")) process.exitCode=1
  } finally { recent.feed.destroy();base.feed.destroy() }
}
main().catch(e=>{console.error(e);process.exitCode=1})
