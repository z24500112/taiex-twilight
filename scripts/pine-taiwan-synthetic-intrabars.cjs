// node --experimental-strip-types scripts/pine-taiwan-synthetic-intrabars.cjs <preview> <report> [--baseline]
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')

const manifestName='pine-tv-taiwan-synthetic-intrabars-20261125.json'
const fields=['time','closeTime','bar_index','open','high','low','close','volume']
const clockAndPrices=['time','closeTime','open','high','low','close']
const direct=['directTime','directEnd','directClose']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const value=text=>text==='NaN'||text==='na'?null:Number(text)
const bar=cells=>Object.fromEntries(fields.map((field,i)=>[field,cells[i]]))
const numbers=text=>text===''||text==null?[]:text.split(',').map(value)
const array=text=>text===''||text==null?[]:text.split(';').map(numbers)
const byTime=bars=>new Map(bars.map(b=>[b.time,b]))
const asNumber=n=>Number.isNaN(n)?null:n

function parseLogs(logs,program){
  const rows=new Map(), meta=[]
  for(const message of logs){
    const [tag,head,...parts]=message.split('|')
    if(tag==='SMETA'){
      const [time,closeTime,confirmed,at,index]=parts[3].split(',')
      meta.push({symbol:head,timeframe:parts[0],session:parts[1],timezone:parts[2],
        time:Number(time),closeTime:value(closeTime),confirmed:confirmed==='true',at:Number(at),lastIndex:Number(index)})
    }else if(tag===program.tag){
      const bars=numbers(head), host=bar(bars)
      assert.equal(bars.length,fields.length)
      assert.ok(Number.isSafeInteger(host.time)&&!rows.has(host.time),program.title)
      const groups=Object.fromEntries(program.keys.map((key,i)=>[key,array(parts[i])]))
      const fast=tag==='SHOUR'?Object.fromEntries(direct.map((key,i)=>
        [key,(parts[program.keys.length+i]??'').split(';').filter(Boolean).map(value)])):undefined
      rows.set(host.time,{host,groups,fast})
    }else if(tag==='SPART'){
      const group=rows.get(Number(head))?.groups[parts[0]]
      assert.ok(group,program.title)
      group.push(...array(parts[1]))
    }
  }
  return {rows,meta}
}

async function captureMessages(spec){
  const packed=await read(spec.file), csv=gunzipSync(packed)
  assert.equal(sha(packed),spec.sha256,spec.id)
  assert.equal(sha(csv),spec.csv_sha256,spec.id)
  const messages=messagesFromCSV(csv.toString('utf8'))
  assert.equal(messages.length,spec.records,spec.id)
  return messages
}

async function loadCapture(spec,program,manifest){
  const messages=await captureMessages(spec)
  const {rows,meta}=parseLogs(messages,program), times=[...rows.keys()]
  assert.deepEqual([rows.size,times[0],times.at(-1)],[spec.bars,spec.first,spec.last],spec.id)
  const period=program.version===5?spec.timeframe.replace(/^1([DWM])$/,'$1'):spec.timeframe
  assert.ok(meta.length && meta.every(row=>row.symbol===spec.host&&row.timeframe===period&&row.session==='regular'&&row.timezone===manifest.timezone))
  return {spec,program,rows,meta}
}

function chartBars(capture){
  const forming=new Set(capture.meta.filter(meta=>!meta.confirmed).map(meta=>meta.time))
  return [...capture.rows.values()].map(({host})=>({...host,forming:forming.has(host.time)}))
}

function assertSameNativeArrays(left,right){
  assert.equal(left.rows.size,right.rows.size)
  for(const [time,row] of left.rows){
    assert.deepEqual(row.host,right.rows.get(time)?.host)
    assert.deepEqual(row.groups,right.rows.get(time)?.groups)
  }
}

function collectOrdinary(capture,key){
  return [...capture.rows.values()].flatMap(row=>row.groups[key]).map(bar)
}

function pineBar(raw){
  return {...raw,openTime:raw.time,date:new Date(raw.time).toISOString().slice(0,10),
    session:'regular',forming:!!raw.forming,missing:false,gapBefore:false}
}

