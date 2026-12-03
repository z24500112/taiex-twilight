const assert = require('node:assert/strict')
const {readFile, readdir, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, openSiteFeed} = require('./pine-taiwan-market.cjs')
const {siteData} = require('./pine-taiwan-resolution-units.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')
const {replayMomentumProbes} = require('./pine-taiwan-momentum-probes.cjs')

const fixture = 'pine-tv-taiwan-momentum-20261129.json'
const peer = 'TWSE_DLY:2317'
const fields = ['time','closeTime','open','high','low','close','volume']
const sameBar = (a,b) => !!a && !!b && !b.forming && !b.missing && fields.every(k=>a[k]===b[k])

function candle(values) {
  assert.equal(values.length,8)
  const [index,...numbers]=values.map(Number)
  assert.ok(Number.isSafeInteger(index) && numbers.every(Number.isFinite) && numbers[0]<numbers[1])
  return {index,bar:Object.fromEntries(fields.map((k,i)=>[k,numbers[i]]))}
}

function observed(lines,reference=true) {
  const rows=[]
  for(const line of lines){
    const [kind,a,b,c,d]=line.split(';')
    if(kind==='MVH'||kind==='MVC'){
      const quote=kind==='MVH'?a.split('|')[0].split(':').slice(3):b.split(':')
      const market=reference?candle(quote):{index:Number(quote[0]),bar:{time:Number(quote[1])}}
      rows.push({...market,own:line,requests:[],children:[]})
      continue
    }
    const row=rows.at(-1)
    if(reference)assert.equal(Number(a),row.bar.time)
    if(kind==='MVR')row.requests=[b,c,d]
    else if(kind==='MVL')row.size=Number(b)
    else{
      assert.equal(kind,'MVI')
      if(reference)assert.equal(Number(b),row.children.length)
      row.children[Number(b)]=c
    }
  }
  if(reference)for(const [index,row] of rows.entries()){
    assert.equal(row.index,index)
    assert.equal(row.children.length,row.size??0)
  }
  return rows
}

function diagnosticResult(ref,run) {
  const message=run.message??'', runtime=ref.stage==='runtime'
  const markers=runtime?[]:[...new Map(ref.markers.map(marker=>[marker.position+' '+marker.message,marker])).values()]
  const matchedMarkers=markers.map(marker=>{
    const [,line,column]=marker.position.match(/Error at (\d+):(\d+)\./)
    return message.includes(marker.message) && message.includes('第 '+line+' 行，第 '+column+' 欄')
  })
  const location=ref.at?.split(':').at(-1)
  const frames=(ref.nativeStack??[]).flatMap((entry,i,stack)=>{
    const name=entry.match(/^- generic: "?(#?\w+\(\))"?$/)?.[1],line=stack[i+1]?.match(/^- text: :(\d+)$/)?.[1]
    return name&&line?[name+':'+line]:[]
  })
  const framesMatched=!ref.nativeStack||frames.length>0&&frames.every(frame=>message.includes(frame))
  const matched=run.status==='diagnostic' && (runtime ? run.prepared && framesMatched &&
    message.includes(ref.title.match(/RE\d+/)[0]) && message.includes(ref.message) &&
    (message.includes(ref.at)||message.includes('（第 '+location+' 行）')) :
    !run.prepared && matchedMarkers.length>0 && matchedMarkers.every(Boolean))
  return {id:ref.id,status:run.status,prepared:run.prepared,message:message||null,matched,...(!runtime&&{matchedMarkers})}
}

function lane(run,native,pattern=/^MV[HRLIC];/) {
  const messages=pineMessages(run.logs,pattern)
  const differences=[]
  for(let i=0;i<Math.max(messages.length,native.length);i++)
    if(messages[i]!==native[i])differences.push(i)
  return {messages,status:run.status,...(run.message&&{message:run.message}),rows:messages.length,
    sha256:sha(JSON.stringify(messages)),differences}
}

