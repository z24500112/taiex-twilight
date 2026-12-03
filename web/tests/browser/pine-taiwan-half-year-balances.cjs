const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {quoteReferences} = require('./pine-taiwan-table-cells.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {withPineBrowser, executeChart, parseChartExport} = require('./pine-test-browser.cjs')

const receipt = 'pine-tv-taiwan-half-year-window-20261202.json'
const siteReceipt = 'pine-site-taiwan-half-year-balances-20261202.json'
const calendarReceipt = 'pine-site-taiwan-fh-source-calendar-20261203.json'
const candleFields = ['time','closeTime','open','high','low','close','volume']

function parseMessages(messages, spec, kind) {
  return messages.map(message => {
    const columns = message.split('|')
    assert.equal(columns.shift(), kind)
    if (kind === 'HFE' || kind === 'HFEW') assert.equal(columns.shift(),spec.ticker)
    const [symbol,frame,index,openTime,closeTime,open,high,low,close,volume,...values] = columns
    assert.equal(symbol, spec.chart)
    assert.equal(values.length, spec.fields.length * spec.tickers.length * 2)
    assert.ok(values.every(v => v === 'NaN' || v !== '' && Number.isFinite(Number(v))))
    const bar = Object.fromEntries([openTime,closeTime,open,high,low,close,volume].map((v,i) => [candleFields[i],Number(v)]))
    assert.ok(Object.values(bar).every(Number.isFinite) && bar.closeTime > bar.time)
    return {frame,index:Number(index),bar,values:values.map(v=>v==='NaN'?null:Number(v))}
  })
}

function rawReference(csv, ref, spec, tag) {
  assert.equal(sha(csv), ref.csv_sha256)
  const rows = parseMessages(messagesFromCSV(csv), spec, tag)
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows??ref.events,ref.first,ref.last])
  assert.ok(rows.every((r,i)=>r.frame===ref.timeframe && (!i || r.bar.time>rows[i-1].bar.time &&
    (ref.events ? r.index>rows[i-1].index : r.index===rows[i-1].index+1))))
  return rows
}

function chartReference(manifest, archive, timeframe) {
  const ref = manifest.captures.find(c=>c.kind==='chart' && c.timeframe===timeframe)
  if (!ref) return
  const csv = archive[ref.csv_sha256]
  assert.equal(sha(csv),ref.csv_sha256)
  const rows = parseChartExport(csv,manifest.chartTitles,{includeVolume:false})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.first,ref.last])
  return {ref,rows:new Map(rows.map(row=>[row.bar.time,row]))}
}