function tickers(symbol,transforms){
  return {raw:symbol,ha:transforms.nativePineTickerID(symbol+';heikinashi'),br:transforms.linebreakTicker(symbol,3),
    kg:transforms.kagiTicker(symbol,0.7),pf:transforms.pnfTicker(symbol,'hl','Traditional',0.7,3),
    rc:transforms.renkoTicker(symbol,'Traditional',0.7,false,'Close'),
    ro:transforms.renkoTicker(symbol,'Traditional',0.5,true,'OHLC')}
}

function exactFeeds(tickerIDs,timeframe,quotes,symbolInfo,transforms){
  return Object.values(tickerIDs).map(symbol=>{
    const input=quotes.map(pineBar)
    const bars=transforms.derivePineChart(input,transforms.pineTickerContext(symbol),symbolInfo.mintick)
      .map(row=>({...row,time:row.openTime}))
    return {symbol,timeframe,bars,symbolInfo:{...symbolInfo,tickerid:symbol}}
  })
}

function compareNumber(checks,field,time,expected,actual){
  // Renko and other synthetic feeds divide milliseconds at adjacent timestamps.
  if((field==='closeTime'||field==='directEnd')&&Number.isFinite(expected)&&Number.isFinite(actual)&&Math.abs(actual-expected)<=0.00025)
    actual=expected
  record(checks,field,time,expected,actual)
}

async function replay(page,capture,primary,source,market,{independent=false}={}){
  const {program,rows}=capture
  const mode=primary.at(-1).forming?'live':'static'
  const outcome=await executeChart(page,program.source,primary,market,false,[],source,[],mode,{},[],{logs:true})
  const messages=pineMessages(outcome.logs,/^S(?:LTF|HOST|PART|HOUR|META)\|/)
  const output=parseLogs(messages,program)
  const omitted={input:0,cutoff:0,ranges:0}
  const fieldsToCompare=independent?fields.filter(field=>field!=='volume'):fields
  const available=byTime(primary), cases={}
  const usedKeys=program.keys.filter(key=>!independent||key.startsWith('D'))
  for(const [time,row] of rows){
    if(independent){
      const host=available.get(time)
      if(time<primary[0].time){omitted.ranges++;continue}
      if(time>=primary.at(-1).time){omitted.cutoff++;continue}
      if(!host||clockAndPrices.some(field=>!sameNumericValue(row.host[field],asNumber(host[field])))){omitted.input++;continue}
    }
    const result=output.rows.get(time)
    if(!independent){
      const checks=cases.host??={}
      for(const key of fields)compareNumber(checks,key,time,row.host[key],result?.host?.[key])
    }
    for(const key of usedKeys){
      const expected=row.groups[key], actual=result?.groups?.[key], checks=cases[key]??={}
      record(checks,'count',time,expected.length,actual?.length)
      for(const [i,reference] of expected.entries()){
        for(const field of fieldsToCompare){
          const position=fields.indexOf(field)
          compareNumber(checks,field,time,reference[position],actual?.[i]?.[position])
        }
      }
    }
    if(row.fast)for(const key of direct){
      const checks=cases.fast??={}, expected=row.fast[key], actual=result?.fast?.[key]
      record(checks,key+' count',time,expected.length,actual?.length)
      for(const [i,item] of expected.entries())compareNumber(checks,key,time,item,actual?.[i])
    }
  }
  const checks=Object.fromEntries(Object.entries(cases).map(([key,columns])=>[key,
    {totals:totals(Object.values(columns)),columns}]))
  return {status:outcome.status,message:outcome.message,rows:output.rows.size,omitted,
    totals:totals(Object.values(checks).map(group=>group.totals)),checks}
}

