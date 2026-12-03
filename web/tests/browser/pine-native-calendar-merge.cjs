const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')

const fixtureName='pine-tv-calendar-merge-20261124.json'
const fixtureHash='467b4acf7cf58a3da3ef51d854a56bc3991a5314b7cb3ce6e6e775cb3c1555e3'
const monthlyWarmup={
  chart:{file:'pine-tv-monthly-start-20261123-v5-v6.csv',sha256:'520c2ca494c87c8c46bfe1225604f8810e0eac6359eb149e8f2e36019062da1b'},
  sessions:{file:'pine-tv-company-events-20261123-v6-day.csv',sha256:'7e50dd22d33193d0699d1a64c0ecac628a67edbabc18e500ddb79b0cef11c83b'},
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const candleFields=['time','closeTime','open','high','low','close','volume']
const resultFields=['time','closeTime','close','previousClose','optionalClose']
const cells=(group,fields)=>{
  const values=group.split(',')
  assert.equal(values.length,fields.length)
  return values.map(value=>{
    if(/^NaN?$/i.test(value))return null
    assert.ok(value && Number.isFinite(Number(value)),value)
    return Number(value)
  })
}
const bar=columns=>Object.fromEntries(candleFields.map((field,i)=>[field,columns[i]]))
const captureKeys=c=>({id:c.id,version:c.version,symbol:c.symbol,timeframe:c.timeframe,file:c.file,
  rows:c.rows,sha256:c.sha256,source_sha256:c.source_sha256})

function decode(messages,families,options){
  const rows=[]
  let metadata
  for(const message of messages){
    const [tag,...groups]=message.split('|')
    if(tag==='MERGE_META'){
      assert.equal(metadata,undefined)
      assert.equal(groups.length,3)
      metadata=groups
      continue
    }
    const warmup=tag==='MERGE_INPUT'
    assert.ok(warmup||tag==='MERGE')
    const width=warmup?1:options.length+1
    assert.equal(groups.length,1+families.length*width)
    const chart=bar(cells(groups[0],candleFields)), raw=[], values={}
    for(const [i,[prefix]] of families.entries()){
      const offset=1+i*width
      raw.push(bar(cells(groups[offset+width-1],candleFields)))
      if(warmup)continue
      for(const [j,[gaps,ahead]] of options.entries()){
        values[`${prefix}_${gaps}_${ahead}`]=cells(groups[offset+j],resultFields)
      }
    }
    assert.ok(!rows.length||chart.time>rows.at(-1).chart.time,'Non-chronological Pine Logs')
    rows.push({chart,raw,values})
  }
  return {metadata,rows}
}

function uniqueBars(bars){
  const byTime=new Map()
  for(const row of bars){
    assert.ok(Number.isSafeInteger(row.time)&&row.closeTime>row.time,JSON.stringify(row))
    if(byTime.has(row.time))assert.deepEqual(byTime.get(row.time),row)
    else byTime.set(row.time,row)
  }
  const sorted=[...byTime.values()].sort((a,b)=>a.time-b.time)
  assert.ok(sorted.every((row,i)=>i===0||sorted[i-1].closeTime<=row.time))
  return sorted
}

async function readCaptures(){
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const refs=await Promise.all(fixture.captures.map(async capture=>{
    const raw=await readFile(path.join(replayInputs,capture.file))
    assert.equal(sha(raw),capture.sha256,capture.file)
    const messages=messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length,capture.rows,capture.file)
    return {capture:captureKeys(capture),source:sourceOf(capture),messages}
  }))
  return {fixture,refs}
}

