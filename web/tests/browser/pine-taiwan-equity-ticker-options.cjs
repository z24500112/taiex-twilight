// node --experimental-strip-types web/tests/browser/pine-taiwan-equity-ticker-options.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified, openSiteFeed} = require('./pine-taiwan-market.cjs')
const {executeChart, withPineBrowser, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')
const {messagesFromCSV} = require('./pine-logs.cjs')

const fixture = 'pine-tv-taiwan-equity-ticker-options-20261128.json'
const barFields = ['time','closeTime','open','high','low','close','volume']
const sameBar = (a,b) => !!a && !!b && barFields.every(field=>a[field]===b[field])
const byTime = rows => new Map(rows.map(row=>[row.time,row]))
async function original(ref) {
  const raw = gunzipSync(await verified(ref))
  assert.equal(sha(raw), ref.csv_sha256,ref.file)
  return raw
}
function nativeRows(raw,c,columns) {
  const exported = parseChartExport(raw,columns,{allowExtra:true,includeVolume:false})
  assert.equal(exported.length,c.exported)
  const rows = exported.slice(-c.calculatedBars)
  assert.ok(exported.slice(0,-c.calculatedBars).every(r=>r.values.every(v=>v===null)))
  assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[c.first,c.last])
  for (const [i,{bar,values}] of rows.entries()) {
    const [closeTime,volume,ordinal]=values
    assert.ok(closeTime>bar.time && Number.isFinite(volume))
    assert.equal(ordinal,i)
    Object.assign(bar,{closeTime,volume})
  }
  return rows
}
function compare(run, titles, rows) {
  if (run.status!=='model') return {status:run.status,message:run.message}
  assert.deepEqual(run.seriesTitles,titles)
  const columns={}
  for (const [index,title] of titles.entries()) {
    const points=byTime(run.plots[title])
    const paired=rows.map(row=>points.get(row.bar.time))
    columns[title]={...compareChartSeries(paired,rows,index,(a,b)=>a===b),
      native_sha256:sha(JSON.stringify(rows.map(r=>[r.bar.time,r.values[index]]))),
      site_sha256:sha(JSON.stringify(paired.map(p=>p?[p.time,p.value]:null)))}
  }
  return {status:run.status,compared:titles.length*rows.length,
    differences:Object.values(columns).reduce((sum,c)=>sum+c.differences,0),columns}
}
function peerBar(row) {
  const cells=row.values.slice(3,10)
  return cells[0]===null?null:Object.fromEntries(barFields.map((field,i)=>[field,cells[i]]))
}
async function requestedCandles(ref) {
  const titles = ['Source time','Source end','Source open','Source high','Source low','Source close','Source volume']
  const rows = parseChartExport(await original(ref),titles,{allowExtra:true,includeVolume:false})
  assert.equal(rows.length,ref.exported)
  const bars = new Map()
  function candle(values, timestamp) {
    assert.ok(values.length===barFields.length && values.every(Number.isFinite),ref.file)
    const bar=Object.fromEntries(barFields.map((field,i)=>[field,values[i]]))
    assert.equal(bar.time,timestamp)
    assert.ok(bar.closeTime>bar.time)
    if(bars.has(bar.time)) assert.deepEqual(bars.get(bar.time),bar,ref.file)
    bars.set(bar.time,bar)
  }
  for(const {bar,values} of rows) {
    if(values[0]===null) assert.ok(values.every(v=>v===null))
    else candle(values,bar.time)
  }
  assert.equal(bars.size,ref.observed)
  if(ref.logs){
    const csv=(await original(ref.logs)).toString('utf8'), messages=messagesFromCSV(csv)
    const dates=csv.trimEnd().split(/\r?\n/).slice(1).map(l=>Date.parse(l.slice(0,l.indexOf(','))))
    assert.equal(messages.length,ref.logs.rows)
    assert.equal(new Set(dates).size,messages.length)
    const expectedID='='+JSON.stringify({adjustment:'none',symbol:ref.symbol})
    for(const [i,message] of messages.entries()){
      const [tag,id,...cells]=message.split('|')
      assert.deepEqual([tag,id],['RAW',expectedID])
      assert.ok(cells.every(c=>c.trim()!==''))
      candle(cells.map(Number),dates[i])
    }
    assert.equal(bars.size,messages.length)
  }
  return [...bars.values()].sort((a,b)=>a.time-b.time)
}
function firstDiagnostic(message='') {
  // Pine Editor's captured tooltip contains the primary diagnostic and code.
  return message.split(/\r?\n/)[0].replace(/^第 \d+ 行，第 \d+ 欄：/,'').replace(/\s+\(CE(\d+)\)$/,'(CE$1)')
}

