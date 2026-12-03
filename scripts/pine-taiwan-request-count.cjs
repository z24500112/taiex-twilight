// node --experimental-strip-types scripts/pine-taiwan-request-count.cjs <preview> <report> [--baseline]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')

const name='pine-tv-taiwan-request-count-20261125.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const number=text=>text==='NaN'?NaN:Number(text)

async function messages(spec){
  const packed=await read(spec.file), bytes=gunzipSync(packed)
  assert.equal(sha(packed),spec.sha256,spec.id)
  assert.equal(sha(bytes),spec.csv_sha256,spec.id)
  const logs=messagesFromCSV(bytes.toString('utf8'))
  assert.equal(logs.length,spec.records,spec.id)
  return logs
}

async function quotes(fixture,id){
  const spec=fixture.atrCaptures.find(capture=>capture.id===id)
  const logs=await messages(spec)
  const pending=new Set(logs.filter(line=>line.startsWith('AMETA|')).flatMap(line=>{
    const [time,,,,confirmed]=line.split('|')[5].split(',')
    return confirmed==='false'?[Number(time)]:[]
  }))
  const bars=logs.filter(line=>line.startsWith('AWIN|')).map(line=>{
    const [time,closeTime,open,high,low,close,volume]=line.split('|')[1].split(',').map(number)
    return {time,closeTime,open,high,low,close,volume,forming:pending.has(time),session:'regular',missing:false,gapBefore:false}
  })
  assert.deepEqual([bars.length,bars[0]?.time,bars.at(-1)?.time],[spec.bars,spec.first,spec.last],id)
  return bars
}

async function original(spec){
  const source=(await read(spec.sourceFile??spec.file)).toString('utf8').replaceAll('\r\n','\n')
  assert.equal(sha(source),spec.source_sha256,spec.id)
  assert.equal(source.split('\n')[0],'//@version='+spec.version,spec.id)
  return source
}

async function main(){
  const [dist,output,mode]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report destination')
  const bytes=await read(name), fixture=JSON.parse(bytes)
  const baseline=mode&&mode!=='--baseline'?JSON.parse(await readFile(mode,'utf8')):undefined
  if(baseline)assert.equal(baseline.fixture_sha256,sha(bytes),'Baseline fixture')
  const marketBytes=await read(fixture.inputs), marketFixture=JSON.parse(marketBytes)
  const [daily,hours,archiveBytes,calendarBytes,{createPineFeed}]=await Promise.all([
    quotes(marketFixture,'windows-00981a-d'),quotes(marketFixture,'windows-00981a-60'),
    read(marketFixture.siteArchive),read(marketFixture.calendar),import('../web/src/pine-feed.ts'),
  ])
  const site=siteFeed(JSON.parse(gunzipSync(archiveBytes)),JSON.parse(calendarBytes),createPineFeed)
  try{
    const symbol=fixture.host, symbolInfo=await site.lookupSymbolInfo(symbol)
    const market={symbol,timeframe:'1D',session:'regular',symbolInfo}
    const independent=await site.loadRange(market,{})
    const known=new Map(daily.map(bar=>[bar.time,bar]))
    const matchedBars=independent.filter(bar=>['closeTime','open','high','low','close'].every(key=>
      sameNumericValue(bar[key],known.get(bar.time)?.[key])))
    assert.ok(matchedBars.length && daily.at(-1).forming && !hours.at(-1).forming)
    const inputs=[{symbol,timeframe:'60',symbolInfo,bars:hours}]
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const diagnostics=[]
      for(const spec of fixture.diagnostics){
        const source=await original(spec)
        const value=await executeChart(page,source,daily,market,false,[],inputs,[],'live',{},[],{logs:true,reads:true})
        const phase=value.prepared?'runtime':'compile'
        const {status,message,reads}=value
        const [,line,column]=message?.match(/^第 (\d+) 行，第 (\d+) 欄：/)??[]
        const location=line?{line:Number(line),column:Number(column)}:undefined
        const matched=status==='diagnostic'&&phase===spec.phase&&message?.includes(spec.message)&&
          (spec.phase!=='compile'||location?.line===spec.line&&location?.column===spec.column)
        diagnostics.push({id:spec.id,version:spec.version,expected:{phase:spec.phase,message:spec.message,line:spec.line,column:spec.column,code:spec.code},
          source_sha256:spec.source_sha256,actual:{status,phase,message,location,reads},matched:!!matched})
        console.log(JSON.stringify(diagnostics.at(-1)))
      }
      const results=[]
      for(const spec of fixture.valid){
        const [source,reference]=await Promise.all([original(spec),messages(spec)])
        assert.equal(reference.length,1,spec.id)
        const [time,closeTime,...expected]=reference[0].split('|')[3].split(',').map(number)
        const clock=expected.pop()
        assert.ok(matchedBars.some(bar=>bar.time===time&&bar.closeTime===closeTime),spec.id)
        const run=await executeChart(page,source,daily,market,false,[],inputs,[],'live',{},[],{logs:true,reads:true,replayStartAt:clock})
        const actual=pineMessages(run.logs,/^A(?:COUNT|DEFAULT)\|/)
        const match=run.status==='model'&&actual.length===1&&actual[0]===reference[0]
        const result={id:spec.id,version:spec.version,source_sha256:spec.source_sha256,csv_sha256:spec.csv_sha256,
          time,closeTime,expected,reference:reference[0],output:actual,status:run.status,message:run.message,reads:run.reads,matched:match}
        results.push(result)
        console.log(JSON.stringify(result))
      }
      const summary={diagnostics:diagnostics.length,diagnosticsMatched:diagnostics.filter(row=>row.matched).length,
        values:results.length,valuesMatched:results.filter(row=>row.matched).length}
      await writeFile(output,JSON.stringify({runtime_sha256,fixture:name,fixture_sha256:sha(bytes),inputs:fixture.inputs,
        inputs_sha256:sha(marketBytes),source:{daily:daily.length,hour:hours.length,siteDailyMatched:matchedBars.length,
          siteDaily:independent.length,siteArchive:marketFixture.siteArchive,site_sha256:sha(archiveBytes),
          calendar:marketFixture.calendar,calendar_sha256:sha(calendarBytes)},
        baseline:baseline&&{runtime_sha256:baseline.runtime_sha256,summary:baseline.summary},diagnostics,results,summary},null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(mode!=='--baseline'&&(summary.diagnostics!==summary.diagnosticsMatched||summary.values!==summary.valuesMatched))process.exitCode=1
    })
  }finally{site.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