function compare(run, expected, spec, ref, chart, independent, tag, exported) {
  if (run.status !== 'model') return {status:run.status,message:run.message}
  const actual = parseMessages(pineMessages(run.logs,new RegExp('^'+tag+'\\|')),spec,tag)
  const logged = new Map(actual.map(r=>[r.bar.time,r]))
  assert.equal(logged.size, actual.length)
  const bars = new Map(chart.map(r=>[r.time,r]))
  const fields = {}, excluded = {}, differences = [], plotChecks = {}, chartPlots = {}
  const plots = Object.fromEntries(spec.chartTitles.map(title=>[title,new Map(run.plots[title].map(p=>[p.time,p.value]))]))
  const plotColumns=spec.plotColumns??(spec.chartTitles.length===4?[12,30,7,25]:[12,30])
  const closes = []
  for (const row of expected) {
    const site = bars.get(row.bar.time), seen = logged.get(row.bar.time)
    let reason
    if (!site) reason='missing site candle'
    else if (independent && (site.forming || row.bar.closeTime>Date.parse(ref.downloaded??ref.exported))) reason='unclosed candle'
    else if (independent && site.missing) reason='incomplete site candle'
    else if (candleFields.some(f=>site[f]!==row.bar[f])) reason='different '+candleFields.filter(f=>site[f]!==row.bar[f]).join('+')
    else if (!seen) reason='missing replay log'
    else if (seen.index!==row.index) reason='different chart ordinal'
    else if (candleFields.some(f=>seen.bar[f]!==row.bar[f])) reason='different logged candle'
    if (reason) {
      const entry=excluded[reason]??={count:0,first:row.bar.time}
      entry.count++
      continue
    }
    closes.push(row.bar.time)
    for(let col=0;col<row.values.length;col++){
      const ticker=spec.tickers[Math.floor(col/(spec.fields.length*2))]
      const field=spec.fields[Math.floor(col/2)%spec.fields.length], gaps=col%2?'on':'off', key=ticker+' '+field+' '+gaps
      const check=fields[key]??={compared:0,matched:0,nativeMissing:0,siteMissing:0}
      const native=row.values[col],siteValue=seen.values[col]
      check.compared++
      if(native===null)check.nativeMissing++
      if(siteValue===null)check.siteMissing++
      if(native===siteValue)check.matched++
      else if(!check.firstDifference)check.firstDifference={time:row.bar.time,native,site:siteValue}
    }
    for (const [i,title] of spec.chartTitles.entries()) {
      const points=plots[title],col=plotColumns[i],value=points.get(row.bar.time)
      const check=plotChecks[title]??={compared:0,matched:0}
      check.compared++
      // Native log formatting can round the last place of a numeric plot.
      const displayed=Number.isFinite(value)?Number(value.toFixed(16)):null
      if(points.has(row.bar.time) && displayed===row.values[col])check.matched++
      else if(!check.firstDifference)check.firstDifference={time:row.bar.time,native:row.values[col],site:value??null}
      const csvRow=exported?.rows.get(row.bar.time)
      if(!csvRow || ['open','high','low','close'].some(f=>csvRow.bar[f]!==row.bar[f]))continue
      const native=csvRow.values[i], actual=Number.isFinite(value)?value:null
      const result=chartPlots[title]??={compared:0,matched:0,missing:0}
      result.compared++
      if(native===null)result.missing++
      if(points.has(row.bar.time) && actual===native)result.matched++
      else if(!result.firstDifference)result.firstDifference={time:row.bar.time,native,site:actual}
    }
  }
  for(const [key,v] of Object.entries(fields))if(v.compared!==v.matched)differences.push(key)
  const sum = (name)=>Object.values(fields).reduce((a,v)=>a+v[name],0)
  const eventSet = ref.events && new Set(expected.map(r=>r.bar.time))
  return {status:run.status,logged:actual.length,matchedCandles:closes.length,candle_sha256:sha(JSON.stringify(closes)),excluded,
    ...(eventSet && {unexpectedEvents:actual.filter(r=>!eventSet.has(r.bar.time)).map(r=>r.bar.time)}),
    compared:sum('compared'),matched:sum('matched'),differences,fields,plotChecks,chartPlots,
    log_sha256:sha(JSON.stringify(actual)),native_sha256:sha(JSON.stringify(expected))}
}