async function main() {
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out)
  const raw=await input(fixture),spec=JSON.parse(raw)
  const calendar=JSON.parse(await verified(spec.calendar))
  const minuteBytes=gunzipSync(await verified(spec.minuteAPI)), minute=JSON.parse(minuteBytes)
  assert.equal(sha(minuteBytes),spec.minuteAPI.response_sha256)
  assert.equal(minute.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minute.cutoff,spec.through)
  const extra={calendar,minutes:{2330:minute.minutes}}
  const {pineTickerContext} = await import('../../src/pine-tickers.ts')
  const {requestHistoryDepth} = await import('../../src/pine-request-history.ts')
  const feeds=new Map(), originals={}, expectedLogs=new Map(), captured=new Map(), nativeControls=new Map(), peerControls=new Map()
  for (const [symbol,ref] of Object.entries(spec.sites)) feeds.set(symbol,await openSiteFeed(spec,ref,undefined,extra))
  const shorter=JSON.parse(gunzipSync(await verified(spec.peerOverlap.input)))
  const longer=JSON.parse(gunzipSync(await verified(spec.sites['0050'])))
  for(const instrument of longer.instruments){
    const dates=new Map(instrument.bars.map(b=>[b.date,b]))
    const overlap=shorter.instruments.find(s=>s.symbol===instrument.symbol).bars
    assert.equal(overlap.length,spec.peerOverlap.days)
    for(const row of overlap)for(const key of spec.peerOverlap.fields)assert.equal(dates.get(row.date)?.[key],row[key])
  }
  for(const ref of spec.nativeControls){
    const rows=parseChartExport(await original(ref),['bar_close_time','volume_shares'],{allowExtra:true,includeVolume:false})
    nativeControls.set(ref.timeframe,rows.map(({bar,values:[closeTime,volume]})=>{
      assert.ok(closeTime>bar.time&&Number.isFinite(volume))
      return {...bar,closeTime,volume}
    }))
  }
  await verified(spec.controlProgram)
  for(const ref of spec.peerControls) peerControls.set(ref.symbol+'/'+ref.timeframe,await requestedCandles(ref))
  const feedFor=id=>{
    const symbol=pineTickerContext(id).symbol, feed=feeds.get(symbol.split(':').at(-1))
    assert.ok(feed,'Missing site prices for '+symbol)
    return feed
  }
  for(const [key,ref] of Object.entries(spec.sources)) originals[key]=(await verified(ref)).toString('utf8')
  for(const ref of spec.logs) {
    const csv=(await original(ref)).toString('utf8'), messages=messagesFromCSV(csv)
    const dates=csv.trimEnd().split(/\r?\n/).slice(1).map(line=>line.slice(0,line.indexOf(',')))
    assert.equal(messages.length,ref.rows)
    assert.equal(new Set(messages).size,ref.rows)
    assert.equal(dates.length,messages.length)
    expectedLogs.set(ref.capture,messages.map((message,i)=>'['+dates[i]+'] '+message))
  }
  for(const c of spec.captures){
    captured.set(c.id,nativeRows(await original(c),c,spec.columns[c.source]))
    if(c.repeatOf)assert.equal(c.csv_sha256===spec.captures.find(r=>r.id===c.repeatOf).csv_sha256,c.byteIdentical)
  }
  const report={fixture,fixture_sha256:sha(raw),through:spec.through,cases:[],compiler:[]}
  try {
    await withPineBrowser(dist,async(page,worker)=>{
      report.runtime_sha256=worker
      let referencePeer
      await page.exposeFunction('readPineSiteData',async(resource,[id,timeframe,range])=>{
        const feed=feedFor(id)
        if(resource==='bars'&&referencePeer){
          const context=pineTickerContext(id)
          assert.equal(context.symbol,referencePeer.symbol)
          assert.equal(context.adjustment,'none')
          assert.equal(context.chart,'standard')
          assert.ok(!context.currency&&context.session!=='extended')
          assert.equal(timeframe,referencePeer.timeframe)
          const rows=referencePeer.bars.filter(b=>(range?.from==null||b.time>=range.from)&&(range?.to==null||b.time<=range.to))
          return {value:range?.limit==null?rows:rows.slice(-range.limit)}
        }
        return {value:resource==='symbol'?await feed.lookupSymbolInfo(id):await feed.loadRange({symbol:id,timeframe},range??{})}
      })
      const primary=feedFor(spec.chart), info=await primary.lookupSymbolInfo(spec.chart)
      const options={hostData:true,fullDiagnostic:true,seriesTitles:true,logs:true,calendars:Object.groupBy(calendar,d=>d.date.slice(0,4))}
      const market=timeframe=>({symbol:spec.chart,timeframe,session:spec.session,symbolInfo:info})
      const history=await primary.loadRange(market('1D'),{})
      for(const {id,source,source_sha256,diagnostic} of JSON.parse(await verified(spec.compiler))) {
        assert.equal(sha(source),source_sha256,id)
        const r=await executeChart(page,source,history.slice(-24),market('1D'),false,[],[],[],'static',{},[],options)
        report.compiler.push({id,source_sha256,status:r.status,expected:diagnostic,site:r.message??null,
          matched:r.status==='diagnostic'&&!r.rendered&&firstDiagnostic(r.message)===diagnostic})
      }
      for(const c of spec.captures) {
        const titles=spec.columns[c.source],rows=captured.get(c.id)
        const chart=market(c.timeframe), siteBars=await primary.loadRange(chart,{}), site=siteBars.slice(-c.calculatedBars)
        const peerTF=c.period||c.timeframe, rawID='='+JSON.stringify({adjustment:'none',symbol:c.issuer})
        const hasPeer=c.source!=='compare'
        const peers=hasPeer?byTime(await feedFor(rawID).loadRange({symbol:rawID,timeframe:peerTF,session:spec.session},{})):null
        const zeroDepth=requestHistoryDepth(undefined,Infinity,c.calculatedBars,c.timeframe,peerTF)===0
        // The alias script requests its own chart's symbol. Its independent OHLCV
        // control is the original matrix export on that same resolution.
        const control=c.source==='alias'?byTime(captured.get('2330-'+c.timeframe+'-chart').map(r=>({time:r.bar.time,bar:peerBar(r)}))):null
        const eligible=[], reasons={}, first={}
        for(const [i,row] of rows.entries()) {
          const b=site[i]
          let reason, native=row.bar, local=b
          if(site[0]?.time!==rows[0].bar.time||!sameBar(b,native))reason='chart'
          else if(hasPeer){
            native=control?control.get(row.bar.time)?.bar:peerBar(row)
            local=native?peers.get(native.time):null
            if(!native?!zeroDepth:!sameBar(local,native))reason='requested'
            if(control && (native?.time!==row.values[3] || native?.close!==row.values[4]))reason='aliasControl'
          }
          if(reason){reasons[reason]=(reasons[reason]??0)+1;first[reason]??={time:row.bar.time,native,site:local??null}}
          else eligible.push(row)
        }
        const initialInputs={'@pine/calc_bars_count':c.calculatedBars}
        if(c.source==='matrix')Object.assign(initialInputs,{issuer:c.issuer,period:c.period})
        if(c.source==='alias')initialInputs.alternate=c.alternate
        const run=await executeChart(page,originals[c.source],siteBars,chart,false,titles,[],[],'static',{},[],
          {...options,initialInputs})
        const all=compare(run,titles,rows),sameInputs=compare(run,titles,eligible)
        const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
          input:{siteStart:site[0]?.time,nativeStart:c.first,eligible:eligible.map(r=>r.bar.time),excluded:reasons,first},all,sameInputs}
        if(expectedLogs.has(c.id)){
          const expected=expectedLogs.get(c.id),actual=run.logs.filter(log=>log.level==='log'&&/^\[[^\]]+\] OPT\|/.test(log.text)).map(log=>log.text)
          entry.logs={expected,actual,matched:expected.length===actual.length&&expected.every((value,i)=>value===actual[i])}
        }
        const reference=nativeControls.get(c.timeframe)
        assert.ok(rows.every((row,i)=>sameBar(row.bar,reference.at(i-rows.length))),c.id)
        const rawBars=peerControls.get(c.issuer+'/'+peerTF)
        assert.ok(rawBars?.length,c.id)
        if(hasPeer){
          const source=byTime(rawBars)
          for(const row of rows){
            const native=control?control.get(row.bar.time)?.bar:peerBar(row)
            if(native) assert.ok(sameBar(native,source.get(native.time)),c.id+' source '+native.time)
          }
        }
        referencePeer={symbol:c.issuer,timeframe:peerTF,bars:rawBars}
        try {
          const nativeRun=await executeChart(page,originals[c.source],reference,chart,false,titles,[],[],'static',{},[],
            {...options,initialInputs})
          entry.nativeControl=compare(nativeRun,titles,rows)
        } finally {referencePeer=undefined}
        report.cases.push(entry)
      }
    })
  } finally {for(const feed of feeds.values())feed.destroy()}
  const sum=(section,k)=>report.cases.reduce((n,c)=>n+(c[section][k]??0),0)
  report.summary={captures:report.cases.length,models:report.cases.filter(c=>c.all.status==='model').length,
    allReadings:sum('all','compared'),allDifferences:sum('all','differences'),
    sameInputBars:report.cases.reduce((n,c)=>n+c.input.eligible.length,0),sameReadings:sum('sameInputs','compared'),
    sameDifferences:sum('sameInputs','differences'),nativeLogsMatched:report.cases.filter(c=>c.logs?.matched).length,
    nativeControlCases:report.cases.filter(c=>c.nativeControl?.status==='model').length,
    nativeControlReadings:report.cases.reduce((n,c)=>n+(c.nativeControl?.compared??0),0),
    nativeControlDifferences:report.cases.reduce((n,c)=>n+(c.nativeControl?.differences??0),0),
    compilerMatched:report.compiler.filter(d=>d.matched).length,compilerTotal:report.compiler.length}
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.summary))
  if(report.summary.models!==spec.captures.length||report.summary.compilerMatched!==report.compiler.length||
     report.summary.nativeLogsMatched!==expectedLogs.size||report.summary.sameDifferences||
     report.summary.nativeControlCases!==spec.captures.length||
     report.summary.nativeControlDifferences)process.exitCode=1
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
module.exports={requestedCandles}