async function previousMonth(first){
  // `close[1]` on the September candle needs an August input. The chart CSV
  // has its original OHLCV and the direct daily logs have its last session end.
  const [chart,sessions]=await Promise.all(Object.values(monthlyWarmup).map(async ({file,sha256})=>{
    const bytes=await readFile(path.join(replayInputs,file))
    assert.equal(sha(bytes),sha256,file)
    return bytes.toString('utf8')
  }))
  const monthly=chart.trimEnd().split(/\r?\n/).slice(1).map(line=>{
    const [stamp,open,high,low,close,volume]=line.split(',').slice(0,6).map(Number)
    return {time:stamp*1000,open,high,low,close,volume}
  })
  const start=monthly.findIndex(row=>row.time===first.time)
  assert.ok(start>0)
  const {closeTime,...candle}=first
  assert.deepEqual(monthly[start],candle)
  const {time:previousOpen,...prices}=monthly[start-1]
  const last=messagesFromCSV(sessions).filter(line=>line.startsWith('COMPANY6|')).map(line=>line.split('|').slice(1,3).map(Number))
    .filter(([time])=>time>=previousOpen && time<first.time).at(-1)
  assert.ok(last)
  assert.equal(new Date(last[0]).toISOString().slice(0,10),'2026-08-31')
  return {time:previousOpen,closeTime:last[1],...prices}
}

function marketFor(fixture,symbol,timeframe){
  return {symbol,timeframe,session:'regular',symbolInfo:{...fixture.chart[symbol],tickerid:symbol,pointvalue:1}}
}

function indexChecks(expected,actual,chartFields,fieldList){
  const map=new Map(actual.map(row=>[row.chart.time,row]))
  const columns=Object.fromEntries(chartFields.map(([key,names])=>[key,Object.fromEntries(names.map((name,i)=>{
    const column=fieldList(key,i)
    const check={compared:expected.length,differences:0,missing:0,firstValid:null,lastValid:null}
    for(const row of expected){
      const time=row.chart.time,want=column(row),sample=map.get(time),got=sample?column(sample):undefined
      if(want===null)check.missing++
      else {check.firstValid??=time;check.lastValid=time}
      if(sameNumericValue(got,want))continue
      check.differences++
      check.first??={time,expected:want,actual:got??null,present:got!==undefined}
    }
    return [name,check]
  }))]))
  return {rows:expected.length,emitted:actual.length,
    chronological:actual.length===expected.length&&expected.every((row,i)=>row.chart.time===actual[i].chart.time),columns}
}

async function readNativeCalendarInputs(){
  const {fixture,refs}=await readCaptures()
  const {families,options}=fixture
  const records=refs.filter(ref=>ref.capture.id!=='currency-v5').map(ref=>
    ({...ref,...decode(ref.messages,families,options)}))
  const [dailyV5,dailyV6,hourlyV5,hourlyV6,warmup]=records
  // The still-forming BTC daily candle changed between exports. Each run uses
  // its own logged snapshot. The completed hour bars are byte-for-byte equal.
  assert.deepEqual(hourlyV5.rows,hourlyV6.rows)
  assert.deepEqual(dailyV5.rows.slice(0,-1),dailyV6.rows.slice(0,-1))
  assert.deepEqual(dailyV5.rows.map(row=>row.raw),dailyV6.rows.map(row=>row.raw))
  const feeds=families.map(([,symbol,timeframe],i)=>({symbol,timeframe,
    bars:uniqueBars([...warmup.rows,...dailyV6.rows,...hourlyV6.rows].map(row=>row.raw[i])),
    symbolInfo:marketFor(fixture,symbol,timeframe).symbolInfo}))
  const monthly=feeds.find(feed=>feed.timeframe==='1M')
  monthly.bars.unshift(await previousMonth(monthly.bars[0]))
  return {fixture,refs,records,feeds}
}