async function main() {
  const [dist,out,study] = process.argv.slice(2)
  assert.ok(dist && out && (!study || study==='equity'),'Usage: pine-taiwan-half-year-balances.cjs PREVIEW REPORT [equity]')
  const raw=await input(receipt), spec=JSON.parse(raw), history=JSON.parse(await verified(spec.history))
  const siteRaw=await input(siteReceipt), site=JSON.parse(siteRaw)
  assert.deepEqual(site.native,{file:receipt,sha256:sha(raw)})
  assert.deepEqual(site.filings,spec.filings)
  const source=String(await verified(spec.source)), historicalSource=String(await verified(history.source))
  const csv=JSON.parse(gunzipSync(await verified(spec.exports))), oldCSV=JSON.parse(gunzipSync(await verified(history.exports)))
  const marketRef=await quoteReferences()
  assert.equal(marketRef.fixture_sha256,spec.market.sha256)
  assert.deepEqual(history.fields,spec.fields)
  const marketBytes=gunzipSync(await verified(site.markets))
  assert.equal(sha(marketBytes),site.markets.response_sha256)
  const fullMarket=JSON.parse(marketBytes)
  assert.equal(fullMarket.input_sha256,sha(await verified(site.inputs)))
  assert.equal(fullMarket.through,spec.through)
  const responses={...marketRef.responses,...fullMarket.responses}
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const feed=createPineFeed(spec.through, async path=>{
    assert.ok(Object.hasOwn(responses,path),'Uncaptured site request '+path)
    return responses[path]
  })
  const calendar=await filedCalendar()
  if (study==='equity') return replayEquityAccounts(dist,out,site,feed,calendar)
  const api={},feeds={}
  for(const [stage,record] of Object.entries({before:site.api.before,after:calendar.manifest.api})){
    const data=gunzipSync(await verified(record))
    assert.equal(sha(data), record.response_sha256)
    const queries=JSON.parse(data).filter(q=>q.end===spec.through && spec.tickers.includes(q.ticker) && spec.fields.includes(q.field))
    assert.equal(queries.length,18)
    assert.equal(new Set(queries.map(q=>q.ticker+' '+q.field)).size,18)
    assert.ok(queries.every(q=>q.status===200 && q.period==='FH' && q.end===spec.through && spec.tickers.includes(q.ticker) && spec.fields.includes(q.field)))
    api[stage]=record
    feeds[stage]=queries.map(q=>({kind:'financial',ticker:q.ticker,field:q.field,period:q.period,dataset:q.body}))
  }
  const report={fixture:receipt,fixture_sha256:sha(raw),site:{file:siteReceipt,sha256:sha(siteRaw)},
    history:spec.history,market:spec.market,fullMarket:site.markets,siteInputs:site.inputs,filings:spec.filings,sourceCalendar:calendar.ref,api,cases:[],repeated:[]}
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256=hash
    const symbolInfo=await feed.lookupSymbolInfo(spec.chart)
    for(const item of [{manifest:spec,archive:csv,program:source,tag:'HFW'},{manifest:history,archive:oldCSV,program:historicalSource,tag:'HFB'}]){
      const {manifest,archive,program,tag}=item
      for(const ref of manifest.captures.filter(c=>!c.kind||c.kind==='logs')){
        const native=rawReference(archive[ref.csv_sha256],ref,manifest,tag)
        if(ref.identicalTo!==undefined){
          assert.equal(manifest.captures[ref.identicalTo].csv_sha256,ref.csv_sha256)
          report.repeated.push({tag,timeframe:ref.timeframe,csv_sha256:ref.csv_sha256})
          continue
        }
        const market={symbol:spec.chart,timeframe:ref.timeframe,session:spec.session,symbolInfo}
        const chart=await feed.loadRange(market,{}),read={timeframe:ref.timeframe,tag,csv_sha256:ref.csv_sha256,rows:native.length,siteBars:chart.length}
        const exported=chartReference(manifest,archive,ref.timeframe)
        if(exported)read.chart={csv_sha256:exported.ref.csv_sha256,rows:exported.ref.rows}
        const run=async(bars,stage,independent)=>compare(await executeChart(page,program,bars,market,false,manifest.chartTitles,[],feeds[stage],'static',{},[],
          {logs:true,fullDiagnostic:true}),native,manifest,ref,bars,independent,tag,exported)
        read.before=await run(chart,'before',true)
        read.after=await run(chart,'after',true)
        // Intraday 10,000-bar exports log only the final 24 bars. Using those
        // alone would change the ordinal and the initialization of gaps_on.
        if(tag==='HFW'||native[0].index===0)read.nativeCandles=await run(native.map(row=>row.bar),'after',false)
        report.cases.push(read)
        console.log(tag,ref.timeframe,read.after.status,read.after.matchedCandles,read.after.matched,read.nativeCandles?.matched)
      }
    }
  })
  const repeat=site.nativeRepeat
  assert.equal(sha(csv[repeat.csv_sha256]),repeat.csv_sha256)
  assert.equal(rawReference(csv[repeat.csv_sha256],repeat,spec,'HFW').length,24)
  report.repeated.push({tag:'HFW',timeframe:repeat.timeframe,csv_sha256:repeat.csv_sha256,downloaded:repeat.downloaded})
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
}

