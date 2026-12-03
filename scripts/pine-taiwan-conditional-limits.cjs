// Usage: node --experimental-strip-types scripts/pine-taiwan-conditional-limits.cjs <preview> <report> [site API log] [baseline report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles,marketOf,record,totals} = require('./pine-taiwan-earnings.cjs')
const {feedFiles,symbolWithMode} = require('./pine-taiwan-share-actions.cjs')
const {dailyRefreshFromAPI,parseLogs,siteArchive} = require('./pine-taiwan-lower-timeframes.cjs')

const fixtureName = 'pine-tv-taiwan-conditional-limits-20261125.json'
const minutesName = 'pine-tv-taiwan-lower-timeframes-20261124.json'
const quoteFields = ['time','closeTime','open','high','low','close','volume']
const outputs = {
  TWCOND:{fields:['open','close','length'],plots:[['Conditional length','length']]},
  TWNUM:{fields:['open','close','ifValue','switchValue'],plots:[['If return','ifValue'],['Switch return','switchValue']]},
  TWSTR:{fields:['index','unitLength','length'],plots:[['String length','length']]},
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(path.join(replayInputs,file))
const sameQuote=(a,b)=>!!b&&quoteFields.every(field=>sameNumericValue(a[field],b[field]))

async function sourceOf(program) {
  const source=(await read(program.file)).toString('utf8').replaceAll('\r\n','\n').trimEnd()
  assert.equal(sha(source),program.sha256,program.file)
  return source
}

async function loadDaily(fixture) {
  const spec=fixture.captures.find(row=>row.id==='daily')
  const {raw}=await captureFiles({...spec,program:fixture.sources[spec.program]})
  const messages=messagesFromCSV(raw.toString('utf8'))
  assert.equal(messages.pop(),`TWDAYMETA~${fixture.symbol}~D~${fixture.timezone}~${fixture.session}`)
  assert.equal(messages.length,spec.rows)
  const bars=messages.map((line,index)=>{
    const [tag,i,...rest]=line.split('~'), state=rest.pop()
    const values=rest.map(Number)
    assert.equal(tag,'TWDAY')
    assert.equal(Number(i),index)
    assert.equal(values.length,quoteFields.length)
    assert.ok(state==='confirmed'||state==='forming')
    assert.ok(values.every(Number.isFinite)&&values[1]>values[0])
    return {...Object.fromEntries(quoteFields.map((field,j)=>[field,values[j]])),forming:state==='forming'}
  })
  assert.deepEqual([bars[0].time,bars.at(-1).time],[spec.first,spec.last])
  assert.ok(bars.every((row,i)=>!i||row.time>bars[i-1].time))
  return bars
}

function logRows(messages,marker) {
  const rows=new Map(), {fields}=outputs[marker]
  let effects=0
  for(const message of messages){
    const [tag,stamp,...values]=message.split('~')
    assert.equal(tag,marker)
    if(stamp==='branch'){ effects++; continue }
    const time=Number(stamp)
    assert.ok(Number.isSafeInteger(time)&&!rows.has(time)&&values.length===fields.length,message)
    rows.set(time,{...Object.fromEntries(fields.map((field,i)=>[field,Number(values[i])])),...marker==='TWCOND'&&{effects}})
    effects=0
  }
  assert.equal(effects,0,'Unpaired branch diagnostic')
  return rows
}

async function originalLowerInputs(minutes,daily,expectedBar) {
  const spec=minutes.captures.find(row=>row.id==='2330-1D-v5')
  const readLogs=async capture=>messagesFromCSV((await captureFiles({...capture,program:minutes.sources[capture.version]})).raw.toString('utf8'))
  const parentLogs=await readLogs(spec), parent=parseLogs(parentLogs), pools=new Map()
  for(const group of parent.series.values()){
    const id=group.symbol+'/'+group.frame
    if(!pools.has(id))pools.set(id,[])
    pools.get(id).push(...group.values)
  }
  const sourceGroup=parent.series.get(`${daily[expectedBar].time}/2330/1`)
  assert.ok(sourceGroup?.count>0,'The original diagnostic needs the first failing child array')
  const feeds=await Promise.all([...pools].map(async ([id,bars])=>{
    const [symbol,frame]=id.split('/')
    const capture=minutes.captures.find(row=>row.symbol===symbol&&row.frame===frame&&row.version===6)
    assert.ok(capture,id)
    const separate=parseLogs(await readLogs(capture))
    const requested=new Map(bars.map(bar=>[bar.time,bar]))
    const independent=[...separate.chart.values()].map(row=>row.raw)
    const quotes=[...new Map(independent.map(bar=>[bar.time,bar])).values()].map(bar=>requested.get(bar.time)??bar)
    for(const [time,bar] of requested)if(!separate.chart.has(time))quotes.push(bar)
    quotes.sort((a,b)=>a.time-b.time)
    return feedFiles(new Map([[symbolWithMode(`TWSE:${symbol}`,'none'),quotes]]),{timeframe:frame},minutes)
  }))
  const dailyRaw=daily.map(bar=>parent.chart.get(bar.time)?.raw??bar)
  feeds.push(feedFiles(new Map([[symbolWithMode('TWSE:2330','none'),dailyRaw]]),{timeframe:'1D'},minutes))
  const minuteQuotes=feeds.flat().find(feed=>feed.timeframe==='1'&&feed.symbol.includes('TWSE:2330')).bars
  const start=minuteQuotes.findIndex(bar=>bar.time===sourceGroup.values[0].time)
  assert.ok(start>=2)
  // The two earlier candles are needed for the original expression's SMA.
  const samples=minuteQuotes.slice(start-2,start+sourceGroup.count)
  for(const [i,bar] of sourceGroup.values.entries()){
    assert.ok(sameQuote(bar,samples[i+2]),'Requested quote '+i)
    assert.ok(sameNumericValue(bar.previous,samples[i+1].close), 'Requested previous close '+i)
    assert.ok(sameNumericValue(bar.sma3,samples.slice(i,i+3).reduce((sum,row)=>sum+row.close,0)/3), 'Requested SMA '+i)
  }
  const label=`${sourceGroup.time}~2330~1~`
  const expectedText=childTextRows(parentLogs,label)
  assert.equal(expectedText.length,sourceGroup.count)
  const source=await sourceOf(minutes.sources[5])
  return {feeds:feeds.flat(),label,expectedText,samples,source,scope:{time:sourceGroup.time,childBars:sourceGroup.count,warmup:samples.slice(0,2)}}
}

function childTextRows(logs,label) {
  const messages=[...new Set(logs.filter(line=>line.startsWith('TWCHUNK~'+label)))]
  return messages.flatMap(line=>line.split('~')[6].split(';'))
}

async function compareChildText(page,lower,daily,market,calendars,feeds=lower.feeds,matched) {
  const run=await executeChart(page,lower.source,daily,market,false,[],feeds,[],'static',{},[],{calendars,logs:true})
  if(run.status!=='model')return {status:run.status,message:run.message}
  const actual=childTextRows(pineMessages(run.logs,/^TWCHUNK~/),lower.label)
  const checks={}, fields=[...quoteFields,'previous','sma3']
  for(const [i,text] of lower.expectedText.entries()){
    if(matched&&!matched.has(i))continue
    const cells=text.split(','), found=actual[i]?.split(',')??[]
    for(const [j,field] of fields.entries())record(checks,field,i,cells[j],found[j])
  }
  return {status:run.status,rows:actual.length,totals:totals(Object.values(checks)),checks}
}

async function siteChildText(page,lower,site,market,calendars,confirmedParents) {
  const parents=site.lookup.get('2330-1D'), parent=parents.find(row=>row.time===lower.scope.time)
  if(!parent||!confirmedParents.has(parent.time))return {status:'source',compared:0}
  const minutes=site.lookup.get('2330-1'), first=minutes.findIndex(row=>row.closeTime>parent.time)
  if(first<2)return {status:'source',compared:0}
  const inParent=minutes.slice(first).filter(row=>row.closeTime<=parent.closeTime)
  const rows=minutes.slice(first-2,first).concat(inParent), included=new Set()
  const inputDifferences=[]
  for(let i=0;i<lower.scope.childBars;i++){
    const window=[0,1,2].flatMap(k=>{
      const native=lower.samples[i+k], actual=rows[i+k]
      if(sameQuote(native,actual))return []
      const fields=quoteFields.filter(field=>!actual||!sameNumericValue(native[field],actual[field])).map(field=>
        ({field,native:native[field],site:actual?.[field]??null}))
      return [{barsBack:2-k,time:native.time,fields}]
    })
    if(!window.length)included.add(i)
    else inputDifferences.push({time:lower.samples[i+2].time,window})
  }
  const tape={sameInputs:included.size,nativeBars:lower.scope.childBars,siteBars:inParent.length,inputDifferences}
  if(!included.size)return {status:'source',...tape}
  const result=await compareChildText(page,lower,parents,{...market,symbolInfo:site.info.get('2330')},calendars,site.feeds,included)
  return {...result,...tape}
}

async function replay(page,sample,bars,market,calendars,matched) {
  const {spec,source,rows}=sample, {plots}=outputs[spec.marker]
  const run=await executeChart(page,source,bars,market,false,plots.map(([name])=>name),[],[],'static',{},[],{calendars,logs:true})
  if(run.status!=='model')return {status:run.status,message:run.message}
  const actual=logRows(pineMessages(run.logs,new RegExp('^'+spec.marker+'~')),spec.marker), checks={}
  const rendered=new Map(plots.map(([name])=>[name,new Map((run.plots?.[name]??[]).map(point=>[point.time,point.value]))]))
  for(const [time,expected] of rows){
    if(!matched.has(time))continue
    record(checks,'log.present',time,true,actual.has(time))
    for(const [name,value] of Object.entries(expected))record(checks,'log.'+name,time,value,actual.get(time)?.[name])
    for(const [name,field] of plots)record(checks,'plot.'+name,time,expected[field],rendered.get(name).get(time))
  }
  return {status:run.status,totals:totals(Object.values(checks)),checks}
}

async function main() {
  const [preview,out,receipt,beforeFile]=process.argv.slice(2)
  assert.ok(preview&&out,'Pass a preview build and a report path')
  const [nativeBytes,minuteBytes,calendarBytes]=await Promise.all([read(fixtureName),read(minutesName),read('pine-site-calendar-multiples-20261124.json')])
  const fixture=JSON.parse(nativeBytes), minutes=JSON.parse(minuteBytes), calendar=JSON.parse(calendarBytes)
  const inputs={native:sha(nativeBytes),minutes:sha(minuteBytes),calendar:sha(calendarBytes)}
  const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4)), market=marketOf(fixture)
  const daily=await loadDaily(fixture), bars=daily.slice(-16)
  const matched=new Set(bars.map(bar=>bar.time))
  const samples=await Promise.all(fixture.captures.filter(spec=>spec.id!=='daily').map(async spec=>{
    const {raw,source}=await captureFiles({...spec,program:fixture.sources[spec.program]})
    const rows=logRows(messagesFromCSV(raw.toString('utf8')),spec.marker)
    assert.deepEqual([...rows.keys()],[...matched],spec.id)
    return {spec,source,rows}
  }))
  const longBar=fixture.diagnostics.find(row=>row.program==='long-v5').bar
  const lower=await originalLowerInputs(minutes,daily,longBar)
  const dailyRefresh=receipt?await dailyRefreshFromAPI(receipt,inputs):[]
  const site=receipt&&await siteArchive(minutes,receipt,inputs,calendar,{fullDaily:true,dailyRefresh})
  const siteBars=site?.lookup.get('2330-1D').filter(bar=>matched.has(bar.time))
  const siteByTime=siteBars&&new Map(siteBars.map(bar=>[bar.time,bar])), siteMatched=new Set(), inputDifferences=[]
  if(siteByTime)for(const bar of bars){
    const found=siteByTime.get(bar.time)
    if(sameQuote(bar,found)&&bar.forming===found.forming)siteMatched.add(bar.time)
    else inputDifferences.push({time:bar.time,native:bar,site:found??null})
  }
  await withPineBrowser(preview,async(page,runtime_sha256)=>{
    const cases=[]
    for(const sample of samples){
      const native=await replay(page,sample,bars,market,calendars,matched)
      const onSite=site&&await replay(page,sample,siteBars,{...market,symbolInfo:site.info.get('2330')},calendars,siteMatched)
      cases.push({id:sample.spec.id,native,site:onSite})
      console.log(JSON.stringify({id:sample.spec.id,native:native.totals??native,site:onSite?.totals??onSite}))
    }
    const diagnostics=[]
    for(const expected of fixture.diagnostics){
      const source=await sourceOf(fixture.sources[expected.program]), usesLower=expected.program==='long-v5'||expected.program.startsWith('branch-')
      const run=await executeChart(page,source,usesLower?daily:bars,market,false,[],usesLower?lower.feeds:[],[],'static',{},[],{calendars})
      const actual={status:run.status,phase:run.prepared?'runtime':'compile',message:run.message??null}
      const location=/第 (\d+) 行，第 (\d+) 欄/.exec(run.message??'')?.slice(1).map(Number)
      if(location)actual.location=location
      const messageMatched=run.status==='diagnostic'&&actual.phase===expected.phase&&run.message?.includes(expected.message)===true
      const locationMatched=expected.line!==undefined&&location?.[0]===expected.line&&location[1]===expected.column
      diagnostics.push({expected,actual,messageMatched,locationMatched})
      console.log(JSON.stringify({id:expected.program,...actual,messageMatched,locationMatched}))
    }
    const summary={native:totals(cases.flatMap(row=>row.native.totals?[row.native.totals]:[])),
      site:totals(cases.flatMap(row=>row.site?.totals?[row.site.totals]:[])),
      messages:diagnostics.filter(row=>row.messageMatched).length,
      locations:diagnostics.filter(row=>row.messageMatched&&row.locationMatched).length}
    const childText=await compareChildText(page,lower,daily,market,calendars)
    const childTextOnSite=site&&await siteChildText(page,lower,site,market,calendars,siteMatched)
    const old=beforeFile&&JSON.parse(await readFile(beforeFile,'utf8'))
    const baseline=old&&{runtime_sha256:old.runtime_sha256,summary:old.summary,diagnostics:old.diagnostics,childText:old.lower.childText}
    const report={runtime_sha256,inputs,summary,inputDifferences,matchedSiteBars:siteMatched.size,cases,diagnostics,
      lower:{...lower.scope,childText,site:childTextOnSite},baseline}
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