// Require the same chart calculation origin and the full price history read
// by each accepted observation. Local calls can skip bars or run in a loop.
function sameInputs(ref,rows,siteBars,nativeFeeds,siteFeeds,actual) {
  const local=siteBars.slice(-ref.count), records=observed(actual,false)
  const byTime=new Map(records.map(r=>[r.bar.time,r]))
  const equalHosts=rows.map((r,i)=>sameBar(r.bar,local[i]))
  const unequalHostFields={}
  for(const [i,row] of rows.entries()){
    const bar=local[i]
    const unequal=!bar?['absent']:bar.missing||bar.forming?[bar.missing?'missing':'forming']:
      fields.filter(name=>bar[name]!==row.bar[name])
    for(const name of unequal)unequalHostFields[name]=(unequalHostFields[name]??0)+1
  }
  const requested=new Map(nativeFeeds.map((feed,i)=>{
    const localFeed=siteFeeds[i].bars.slice(-48)
    return [feed.timeframe,feed.bars.length===localFeed.length&&feed.bars.every((b,j)=>sameBar(b,localFeed[j]))]
  }))
  const aligned=[],mismatches=[],excluded={}
  let prefix=true,timesMatch=true
  for(const [i,row] of rows.entries()){
    const localRow=byTime.get(row.bar.time)
    prefix &&= equalHosts[i]
    timesMatch &&= row.bar.time===local[i]?.time && row.bar.closeTime===local[i]?.closeTime
    const sameAt=index=>index<0||equalHosts[index]
    const history=ref.source==='market' ? [i,i-1,i-ref.period,i-1-i%ref.period].every(sameAt) : prefix
    function compare(slot,inputsMatch,expected,output){
      if(!inputsMatch){excluded[slot]=(excluded[slot]??0)+1;return}
      aligned.push([i,slot])
      if(output!==expected)mismatches.push([i,slot,output??null])
    }
    compare('host',history,row.own,localRow?.own)
    if(!row.requests.length)continue
    // The whole requested dataset and the chart's time grid determine the
    // merge. This conservative mask also covers gaps_on and no intrabars.
    const eligible=tf=>equalHosts[i]&&timesMatch&&requested.get(tf)
    for(const [slot,tf] of [ref.timeframe,'1W','1W'].entries())
      compare(['peer','weekly','gaps'][slot],eligible(tf),row.requests[slot],localRow?.requests[slot])
    compare('intrabar-count',eligible('1'),row.size,localRow?.size)
    for(const [j,child] of row.children.entries())
      compare('intrabar-'+j,eligible('1'),child,localRow?.children[j])
  }
  return {aligned,mismatches,excluded,hostInputs:{bars:rows.length,matched:equalHosts.filter(Boolean).length,unequalHostFields}}
}