function equitySpec(manifest) {
  return {...manifest,tickers:[manifest.ticker],chartTitles:['Hon Hai equity','Hon Hai capital surplus'],plotColumns:[0,10]}
}

async function filedCalendar() {
  const bytes=await input(calendarReceipt), manifest=JSON.parse(bytes)
  const raw=gunzipSync(await verified(manifest.api))
  assert.equal(sha(raw),manifest.api.response_sha256)
  const queries=JSON.parse(raw)
  assert.equal(queries.length,66)
  return {manifest,queries,ref:{file:calendarReceipt,sha256:sha(bytes)}}
}

async function replayEquityAccounts(dist,out,previous,feed,calendar) {
  const siteFile='pine-site-taiwan-honhai-equity-accounts-20261203.json', siteBytes=await input(siteFile), site=JSON.parse(siteBytes)
  const original=equitySpec(JSON.parse(await verified(site.native))), history=equitySpec(JSON.parse(await verified(original.history)))
  assert.deepEqual(original.history,previous.equityAccounts)
  assert.deepEqual(original.fields,history.fields)
  const queries=calendar.queries.filter(q=>q.end===original.through && q.ticker===original.ticker && original.fields.includes(q.field))
  assert.deepEqual(queries.map(q=>q.field),original.fields)
  assert.ok(queries.every(q=>q.status===200 && q.ticker===original.ticker && q.period===original.period))
  const datasets=queries.map(q=>({kind:'financial',ticker:q.ticker,field:q.field,period:q.period,dataset:q.body}))
  const marketHistory=JSON.parse(await verified(previous.history)), priceArchive=JSON.parse(gunzipSync(await verified(marketHistory.exports)))
  const report={site:{file:siteFile,sha256:sha(siteBytes)},native:site.native,history:original.history,marketHistory:previous.history,
    fullMarket:previous.markets,siteInputs:previous.inputs,filings:previous.filings,sourceCalendar:calendar.ref,api:calendar.manifest.api,cases:[],repeated:[]}
  await withPineBrowser(dist,async(page,hash)=>{
    report.runtime_sha256=hash
    const symbolInfo=await feed.lookupSymbolInfo(original.chart)
    for (const [tag,spec] of [['HFEW',original],['HFE',history]]) {
      const program=String(await verified(spec.source)), archive=JSON.parse(gunzipSync(await verified(spec.exports)))
      const refs=tag==='HFE'?[...spec.captures,original.historyRepeat]:spec.captures
      for(const ref of refs){
        const native=rawReference(archive[ref.csv_sha256],ref,spec,tag)
        if(ref.identicalTo!==undefined){
          assert.equal(spec.captures[ref.identicalTo].csv_sha256,ref.csv_sha256)
          report.repeated.push({tag,timeframe:ref.timeframe,csv_sha256:ref.csv_sha256,downloaded:ref.downloaded})
          continue
        }
        const market={symbol:spec.chart,timeframe:ref.timeframe,session:spec.session,symbolInfo}
        const bars=await feed.loadRange(market,{})
        const replay=async(inputBars,independent)=>compare(await executeChart(page,program,inputBars,market,false,spec.chartTitles,[],datasets,
          'static',{},[],{logs:true,fullDiagnostic:true}),native,spec,ref,inputBars,independent,tag)
        const entry={tag,timeframe:ref.timeframe,csv_sha256:ref.csv_sha256,rows:native.length,siteBars:bars.length}
        let reference=native
        if(tag==='HFE'){
          const price=marketHistory.captures.find(c=>c.kind==='logs' && c.timeframe===ref.timeframe)
          reference=rawReference(priceArchive[price.csv_sha256],price,marketHistory,'HFB')
          assert.equal(reference[0].index,0)
          entry.price_csv_sha256=price.csv_sha256
        }
        entry.after=await replay(bars,true)
        entry.nativeCandles=await replay(reference.map(r=>r.bar),false)
        report.cases.push(entry)
        console.log(tag,ref.timeframe,entry.after.status,entry.after.matchedCandles,entry.after.matched,entry.nativeCandles.matched)
      }
    }
  })
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
}

