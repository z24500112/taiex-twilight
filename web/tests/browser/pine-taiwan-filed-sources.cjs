const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {quoteReferences} = require('./pine-taiwan-table-cells.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {withPineBrowser, executeChart} = require('./pine-test-browser.cjs')

const receipt = 'pine-tv-taiwan-filed-source-context-20261203.json'
const siteReceipt = 'pine-site-taiwan-filed-source-20261203.json'
const titles = ['Hon Hai equity','GlobalWafers current ratio']
const columns = ['time','time_close','open','high','low','close','volume','close[1]','sma2']
const hostColumns = ['time','closeTime','open','high','low','close','volume']

function closedHostTimes(window,frame) {
  const {verificationStart,through,results}=window.hostInputComparison
  const times=results.find(result=>result.timeframe===frame).matchedClosedBarTimes
  return new Set(times.filter(time=>{
    const tradingDate=new Date(time+8*3_600_000).toISOString().slice(0,10)
    return tradingDate>=verificationStart && tradingDate<=through
  }))
}

async function unpack(ref) {
  const raw=gunzipSync(await verified(ref))
  if(ref.response_sha256) assert.equal(sha(raw),ref.response_sha256)
  return JSON.parse(raw)
}

function parse(message,tag) {
  const cells=message.split('|')
  assert.equal(cells[0],tag)
  if(tag==='FDP') {
    assert.equal(cells.length,24)
    return {id:cells[1],chart:cells[2],frame:cells[3],index:Number(cells[4]),time:Number(cells[5]),
      host:cells.slice(5,12).map(Number),values:cells.slice(12),request:'1D'}
  }
  assert.equal(cells.length,17)
  return {chart:cells[1],frame:cells[2],time:Number(cells[3]),id:cells[4],request:cells[5],values:cells.slice(6)}
}

function compare(run,ref,expected,hosts,eligible,ids,quarter) {
  const {tag,timeframe}=ref
  if(run.status!=='model')return {status:run.status,diagnostic:run.message,reads:run.reads}
  const key=r=>[r.time,r.id,r.request].join('|')
  const seen=pineMessages(run.logs,new RegExp('^'+tag+'\\|')).map(s=>parse(s,tag))
  const actual=new Map(seen.map(r=>[key(r),r]))
  assert.equal(actual.size,seen.length)
  const fields=[...columns,...(tag==='FDP'?['gaps_on','lookahead_on','lookahead_on_gaps_on']:['bar_index','syminfo'])]
  const result={status:run.status,expectedRows:expected.length,actualRows:seen.length,eligibleRows:0,checks:0,missing:0,differences:[]}
  const points=new Map(Object.entries(run.plots).map(([name,series])=>[name,new Map(series.map(p=>[p.time,p.value]))]))
  for(const row of expected) {
    assert.equal(row.frame,timeframe)
    if(!eligible.has(row.time))continue
    const host=hosts.get(row.time)
    assert.ok(host && !host.forming)
    if(row.host)assert.deepEqual(row.host,hostColumns.map(k=>host[k]))
    result.eligibleRows++
    const site=actual.get(key(row))
    if(!site||site.index!==row.index||site.chart!==row.chart||site.frame!==row.frame||
       row.host && !row.host.every((v,i)=>site.host[i]===v)) {
      result.differences.push({key:key(row),field:'host/log',native:row,site:site??null})
      continue
    }
    for(const [i,name] of fields.entries()) {
      result.checks++
      if(row.values[i]==='NaN'||row.values[i]==='<na>')result.missing++
      if(site.values[i]!==row.values[i]){
        const diff={key:key(row),field:name,native:row.values[i],site:site.values[i]}
        if(name==='bar_index' && row.id==='FUND:TWSE;2317;TOTAL_EQUITY_FQ' &&
           Number(site.values[i])===quarter.length-1 && Number(row.values[i])>Number(site.values[i]))
          Object.assign(diff,{reason:'requested history starts later at the site',sourceFrom:quarter[0].time,
            siteObservations:quarter.length,nativeObservations:Number(row.values[i])+1})
        result.differences.push(diff)
      }
    }
    if(tag==='FDP'){
      const series=points.get(titles[ids.indexOf(row.id)])
      const native=row.values[5]==='NaN'?null:Number(row.values[5])
      const value=series.get(row.time)
      result.checks++
      if(native==null?value!=null:native!==value)
        result.differences.push({key:key(row),field:'plot(close)',native,site:value??null})
    }
  }
  return result
}

async function main() {
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist && out,'Usage: pine-taiwan-filed-sources.cjs PREVIEW REPORT')
  const raw=await input(receipt), spec=JSON.parse(raw), window=JSON.parse(await verified(spec.previous))
  const siteRaw=await input(siteReceipt), site=JSON.parse(siteRaw)
  assert.deepEqual(site.native,{file:receipt,sha256:sha(raw)})
  assert.equal(site.verificationStart,window.hostInputComparison.verificationStart)
  assert.equal(site.through,spec.through)
  const context=await unpack(spec.exports), original=await unpack(window.exports)
  const quotes=await quoteReferences(), market=await unpack(window.hostInputComparison.siteMarkets)
  assert.equal(quotes.fixture_sha256,window.hostInputComparison.otherSiteInputs.sha256)
  assert.equal(market.through,spec.through)
  const archive=JSON.parse(await verified(site.halfYear)).api
  const quarter=await unpack(site.quarter)
  assert.deepEqual(quarter.map(q=>[q.ticker,q.period,q.field,q.end]),[['TWSE:2317','FQ','TOTAL_EQUITY',spec.through]])
  const responses=new Map(Object.entries({...quotes.responses,...market.responses}))
  for(const q of [...await unpack(archive),...quarter]) {
    if(q.end!==spec.through)continue
    const query=new URLSearchParams({function:'financial',field:q.field,end:q.end,period:q.period})
    if(q.period==='FH')query.set('source_bars','1')
    assert.equal(q.status,200)
    responses.set('/pine-data/'+encodeURIComponent(q.ticker)+'?'+query,q.body)
  }
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const feed=createPineFeed(spec.through,async path=>{
    assert.ok(responses.has(path),'Uncaptured site request '+path)
    return responses.get(path)
  })
  const programs={}
  for(const [tag,source] of Object.entries(spec.sources))programs[tag]=String(await verified(source))
  const captures=[...window.captures.map(c=>({...c,tag:'FDP',csv:original[c.csv_sha256]})),
    ...spec.captures.map(c=>({...c,csv:context[c.csv_sha256]}))]
  const report={fixture:receipt,fixture_sha256:sha(raw),through:spec.through,siteMarkets:window.hostInputComparison.siteMarkets,
    site:{file:siteReceipt,sha256:sha(siteRaw)},siteFinancial:archive,siteQuarter:site.quarter,cases:[]}
  try {
    await withPineBrowser(dist,async(page,worker)=>{
      report.runtime_sha256=worker
      await page.exposeFunction('readPineSiteData',async(resource,[id,tf,range])=>{
        try {
          return {value:resource==='symbol'?await feed.lookupSymbolInfo(id):await feed.loadRange({symbol:id,timeframe:tf},range??{})}
        } catch(error) {
          if(error.code==='ERR_ASSERTION')throw error
          return {error:error.message,status:error.status}
        }
      })
      const symbolInfo=await feed.lookupSymbolInfo(spec.chart)
      for(const {csv,...ref} of captures){
        assert.equal(sha(csv),ref.csv_sha256)
        const expected=messagesFromCSV(csv).map(s=>parse(s,ref.tag))
        assert.equal(expected.length,ref.rows)
        const cfg={symbol:spec.chart,timeframe:ref.timeframe,session:spec.session,symbolInfo}
        const bars=await feed.loadRange(cfg,{})
        const eligible=closedHostTimes(window,ref.timeframe)
        const hosts=new Map(bars.map(b=>[b.time,b]))
        const run=await executeChart(page,programs[ref.tag],bars,cfg,false,ref.tag==='FDP'?titles:['Host close'],[],[],'static',{},[],
          {hostData:true,logs:true,reads:true,fullDiagnostic:true})
        report.cases.push({tag:ref.tag,timeframe:ref.timeframe,csv_sha256:ref.csv_sha256,source:spec.sources[ref.tag],
          ...compare(run,ref,expected,hosts,eligible,window.sources,quarter[0].body.items)})
      }
    })
  } finally {feed.destroy()}
  const unique=report.cases.filter((c,i,all)=>all.findIndex(other=>other.tag===c.tag&&other.csv_sha256===c.csv_sha256)===i)
  report.summary={captures:report.cases.length,uniqueCaptures:unique.length,cases:{}}
  for(const tag of Object.keys(programs)){
    const cases=unique.filter(c=>c.tag===tag)
    report.summary.cases[tag]={models:cases.filter(c=>c.status==='model').length,captures:cases.length,
      eligibleRows:cases.reduce((n,c)=>n+(c.eligibleRows??0),0),checks:cases.reduce((n,c)=>n+(c.checks??0),0),
      differences:cases.reduce((n,c)=>n+(c.differences?.length??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(report.cases.map(c=>[c.tag,c.timeframe,c.status,c.differences?.length??c.diagnostic,c.checks].join(' ')).join('\n'))
  if(report.cases.some(c=>c.status!=='model'||c.expectedRows!==c.actualRows||c.differences.length))process.exitCode=1
}

async function verifyFiledSourceWorkspace(browser,base,cookies,renderedBuild,out) {
  const {expect}=require('playwright/test')
  const spec=JSON.parse(await input(receipt)), window=JSON.parse(await verified(spec.previous))
  const source=String(await verified(window.source)), archive=await unpack(window.exports)
  const context=await browser.newContext({viewport:{width:1440,height:900}})
  try {
    await context.addCookies(cookies)
    const page=await context.newPage(), logs=[], errors=[]
    page.on('console',m=>logs.push({text:m.text()}))
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
    const open=page.getByRole('button',{name:'進階分析',exact:true})
    assert.equal(await open.evaluate(e=>e.nextElementSibling.textContent),'加入自選')
    await open.click()
    const panel=page.getByRole('dialog',{name:'進階分析',exact:true}), editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill(source)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    const charts=[]
    for(const [frame,label] of [['1D','日 K'],['1W','週 K'],['1M','月 K']]){
      if(frame!=='1D')await panel.getByRole('button',{name:label,exact:true}).click()
      const ref=window.captures.find(c=>c.timeframe===frame)
      const csv=archive[ref.csv_sha256]
      assert.equal(sha(csv),ref.csv_sha256)
      const expected=messagesFromCSV(csv).map(s=>parse(s,'FDP'))
      const messages=()=>pineMessages(logs,/^FDP\|/).map(s=>parse(s,'FDP')).filter(row=>row.frame===frame)
      await expect.poll(()=>messages().length,{timeout:30000}).toBeGreaterThanOrEqual(ref.rows)
      const eligible=closedHostTimes(window,frame)
      const actual=messages().slice(-ref.rows), byKey=new Map(actual.map(r=>[r.time+'|'+r.id,r]))
      let matched=0
      for(const row of expected){
        if(!eligible.has(row.time))continue
        const got=byKey.get(row.time+'|'+row.id)
        assert.equal(got.chart,'TWSE:2330')
        assert.equal(row.chart,'TWSE_DLY:2330')
        assert.deepEqual({...got,chart:row.chart},row)
        matched+=row.values.length
      }
      const legend=panel.locator('.pine-canvas').getByText('TW v6 filed source window',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      const readLegend=() => legend.allTextContents()
      await expect.poll(async()=>(await readLegend()).length).toBe(2)
      const rendered=await readLegend()
      const final=window.sources.map(id=>Number(expected.filter(r=>r.id===id).at(-1).values[5]))
      for(const [i,value] of rendered.entries()){
        // The chart formats its visible legend to the selected display precision.
        const displayed=value.replaceAll(',',''), digits=displayed.split('.')[1]?.length??0
        assert.equal(Number(displayed),Number(final[i].toFixed(digits)))
      }
      assert.equal(await editor.inputValue(),source)
      charts.push({timeframe:frame,native_csv_sha256:ref.csv_sha256,closed:eligible.size,matched,legend:rendered,
        site_logs_sha256:sha(JSON.stringify(actual))})
    }
    assert.deepEqual(errors,[])
    await writeFile(out,JSON.stringify({source:window.source,through:spec.through,siteChart:'TWSE:2330',nativeChart:spec.chart,
      ...await renderedBuild(page),charts},null,2)+'\n')
  } finally {await context.close()}
}
module.exports={verifyFiledSourceWorkspace}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
