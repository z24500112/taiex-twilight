const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-table-cells-20261202.json'
const fields = ['time','closeTime','open','high','low','close','volume']

async function quoteReferences() {
  const raw = await input(fixture), spec = JSON.parse(raw)
  const csv = JSON.parse(gunzipSync(await verified(spec.logs)))
  const site = JSON.parse(await verified(spec.site))
  const base = JSON.parse(await verified(site.base))
  const baseAPI = gunzipSync(await verified(site.api.verified))
  assert.equal(sha(baseAPI), site.api.verified.response_sha256)
  const api = JSON.parse(baseAPI)
  assert.equal(api.input_sha256, sha(await verified(base.inputs)))
  const extraRaw = gunzipSync(await verified(spec.stockHistory.api))
  assert.equal(sha(extraRaw), spec.stockHistory.response_sha256)
  const extra = JSON.parse(extraRaw)
  assert.equal(extra.input_sha256, sha(await verified(spec.stockHistory.inputs)))
  assert.equal(extra.base_sha256, api.input_sha256)
  assert.equal(extra.through, spec.through)
  const calendars = JSON.parse(gunzipSync(await verified(spec.periodCalendars)))
  assert.equal(calendars.input_sha256, api.input_sha256)
  const responses = {...api.responses,...calendars.responses,...extra.responses}
  const source = (await verified(spec.source)).toString('utf8')
  return {fixture,fixture_sha256:sha(raw),spec,source,csv,responses}
}

function nativeBars(csv, ref) {
  assert.equal(sha(csv),ref.csv_sha256)
  const messages=messagesFromCSV(csv)
  const bars=messages.map(line=>{
    const [tag,symbol,frame,mode,...values]=line.split('|')
    assert.deepEqual([tag,symbol,frame,mode],['TC',ref.symbol,ref.timeframe,ref.inputs[0]])
    assert.equal(values.length,12)
    assert.deepEqual(values.slice(7,10).map(Number),[...ref.inputs.slice(1),3])
    const bar=Object.fromEntries(fields.map((name,i)=>[name,Number(values[i])]))
    assert.ok(Object.values(bar).every(Number.isFinite) && bar.closeTime>bar.time)
    return bar
  })
  assert.ok(bars.every((row,i)=>!i || row.time>bars[i-1].time))
  assert.deepEqual([bars.length,bars[0].time,bars.at(-1).time],[ref.rows,ref.first,ref.last])
  return {bars,messages}
}