async function verifyFiledHalfYearWorkspace(browser,base,cookies,renderedBuild) {
  const {expect}=require('playwright/test')
  const spec=JSON.parse(await input(receipt)), site=JSON.parse(await input(siteReceipt))
  const source=String(await verified(spec.source)), archive=JSON.parse(gunzipSync(await verified(spec.exports)))
  const calendar=await filedCalendar()
  const captured=calendar.queries.filter(q=>q.end===spec.through && spec.tickers.includes(q.ticker) && spec.fields.includes(q.field))
  assert.equal(captured.length,18)
  const markets=JSON.parse(gunzipSync(await verified(site.markets))).responses
  const observed={site:siteReceipt,source:spec.source,nativeChart:spec.chart,siteChart:'TWSE:2330',
    through:spec.through,api:calendar.manifest.api,sourceCalendar:calendar.ref,markets:site.markets,charts:[]}
  const context=await browser.newContext({viewport:{width:1440,height:900}})
  try {
    await context.addCookies(cookies)
    const page=await context.newPage(), logs=[], responses=[], errors=[]
    page.on('console',m=>logs.push({text:m.text()}))
    page.on('pageerror',e=>errors.push(e.message))
    page.on('response',r=>responses.push(r))
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
    const open=page.getByRole('button',{name:'進階分析',exact:true})
    assert.equal(await open.evaluate(e=>e.nextElementSibling.textContent),'加入自選')
    await open.click()
    const panel=page.getByRole('dialog',{name:'進階分析',exact:true})
    const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill(source)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    for (const [frame,label] of [['1D','日 K'],['1W','週 K'],['1M','月 K']]) {
      if(frame!=='1D')await panel.getByRole('button',{name:label,exact:true}).click()
      const ref=spec.captures.find(c=>c.timeframe===frame)
      const native=rawReference(archive[ref.csv_sha256],ref,spec,'HFW')
      const messages=()=>pineMessages(logs,new RegExp('^HFW\\|[^|]+\\|'+frame+'\\|'))
      await expect.poll(()=>messages().length,{timeout:30000}).toBeGreaterThanOrEqual(24)
      // The stock page selects the site's regular TWSE identifier. The
      // reference account selected the delayed venue. The original logs both
      // identifiers; the 36 financial expressions name their issuers explicitly.
      const actual=parseMessages(messages().slice(-24),{...spec,chart:'TWSE:2330'},'HFW')
      const closed=native.filter(r=>r.bar.closeTime<=Date.parse(ref.downloaded))
      let matched=0
      const differences={}
      for(const expected of closed){
        const row=actual.find(r=>r.index===expected.index)
        assert.deepEqual(row.bar,expected.bar)
        for(const [i,value] of row.values.entries()){
          if(value===expected.values[i]) { matched++; continue }
          const field=spec.fields[Math.floor(i/2)%spec.fields.length]
          const ticker=spec.tickers[Math.floor(i/(2*spec.fields.length))]
          const key=ticker+' '+field
          differences[key]=(differences[key]??0)+1
        }
      }
      assert.deepEqual(differences,{})
      assert.equal(matched,closed.length*36)
      const legend=panel.locator('.pine-canvas').getByText('TW v6 FH filed window',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      const readLegend=async()=> (await legend.allTextContents()).map(s=>Number(s.replaceAll(',','')))
      await expect.poll(readLegend).toEqual([native.at(-1).values[12],native.at(-1).values[30]])
      assert.equal(await editor.inputValue(),source)
      observed.charts.push({timeframe:frame,native_csv_sha256:ref.csv_sha256,site_logs_sha256:sha(JSON.stringify(messages().slice(-24))),
        closed:closed.length,first:closed[0].bar.time,last:closed.at(-1).bar.time,compared:closed.length*36,matched,differences,plots:await readLegend()})
      console.log('TWSE:2330 / '+spec.chart,frame,closed.length,'matching stock-page candles,',matched,'of',closed.length*36,'native readings, both plots matched')
    }
    for(const q of captured){
      const found=responses.find(r=>{
        const url=new URL(r.url())
        return decodeURIComponent(url.pathname)==='/api/v1/pine-data/'+q.ticker && url.searchParams.get('function')==='financial' &&
          url.searchParams.get('field')===q.field && url.searchParams.get('period')===q.period && url.searchParams.get('end')===q.end &&
          url.searchParams.get('source_bars')==='1'
      })
      assert.ok(found,q.ticker+' '+q.field)
      assert.equal(found.status(),q.status)
      assert.deepEqual(await found.json(),q.body)
    }
    for(const [path,body] of Object.entries(markets)){
      const found=responses.find(r=>r.url()===base+'/api/v1'+path)
      assert.ok(found,path)
      assert.deepEqual(await found.json(),body)
    }
    assert.deepEqual(errors,[])
    Object.assign(observed,await renderedBuild(page))
    if(process.env.PINE_HALF_YEAR_WORKSPACE_RECEIPT)await writeFile(process.env.PINE_HALF_YEAR_WORKSPACE_RECEIPT,JSON.stringify(observed,null,2)+'\n')
    if(process.env.PINE_EQUITY_WORKSPACE_RECEIPT) {
      const study=JSON.parse(await verified(site.equityAccounts)), original=String(await verified(study.source))
      const reference=study.captures.find(c=>c.timeframe==='1M')
      // Record each endpoint separately. An unmapped field can stop Pine
      // before the worker has requested all the other fields in the original.
      const fields=[]
      for(const field of study.fields){
        const params=new URLSearchParams({function:'financial',field,period:study.period,end:study.through,source_bars:'1'})
        const response=await context.request.get(base+'/api/v1/pine-data/'+study.ticker+'?'+params)
        const status=response.status()
        assert.ok([200,422].includes(status),field+' '+status)
        fields.push({field,status,body:await response.json()})
      }
      await editor.fill(original)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      const problems=fields.filter(f=>f.status!==200)
      let diagnostic=null,plots
      if(problems.length){
        const alert=panel.getByRole('alert')
        await alert.waitFor()
        diagnostic=await alert.innerText()
        assert.ok(problems.some(f=>typeof f.body.error==='string' && diagnostic.includes(f.body.error)),diagnostic)
      } else {
        const legend=panel.locator('.pine-canvas').getByText('TW v6 FH equity accounts',{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
        const exports=JSON.parse(gunzipSync(await verified(study.exports)))
        const events=rawReference(exports[reference.csv_sha256],reference,equitySpec(study),'HFE')
        const readLegend=async()=>(await legend.allTextContents()).map(v=>Number(v.replaceAll(',','')))
        await expect.poll(readLegend).toEqual([events.at(-1).values[0],events.at(-1).values[10]])
        plots=await readLegend()
      }
      assert.equal(await editor.inputValue(),original)
      await writeFile(process.env.PINE_EQUITY_WORKSPACE_RECEIPT,JSON.stringify({source:study.source,siteInputs:site.inputs,
        runtime_sha256:observed.runtime_sha256,renderer_sha256:observed.renderer_sha256,through:study.through,
        siteChart:observed.siteChart,nativeChart:study.chart,ticker:study.ticker,period:study.period,timeframe:reference.timeframe,
        native_csv_sha256:reference.csv_sha256,nativeEvents:reference.events,diagnostic,plots,fields},null,2)+'\n')
    }
  } finally {await context.close()}
}

module.exports={verifyFiledHalfYearWorkspace}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})