async function replayNativeCalendarMerge(page){
  const {fixture,refs,records,feeds}=await readNativeCalendarInputs()
  const {families,options,constants}=fixture
  const [,dailyV6,,,warmup]=records
  const fields=[['chart',candleFields],...families.flatMap(([prefix])=>[
    ...options.map(([gaps,ahead])=>[`${prefix}_${gaps}_${ahead}`,resultFields]),[`raw_${prefix}`,candleFields],
  ])]
  const fieldList=(key,i)=>{
    if(key==='chart')return row=>row.chart[candleFields[i]]
    if(key.startsWith('raw_')){
      const index=families.findIndex(([prefix])=>prefix===key.slice(4))
      return row=>row.raw[index][candleFields[i]]
    }
    return row=>row.values[key][i]
  }
  const captures=[]
  for(const ref of records.slice(0,4)){
    const {version,symbol,timeframe}=ref.capture
    const market=marketFor(fixture,symbol,timeframe)
    const warm=timeframe==='1D'?warmup.rows.filter(row=>row.chart.time<ref.rows[0].chart.time):[]
    const bars=[...warm,...ref.rows].map(row=>row.chart)
    const expectedMeta=[symbol,'Etc/UTC',timeframe==='1D'&&version===5?'D':timeframe]
    assert.deepEqual(ref.metadata,expectedMeta)
    const run=await executeChart(page,ref.source,bars,market,false,[],feeds,[],'static',{},[],{logs:true,reads:true})
    const actual=decode(pineMessages(run.logs,/^MERGE(?:_META)?\|/),families,options)
    const logs=indexChecks(ref.rows,actual.rows,fields,fieldList)
    captures.push({...ref.capture,status:run.status,...(run.message&&{message:run.message}),reads:run.reads,
      metadata:actual.metadata,metaMatched:JSON.stringify(actual.metadata)===JSON.stringify(expectedMeta),
      chartBars:bars.length,warmupBars:warm.length,chart_sha256:sha(JSON.stringify(bars)),logs})
  }
  const currencyRef=refs.at(-1)
  assert.deepEqual(currencyRef.messages,['MERGE_CURRENCY|'+constants.join('|')])
  const currencyMarket=marketFor(fixture,currencyRef.capture.symbol,currencyRef.capture.timeframe)
  const run=await executeChart(page,currencyRef.source,[dailyV6.rows[0].chart],currencyMarket,false,[],[],[],
    'static',{},[],{logs:true})
  const messages=pineMessages(run.logs,/^MERGE_CURRENCY\|/)
  const values=messages.length===1?messages[0].split('|').slice(1):[]
  const currency={...currencyRef.capture,status:run.status,...(run.message&&{message:run.message}),
    values:Object.fromEntries(constants.map((key,i)=>[key,values[i]??null])),matched:JSON.stringify(values)===JSON.stringify(constants)}
  const checks=captures.flatMap(c=>Object.values(c.logs.columns).flatMap(Object.values))
  const sum=key=>checks.reduce((count,check)=>count+check[key],0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    sourceBars:feeds.map(f=>[f.symbol,f.timeframe,f.bars.length]),sourceInputs_sha256:sha(JSON.stringify(feeds)),
    input:warmup.capture,monthlyWarmup,captures,currency,comparisons:sum('compared'),differences:sum('differences'),missing:sum('missing')}
}

function calendarMergeSucceeded(report){
  return report.differences===0 && report.currency.status==='model' && report.currency.matched &&
    report.captures.every(c=>c.status==='model' && c.metaMatched && c.logs.chronological)
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeCalendarMerge(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,differences:report.differences,missing:report.missing,
      currency:report.currency,sourceBars:report.sourceBars,
      captures:report.captures.map(({id,status,message,metadata,metaMatched,logs})=>({id,status,message,metadata,metaMatched,
        rows:logs.rows,emitted:logs.emitted,differences:Object.fromEntries(Object.entries(logs.columns)
          .map(([key,columns])=>[key,Object.values(columns).reduce((total,c)=>total+c.differences,0)])
          .filter(([,differences])=>differences))}))},null,2))
    if(!calendarMergeSucceeded(report))process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={replayNativeCalendarMerge,calendarMergeSucceeded,readNativeCalendarInputs,marketFor}