function matchingChartBars(bars, chart, ref, independent) {
  const inputByTime=new Map(chart.slice(-ref.rows).map(bar=>[bar.time,bar]))
  const compared=[],excluded=[]
  for(const bar of bars) {
    const site=inputByTime.get(bar.time)
    let reason
    if(!site)reason='missing bar in calculation window'
    else if(independent && (site.forming || bar.closeTime>Date.parse(ref.downloaded)))reason='unclosed bar'
    else if(independent && site.missing)reason='incomplete site OHLCV'
    else {
      const different=fields.filter(key=>bar[key]!==site[key])
      if(different.length)reason='different '+different.join('+')
    }
    if(reason)excluded.push({time:bar.time,reason})
    else compared.push(bar.time)
  }
  return {compared,excluded}
}
function compare(model, chart, native, ref, independent) {
  assert.equal(model.status,'model',model.message)
  const messages=pineMessages(model.logs,/^TC\|/), byTime=new Map(messages.map(line=>[Number(line.split('|')[4]),line]))
  const points=new Map(model.plots.Quote.map(point=>[point.time,point.value]))
  assert.equal(byTime.size,messages.length)
  const {compared,excluded}=matchingChartBars(native.bars,chart,ref,independent)
  const matched=new Set(compared), differences=[]
  for(const [i,bar] of native.bars.entries()) {
    if(!matched.has(bar.time))continue
    const actual=byTime.get(bar.time), value=points.get(bar.time)
    if(actual!==native.messages[i] || value!==bar.close)differences.push({time:bar.time,expected:native.messages[i],actual:actual??null,plot:value??null})
  }
  const table=model.tables.find(table=>table.columns===2&&table.rows===3)
  assert.ok(table && model.tables.length===3)
  const last=native.messages.at(-1).split('|'), lastMatches=compared.includes(ref.last)
  if(lastMatches) {
    assert.deepEqual([table.cells[0][1].text,table.cells[1][1].text,table.cells[2][1].text],
      [ref.symbol.split(':')[1],last[14],last[15]])
  }
  return {compared,excluded,differences,output_sha256:sha(JSON.stringify(messages)),table_sha256:sha(JSON.stringify(model.tables)),
    lastMatches,priceCellTooltip:table.cells[1][1].tooltip??null}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist && output,'Usage: pine-taiwan-table-cells.cjs PREVIEW REPORT')
  const {spec,source,fixture_sha256,csv,responses}=await quoteReferences()
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const feed=createPineFeed(spec.through,async path=>{
    assert.ok(Object.hasOwn(responses,path),'Uncaptured site request '+path)
    return responses[path]
  })
  const report={fixture,fixture_sha256,cases:[],repeated:[],images:[]}
  const byCSV=new Map(), models=new Map()
  try {
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      for (const ref of spec.captures) {
        const native=nativeBars(csv[ref.csv_sha256],ref)
        if(byCSV.has(ref.csv_sha256)){
          report.repeated.push({id:ref.id,sameAs:byCSV.get(ref.csv_sha256),csv_sha256:ref.csv_sha256})
          continue
        }
        const cfg={symbol:ref.symbol,timeframe:ref.timeframe,session:spec.session}
        const market={...cfg,symbolInfo:await feed.lookupSymbolInfo(ref.symbol)}
        const chart=await feed.loadRange(cfg,{})
        const [mode,nameWidth,quoteHeight]=ref.inputs
        const run=bars=>executeChart(page,source,bars,market,false,['Quote'],[],[],'static',{},[],
          {logs:true,tables:true,fullDiagnostic:true,initialInputs:{mode,nameWidth,quoteHeight}})
        const control=await run(native.bars),site=await run(chart)
        const result={id:ref.id,csv_sha256:ref.csv_sha256,control:compare(control,native.bars,native,ref,false),
          site:compare(site,chart,native,ref,true)}
        byCSV.set(ref.csv_sha256,ref.id)
        report.cases.push(result)
        if(result.site.lastMatches)models.set(ref.csv_sha256,site.tables)
      }
      for(const image of spec.images){
        const ref=spec.captures[image.capture]
        await verified(image)
        if(!image.synchronized)continue
        const tables=models.get(ref.csv_sha256),table=tables?.find(t=>t.columns===2)
        const matched=table ? (table.cells[1][1].tooltip??null)===image.priceCellTooltip : null
        report.images.push({id:image.id,sha256:image.sha256,matchedInput:!!table,tooltipMatched:matched})
      }
      for(const [setter,direct] of [[0,1],[4,5],[34,35]]){
        const pair=[setter,direct].map(i=>report.cases.find(c=>c.csv_sha256===spec.captures[i].csv_sha256))
        assert.equal(pair[0].control.table_sha256,pair[1].control.table_sha256)
        assert.equal(pair[0].site.table_sha256,pair[1].site.table_sha256)
      }
    })
  } finally {feed.destroy()}
  await writeFile(output,JSON.stringify(report)+'\n')
  for(const name of ['control','site']){
    const cases=report.cases.map(c=>c[name]),n=key=>cases.reduce((sum,c)=>sum+c[key].length,0)
    console.log(name,{compared:n('compared'),excluded:n('excluded'),differences:n('differences')})
    assert.equal(n('differences'),0)
  }
  assert.ok(report.cases.every(c=>c.control.compared.length===spec.calcBarsCount))
  assert.ok(report.images.every(i=>i.tooltipMatched!==false))
}

module.exports={quoteReferences,nativeBars,matchingChartBars}
if(require.main===module)main().catch(err=>{console.error(err);process.exitCode=1})