async function main() {
  const [dist,file]=process.argv.slice(2)
  assert.ok(dist&&file,'Usage: pine-taiwan-momentum.cjs DIST REPORT')
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const site=await siteData(spec),extraRef=spec.additionalPrices
  const calendar=Object.values(site.calendars).flat()
  const minuteFile='pine-site-taiwan-trade-minutes-20261203-momentum-sources.json'
  const minuteBytes=await input(minuteFile),minuteSpec=JSON.parse(minuteBytes)
  const apiBytes=gunzipSync(await verified(minuteSpec.response)),api=JSON.parse(apiBytes)
  assert.equal(sha(apiBytes),minuteSpec.response.response_sha256)
  assert.equal(api.input_sha256,sha(await verified(minuteSpec.inputs)))
  assert.equal(api.cutoff,spec.through)
  const extra=await openSiteFeed(spec,extraRef,null,{calendar,minutes:api.minutes,adjustments:api.adjustments})
  const report={fixture,fixture_sha256:sha(bytes),additionalPrices:extraRef,
    additionalMinutes:{file:minuteFile,sha256:sha(minuteBytes)},cases:[],diagnostics:[]}
  const chunks=(await readdir(path.join(dist,'assets'))).filter(f=>/^PineWorkspace-[\w-]+\.js$/.test(f))
  assert.equal(chunks.length,1)
  report.renderer_sha256=sha(await readFile(path.join(dist,'assets',chunks[0])))
  const sources=new Map(),cases=new Map(),direct=new Map()
  for(const [id,ref] of Object.entries(spec.sources))sources.set(id,(await verified(ref)).toString('utf8'))
  for(const ref of spec.captures){
    const raw=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
    assert.equal(sha(raw),ref.csv_sha256)
    const lines=messagesFromCSV(raw.toString('utf8')),rows=observed(lines)
    assert.deepEqual([lines.length,rows.length,rows[0].bar.time,rows.at(-1).bar.time],[ref.rows,ref.count,ref.first,ref.last])
    const quotes=rows.map(r=>r.bar)
    cases.set(ref.id,{lines,rows,quotes})
    if(ref.symbol===peer && ref.source==='market')direct.set(ref.timeframe,quotes)
  }
  assert.equal(direct.size,9)
  try{
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      async function run(source,bars,market,feeds,initialInputs) {
        return executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{
          initialInputs,logs:true,fullDiagnostic:true,calendars:site.calendars})
      }
      const execute=(id,...args)=>run(sources.get(id),...args)
      for(const ref of spec.captures){
        const {lines,rows,quotes}=cases.get(ref.id)
        const other=ref.symbol==='TPEX:6488'||ref.symbol==='TWSE_DLY:0050'
        let host
        if(other){
          const cfg={symbol:ref.symbol,session:spec.session,timeframe:ref.timeframe}
          host={...cfg,symbolInfo:await extra.lookupSymbolInfo(ref.symbol),bars:await extra.loadRange(cfg,{})}
        }else host=await site.market(ref.symbol,ref.timeframe)
        const frames=ref.period?[...new Set([ref.timeframe,'1W','1'])]:[]
        const siteFeeds=await Promise.all(frames.map(tf=>site.market(peer,tf)))
        const nativeFeeds=siteFeeds.map(f=>({...f,bars:direct.get(f.timeframe)}))
        const settings={'@pine/calc_bars_count':ref.count,...(ref.period&&{period:ref.period})}
        const {messages,...native}=lane(await execute(ref.source,quotes,host,nativeFeeds,settings),lines)
        native.changes=native.differences.map(i=>({record:i,expected:lines[i]??null,actual:messages[i]??null}))
        const confirmed=host.bars.filter(b=>!b.forming&&!b.missing)
        let local
        if(confirmed.some(b=>b.time>=ref.first&&b.time<=ref.last)){
          const {messages,...siteOutcome}=lane(await execute(ref.source,host.bars,host,siteFeeds,settings),lines)
          local={...siteOutcome,...sameInputs(ref,rows,host.bars,nativeFeeds,siteFeeds,messages)}
        }else local={status:'unavailable',reason:'No confirmed site candles in the native chart window',
          siteRange:[confirmed[0]?.time??null,confirmed.at(-1)?.time??null],nativeRange:[ref.first,ref.last]}
        report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,native,site:local})
      }
      const daily=await site.market('TWSE_DLY:2330','1D')
      for(const ref of spec.diagnostics)
        report.diagnostics.push(diagnosticResult(ref,await execute(ref.id,daily.bars,daily,[],{})))
      report.probes=await replayMomentumProbes({run,site,primary:spec,cases,diagnosticResult,lane,sameBar})
    })
  }finally{extra.destroy();site.close()}
  await writeFile(file,JSON.stringify(report)+'\n')
  const allCases=[...report.cases,...report.probes.cases]
  const allDiagnostics=[...report.diagnostics,...report.probes.diagnostics,...report.probes.compilerDiagnostics]
  const wrong=allCases.filter(c=>c.native.status!=='model'||c.native.differences.length||
    c.site.mismatches?.length||!['model','unavailable'].includes(c.site.status)).length
  const diagnostics=allDiagnostics.filter(d=>d.matched).length
  console.log(allCases.length,'captures,',wrong,'with differences,',diagnostics,'of',allDiagnostics.length,'diagnostics matched')
  if(wrong||diagnostics!==allDiagnostics.length)process.exitCode=1
}

if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