async function replayFormat(page,spec,program,market,primary,feeds){
  const expected=await captureMessages(spec)
  const clock=spec.id==='clock-6', tag=clock?'SMETA':'JOBS'
  const metadata=expected.find(line=>line.startsWith(tag+'|'))?.split('|')
  assert.deepEqual(metadata?.slice(1,3),[spec.host,program.version===5?'D':spec.timeframe],spec.id)
  const end=Number(clock?metadata[5].split(',')[0]:metadata[3])
  const bars=primary.filter(bar=>bar.time<=end)
  assert.equal(bars.at(-1)?.time,end,spec.id)
  const run=await executeChart(page,program.source,bars,market,false,[],feeds,[],'static',{},[],{logs:true})
  const output=pineMessages(run.logs,/^(?:SJOIN|SCELL|SMETA|JINT|JFLT|JSTR|JOBS)\|/)
  const groups=new Set(clock?['SJOIN','SCELL']:['JINT','JFLT','JSTR'])
  const byKey=lines=>new Map(lines.flatMap(line=>{
    const fields=line.split('|'), type=fields[0]
    if(!groups.has(type))return []
    const key=type==='SCELL'?fields.slice(0,3).join('|'):type==='SJOIN'?fields.slice(0,2).join('|'):type
    return [[key,line]]
  }))
  const reference=byKey(expected), actual=byKey(output), checks={}
  assert.equal(reference.size,expected.length-1,spec.id)
  for(const [key,line] of reference)record(checks,key.split('|')[0],Number(key.split('|')[1]??end),line,actual.get(key))
  const observed=output.find(line=>line.startsWith(tag+'|'))?.split('|')
  const matchMetadata=clock?metadata.slice(0,5).join('|')===observed?.slice(0,5).join('|')&&
    metadata[5].split(',').slice(0,3).join(',')===observed?.[5]?.split(',').slice(0,3).join(','):
    metadata.slice(0,4).join('|')===observed?.slice(0,4).join('|')
  return {id:spec.id,version:program.version,status:run.status,message:run.message,at:end,matchMetadata,
    matchedRows:actual.size===reference.size&&output.length===expected.length,checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output,mode]=process.argv.slice(2)
  assert.ok(dist&&output)
  const [manifestRaw,transforms,{createPineFeed}]=await Promise.all([
    read(manifestName),import('../web/src/pine-tickers.ts'),import('../web/src/pine-feed.ts'),
  ])
  const manifest=JSON.parse(manifestRaw), symbol=manifest.symbol
  const [siteRaw,calendarRaw]=await Promise.all([read(manifest.siteArchive),read(manifest.calendar)])
  const archive=JSON.parse(gunzipSync(siteRaw)), calendar=JSON.parse(calendarRaw)
  const programs=new Map(await Promise.all(Object.entries(manifest.programs).map(async ([key,program])=>{
    const source=(await read(program.file)).toString('utf8').replaceAll('\r\n','\n')
    assert.equal(sha(source),program.source_sha256,key)
    assert.equal(source.split('\n')[0],'//@version='+program.version,key)
    return [key,{...program,source}]
  })))
  const captures=new Map(await Promise.all(manifest.captures.map(async spec=>
    [spec.id,await loadCapture(spec,programs.get(spec.program),manifest)])))
  for(const period of ['daily','weekly','monthly'])
    assertSameNativeArrays(captures.get(period+'-5'),captures.get(period+'-6'))
  const nativeDaily=captures.get('daily-6'), nativeHours=captures.get('hourly-6')
  const rawDay=collectOrdinary(nativeDaily,'Draw'), rawHour=collectOrdinary(nativeDaily,'Hraw')
  assert.deepEqual(collectOrdinary(nativeHours,'Hraw'),rawHour)
  assert.deepEqual(chartBars(nativeDaily).map(({forming,...value})=>value),rawDay)
  assert.ok(nativeDaily.meta.some(row=>!row.confirmed&&row.time===rawDay.at(-1).time))
  rawDay.at(-1).forming=true
  const cross=captures.get('cross-weekly-6'), weekly=captures.get('weekly-6')
  for(const [time,value] of weekly.rows)assert.deepEqual(cross.rows.get(time)?.groups,value.groups)
  const feed=siteFeed(archive,calendar,createPineFeed)
  try {
    const tickerIDs=tickers(symbol,transforms)
    const symbolInfo=await feed.lookupSymbolInfo(symbol)
    const nativeFeeds=[...exactFeeds(tickerIDs,'1D',rawDay,symbolInfo,transforms),...exactFeeds(tickerIDs,'60',rawHour,symbolInfo,transforms)]
    const siteEnd=Date.parse(archive.cutoff+'T13:25:00+08:00')
    const siteInputs=await Promise.all(Object.values(tickerIDs).map(async ticker=>({
      symbol:ticker,timeframe:'1D',
      bars:await feed.loadRange({symbol:ticker,timeframe:'1D',session:'regular'},{}),
      symbolInfo:await feed.lookupSymbolInfo(ticker),
    })))
    const alternateHours=exactFeeds(tickerIDs,'60',rawHour.filter(row=>row.closeTime<=siteEnd),symbolInfo,transforms)
    const sourceChecks={}, donor=byTime(rawDay)
    for(const input of siteInputs[0].bars)for(const key of [...clockAndPrices,'volume'])
      record(sourceChecks,key,input.time,donor.get(input.time)?.[key],asNumber(input[key]))
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const results=[]
      for(const capture of captures.values()){
        const {id,host,timeframe}=capture.spec
        const market={symbol:host,timeframe,session:'regular',symbolInfo:await feed.lookupSymbolInfo(host)}
        const native=await replay(page,capture,chartBars(capture),nativeFeeds,market)
        let independent
        if(timeframe!=='60'){
          const siteBars=await feed.loadRange(market,{})
          independent=await replay(page,capture,siteBars,[...siteInputs,...alternateHours],market,{independent:true})
        }
        results.push({id,version:capture.program.version,native,independent})
        console.log(JSON.stringify({id,native:native.status,totals:native.totals,site:independent?.totals,
          groups:Object.fromEntries(Object.entries(native.checks).filter(([,group])=>group.totals.differences)
            .map(([key,group])=>[key,group.totals.differences]))}))
      }
      const diagnostics=[]
      for(const spec of manifest.diagnostics){
        const program=programs.get(spec.program), native=weekly
        const market={symbol:spec.symbol,timeframe:spec.timeframe,session:'regular',symbolInfo}
        const run=await executeChart(page,program.source,chartBars(native),market,false,[],nativeFeeds,[],'static',{},[],{logs:true})
        diagnostics.push({...spec,status:run.status,actual:run.message,matched:run.status==='diagnostic'&&run.message?.includes(spec.message)})
      }
      const formats=[]
      for(const spec of manifest.formatCaptures??[]){
        const {host,timeframe}=spec
        const market={symbol:host,timeframe,session:'regular',symbolInfo:await feed.lookupSymbolInfo(host)}
        const hourly=timeframe==='60'
        const result=await replayFormat(page,spec,programs.get(spec.program),market,
          hourly?chartBars(nativeHours):await feed.loadRange(market,{}),hourly?nativeFeeds:[])
        formats.push(result)
        console.log(JSON.stringify(result))
      }
      const summary={captures:results.length,native:totals(results.map(row=>row.native.totals)),
        independent:totals(results.flatMap(row=>row.independent?[row.independent.totals]:[])),
        format:totals(formats.map(row=>row.totals))}
      const report={runtime_sha256,manifest:manifestName,manifest_sha256:sha(manifestRaw),
        siteArchive:manifest.siteArchive,site_sha256:sha(siteRaw),calendar:manifest.calendar,calendar_sha256:sha(calendarRaw),
        sourceChecks,hourSource:'Ordinary 60-minute quote rows from the same TradingView export',
        independentScope:'Daily request groups with matching OHLC and times. Volume and the final cutoff bar remain outside this comparison.',
        results,diagnostics,formats,summary}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify({summary,diagnostics}))
      if(mode!=='--baseline'&&(results.some(row=>row.native.status!=='model'||row.native.totals.differences||
        row.independent&&(row.independent.status!=='model'||row.independent.totals.differences))||diagnostics.some(row=>!row.matched)||
        formats.some(row=>row.status!=='model'||!row.matchMetadata||!row.matchedRows||row.totals.differences)))
        process.exitCode=1
    })
  }finally{feed.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
