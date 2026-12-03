const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-script-names-20261202.json'
const fields = ['time','closeTime','open','high','low','close','volume']

function reference(line, ref) {
  const [prefix,symbol,frame,...values] = line.split('|')
  assert.equal(prefix,ref.source === 'scopes' ? 'SC' : 'ID')
  assert.equal(symbol,ref.symbol)
  assert.equal(frame,ref.timeframe)
  assert.equal(values.length,ref.source === 'scopes' ? 14 : 31)
  const bar = Object.fromEntries(fields.map((name,i) => [name,Number(values[i])]))
  assert.ok(Object.values(bar).every(Number.isFinite) && bar.closeTime>bar.time)
  return bar
}

function compare(expected, actual, bars, native, ref, closedOnly) {
  const messages = pineMessages(actual.logs,/^(?:ID|SC)\|/)
  const byTime = new Map(messages.map(line => [Number(line.split('|')[3]),line]))
  assert.equal(byTime.size,messages.length)
  const window = bars.slice(-expected.length), input = new Map(window.map((bar,i) => [bar.time,i]))
  const compared=[], excluded=[], differences=[]
  for (const [i,bar] of native.entries()) {
    const ordinal = input.get(bar.time), site = window[ordinal]
    let reason
    if (!site) reason = 'missing chart bar'
    else if (closedOnly && (site.forming || site.missing || bar.closeTime>Date.parse(ref.downloaded))) reason = 'incomplete chart bar'
    else {
      const diff = fields.filter(key => site[key]!==bar[key])
      if (diff.length) reason = 'chart '+diff.join('+')
      else if (ref.source==='declared') {
        // The only external dependency beyond this candle is the preceding
        // close, via color_red[1]. The initial bar must read na on both sides.
        const previous=window[ordinal-1]
        if ((i===0)!==(ordinal===0) || i>0 && (previous.time!==native[i-1].time ||
            previous.close!==native[i-1].close || closedOnly && (previous.forming || previous.missing)))
          reason='different preceding bar'
      }
    }
    if (reason) {excluded.push({time:bar.time,reason});continue}
    compared.push(bar.time)
    if (byTime.get(bar.time)!==expected[i])
      differences.push({time:bar.time,expected:expected[i],actual:byTime.get(bar.time)??null})
  }
  return {status:actual.status,...(actual.message&&{message:actual.message}),rows:messages.length,
    output_sha256:sha(JSON.stringify(messages)),compared,excluded,differences}
}

async function main() {
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out,'Usage: pine-taiwan-script-names.cjs PREVIEW REPORT')
  const raw=await input(fixture),spec=JSON.parse(raw),stock=JSON.parse(await verified(spec.site))
  const base=JSON.parse(await verified(stock.base)),packed=await verified(stock.api.verified)
  const response=gunzipSync(packed),api=JSON.parse(response)
  assert.equal(sha(response),stock.api.verified.response_sha256)
  assert.equal(api.input_sha256,sha(await verified(base.inputs)))
  const calendars=JSON.parse(gunzipSync(await verified(spec.periodCalendars)))
  assert.equal(calendars.input_sha256,api.input_sha256)
  const responses={...api.responses,...calendars.responses}
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const feed=createPineFeed(spec.through,async path=>{
    assert.ok(Object.hasOwn(responses,path),'Uncaptured site request '+path)
    return responses[path]
  })
  const sources=new Map(await Promise.all(Object.entries(spec.sources).map(async ([id,ref])=>[id,(await verified(ref)).toString('utf8')])))
  const diagnostics=JSON.parse(await verified(spec.diagnostics))
  const {nameBaseline,formatNativeNameDiagnostic}=await import('../../scripts/pine-script-names.mjs')
  const before=JSON.parse(gunzipSync(await verified(nameBaseline)))
  assert.equal(before.fixture_sha256,sha(raw))
  const report={fixture,fixture_sha256:sha(raw),site:spec.site,periodCalendars:spec.periodCalendars,before:nameBaseline,examples:[],diagnostics:[]}
  const calendar=Object.groupBy(api.responses['/pine-calendar?from=2026-01-01&to=2026-12-31'].items,r=>r.date.slice(0,4))
  try {
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      const run=(source,bars,market)=>executeChart(page,source,bars,market,false,[],[],[],'static',{},[],{logs:true,fullDiagnostic:true,calendars:calendar})
      let daily
      for (const ref of spec.captures) {
        const csv=gunzipSync(await verified(ref))
        assert.equal(sha(csv),ref.csv_sha256)
        const lines=messagesFromCSV(csv.toString('utf8')),native=lines.map(line=>reference(line,ref))
        assert.deepEqual([native.length,native[0].time,native.at(-1).time],[ref.rows,ref.first,ref.last])
        assert.ok(native.every((row,i)=>!i||native[i-1].time<row.time))
        const cfg={symbol:ref.symbol,timeframe:ref.timeframe,session:spec.session},bars=await feed.loadRange(cfg,{})
        const market={...cfg,symbolInfo:await feed.lookupSymbolInfo(ref.symbol)}
        const control=compare(lines,await run(sources.get(ref.source),native,market),native,native,ref,false)
        const site=compare(lines,await run(sources.get(ref.source),bars,market),bars,native,ref,true)
        report.examples.push({id:ref.id,csv_sha256:ref.csv_sha256,control,site})
        if (ref.id==='2330-1D') daily={market,bars}
      }
      for (const {id,markers} of diagnostics) {
        const actual=await run(sources.get(id),daily.bars,daily.market)
        const expected=[...new Set(markers.map(formatNativeNameDiagnostic))]
        const matched=expected.map(m=>actual.status==='diagnostic'&&!actual.prepared&&actual.message?.includes(m))
        report.diagnostics.push({id,status:actual.status,prepared:actual.prepared,message:actual.message??null,matched})
      }
    })
  } finally {feed.destroy()}
  await writeFile(out,JSON.stringify(report)+'\n')
  assert.deepEqual(report.examples,before.examples,'A legal user declaration changed the original chart outputs')
  for (const r of report.examples) console.log(r.id,r.control.status,r.control.differences.length,r.site.compared.length,r.site.differences.length)
  for (const d of report.diagnostics.filter(d=>!d.matched.every(Boolean))) console.log(d.id,d.status,d.message?.slice(0,140))
  for (const r of report.examples) {
    assert.equal(r.control.status,'model',r.id)
    assert.equal(r.control.rows,spec.calcBarsCount)
    assert.equal(r.control.differences.length,0,r.id)
    assert.equal(r.site.status,'model',r.id)
    assert.equal(r.site.differences.length,0,r.id)
  }
  assert.ok(report.diagnostics.every(d=>d.matched.every(Boolean)),'Unmatched native compiler diagnostics are preserved in the report')
}

if(require.main===module)main().catch(err=>{console.error(err);process.exitCode=1})
