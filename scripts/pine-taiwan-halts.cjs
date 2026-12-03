// Usage: node --experimental-strip-types scripts/pine-taiwan-halts.cjs <preview> <report> [capture IDs...]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {captureFiles,checkMetadata,logRows,marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')

const fixtureName = 'pine-tv-taiwan-halts-20261124.json'
const siteName = 'pine-site-taiwan-halts-20261124.json.gz'
const site2330 = 'pine-site-taiwan-corporate-calendar-20261124.json.gz'
const calendarName = 'pine-site-calendar-multiples-20261124.json'
const barFields = ['time','closeTime','open','high','low','close','volume']
const lowerFields = [...barFields,'previousClose','sma3']
const peerFrames = ['1D','1W','1M','60']
const frameKey = (symbol,timeframe) => symbol+'/'+timeframe
const localOpen = date => Date.parse(date+'T09:00:00+08:00')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const number = text => text==='NaN' || text==='na' ? null : Number(text)
const localDate = stamp => new Date(stamp+28_800_000).toISOString().slice(0,10)
const tickerCode = ticker => ticker.split(':').at(-1)
const samePrices = (reference,site) => !!reference&&!!site&&barFields.every(key=>sameNumericValue(site[key],reference[key]))

function parseLower(logs) {
  const rows=new Map()
  for(const message of logs.filter(line=>line.startsWith('TWHL|'))){
    const [,stamp,data]=message.split('|')
    const time=Number(stamp)
    assert.ok(Number.isSafeInteger(time)&&!rows.has(time))
    if(data==='NA'){
      rows.set(time,null)
      continue
    }
    const values=data.split('/').map(column=>column===''?[]:column.split(',').map(number))
    assert.equal(values.length,lowerFields.length)
    assert.ok(values.every(column=>column.length===values[0].length&&column.every(value=>value===null||Number.isFinite(value))),message)
    rows.set(time,values)
  }
  return rows
}

function parseLast(logs) {
  const lines=logs.filter(line=>line.startsWith('TWHLAST|'))
  assert.equal(lines.length,1)
  const [,data,confirmed]=lines[0].split('|')
  const values=data.split(',').map(number)
  assert.ok(values.length===barFields.length&&values.every(Number.isFinite))
  assert.ok(confirmed==='0'||confirmed==='1')
  return {...Object.fromEntries(barFields.map((key,i)=>[key,values[i]])),forming:confirmed==='0'}
}

async function readCaptures(fixture) {
  const files=await Promise.all(fixture.captures.map(async spec=>{
    const program=fixture.sources[spec.version]
    return {spec,columns:program.columns,...await captureFiles({...spec,program})}
  }))
  const native = new Map()
  for(const file of files.filter(f=>f.spec.format==='pine-logs')){
    const {spec,raw,columns}=file
    const logs=messagesFromCSV(raw.toString('utf8'))
    checkMetadata(logs,{...spec,meta:'TWHMETA'})
    const meta=logs.find(line=>line.startsWith('TWHMETA|'))
    assert.equal(meta.split('|')[7],spec.peer)
    file.rows=logRows(logs,columns,'TWHP')
    file.lower=parseLower(logs)
    file.last=parseLast(logs)
    file.market=marketOf(spec)
    if(spec.symbol.endsWith(':00662'))file.market.symbolInfo.type='fund'
    file.market.symbolInfo.description=spec.description
    const times=[...file.rows.keys()]
    assert.deepEqual([times.length,times[0],times.at(-1),file.lower.size],
      [spec.rows,spec.first,spec.last,spec.lowerRows],spec.id)
    assert.ok([...file.lower.keys()].every(time=>file.rows.has(time)),spec.id)
    if(!file.last.forming)assert.ok(sameBar(file.last,file.rows.get(file.last.time)?.candle),spec.id)
    if(spec.version===6)native.set(frameKey(spec.symbol,spec.timeframe),file)
  }
  for(const file of files.filter(f=>f.spec.format==='chart-csv')){
    const {spec,raw,columns}=file
    const clock=native.get(frameKey(spec.symbol,spec.timeframe))
    const titles=['TIME','VOLUME',...columns].map(name=>'TH'+spec.version+'_'+name)
    const rows=parseChartExport(raw,titles,{allowExtra:true})
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
    file.market=clock.market
    file.rows=new Map()
    file.excludedInputs=[]
    for(const {bar,values} of rows){
      const actual=clock.rows.get(bar.time)?.candle
      const candle={...bar,closeTime:actual?.closeTime}
      if(!sameBar(candle,actual)){
        file.excludedInputs.push({time:bar.time,reason:actual?'different native OHLCV':'no confirmed native close time'})
        continue
      }
      file.rows.set(bar.time,{candle,values:Object.fromEntries(columns.map((name,i)=>[name,values[i+2]]))})
    }
  }
  return {files,native}
}

function candles(sample) {
  const visible=[...sample.rows.values()].map(row=>row.candle)
  if(sample.last?.forming)visible.push(sample.last)
  return visible
}

function nativeFeeds(native,peer) {
  return peerFrames.flatMap(timeframe=>{
    const file=native.get(frameKey(peer,timeframe))
    const feed={symbol:peer,timeframe,bars:candles(file),symbolInfo:file.market.symbolInfo}
    return /^1[DWM]$/.test(timeframe)?[feed,{...feed,timeframe:timeframe.slice(1)}]:[feed]
  })
}

async function openHaltReplayFeed(fixture,{stockPrices,etfPrices,stockMinutes,asOf=fixture.cutoff}={}) {
  const [etfRaw,stockRaw,calRaw,splitRaw,{createPineFeed}]=await Promise.all([
    ...[siteName,site2330,calendarName].map(file=>readFile(path.join(replayInputs,file))),
    readFile('internal/httpapi/pine_split_notices.json'),import('../web/src/pine-feed.ts'),
  ])
  const etf=JSON.parse(gunzipSync(etfRaw)), stock=JSON.parse(gunzipSync(stockRaw)), calendar=JSON.parse(calRaw)
  assert.equal(etf.cutoff,fixture.cutoff)
  assert.equal(stock.cutoff,fixture.cutoff)
  const instruments={'00662':etf.instrument,'2330':{...stock.instrument.find(row=>row.symbol==='2330'),name:'台積電'}}
  const prices={'00662':etfPrices??etf.prices,'2330':stockPrices??stock.prices}
  const splits=JSON.parse(splitRaw).filter(row=>row.symbol==='TWSE:00662'&&row.published<=fixture.cutoff)
  assert.deepEqual(splits.map(row=>[row.date,row.numerator,row.denominator]),[['2026-11-17',5,1]])
  const read=async url=>{
    const {pathname,searchParams}=new URL(url,'http://localhost')
    const [,kind,code,additional]=pathname.split('/')
    if(kind==='instruments')return instruments[code]
    if(kind==='prices')return {items:prices[code].filter(row=>row.date<=searchParams.get('end'))}
    if(kind==='pine-calendar')return {items:calendar.filter(row=>row.date>=searchParams.get('from')&&row.date<=searchParams.get('to'))}
    if(kind==='pine-adjustments'){
      assert.equal(decodeURIComponent(code),'TWSE:00662')
      const from=searchParams.get('from'), end=searchParams.get('end')
      return {items:splits.filter(row=>row.date>from&&row.date<=end).map(row=>({date:row.date,
        price:row.denominator/row.numerator,volume:row.numerator/row.denominator}))}
    }
    if(kind==='realtime'&&code==='candles'){
      if(pathname.endsWith('/date'))return {date:null}
      const rows=additional==='2330'?(stockMinutes??stock.minutes)[searchParams.get('interval')]:[]
      return {items:rows.filter(row=>row.date<=searchParams.get('date'))}
    }
    throw Error('Missing site replay resource '+url)
  }
  return {feed:createPineFeed(asOf,read),prices,calendar,
    hashes:{etf:sha(etfRaw),stock:sha(stockRaw),calendar:sha(calRaw),splits:sha(splitRaw)}}
}

async function prepareSite(fixture,native) {
  const {feed,prices,calendar,hashes}=await openHaltReplayFeed(fixture)
  try {
    const series=new Map()
    const inputs=[]
    const pairs=await Promise.all([...native].map(async ([key,file])=>{
      const {symbol,timeframe}=file.spec
      const bars=await feed.loadRange({symbol,timeframe},{})
      const symbolInfo=await feed.lookupSymbolInfo(symbol)
      const captured=candles(file)
      return {key,symbol,timeframe,bars,symbolInfo,captured}
    }))
    for(const {key,symbol,timeframe,bars,symbolInfo,captured} of pairs){
      const siteIndex=new Map(bars.map((bar,i)=>[bar.time,i]))
      const nativeIndex=new Map(captured.map((bar,i)=>[bar.time,i]))
      series.set(key,{symbol,timeframe,bars,symbolInfo,captured,siteIndex,nativeIndex})
      const eligible=captured.filter(bar=>bar.time>=localOpen(fixture.firstCompared)&&!bar.forming)
      const paired=eligible.filter(bar=>siteIndex.has(bar.time))
      const clockDifferences=paired.filter(bar=>bar.closeTime!==bars[siteIndex.get(bar.time)].closeTime)
      inputs.push({symbol,timeframe,siteBars:bars.length,nativeBars:eligible.length,paired:paired.length,
        equalBars:paired.filter(bar=>samePrices(bar,bars[siteIndex.get(bar.time)])).length,
        closeTimeDifferences:clockDifferences.length,
        minTick:{native:native.get(key).market.symbolInfo.mintick,site:symbolInfo.mintick}})
    }
    const weeks=series.get('TWSE_DLY:00662/1W')
    const suspensionWeeks=[['2026-11-09','2026-11-13'],['2026-11-16','2026-11-20']].map(([open,end])=>{
      const time=localOpen(open), closeTime=Date.parse(end+'T13:25:00+08:00')
      const native=weeks.captured[weeks.nativeIndex.get(time)], site=weeks.bars[weeks.siteIndex.get(time)]
      const quotes=prices['00662'].filter(row=>row.date>=open&&row.date<=end)
      return {open,end,time,closeTime,firstQuote:quotes[0]?.date,lastQuote:quotes.at(-1)?.date,
        native:native&&Object.fromEntries(barFields.map(key=>[key,native[key]])),
        site:site&&Object.fromEntries(barFields.map(key=>[key,site[key]]))}
    })
    return {series,inputs,suspensionWeeks,calendars:Object.groupBy(calendar,row=>row.date.slice(0,4)),hashes}
  } finally {feed.destroy()}
}

function sameSourceCloses(series,time,width) {
  let native=series.nativeIndex.get(time), site=series.siteIndex.get(time)
  if(native===undefined||site===undefined)return false
  for(let i=0;i<width;i++){
    const a=series.captured[native--], b=series.bars[site--]
    if(!a || !b || a.time!==b.time || !sameNumericValue(b.close,a.close))return false
  }
  return true
}

function siteSelection(site,sample) {
  const {spec}=sample
  const main=site.series.get(frameKey(spec.symbol,spec.timeframe))
  if(!main.bars.length)return
  const feeds=peerFrames.flatMap(timeframe=>{
    const entry=site.series.get(frameKey(spec.peer,timeframe))
    const feed={symbol:entry.symbol,timeframe,bars:entry.bars.length?entry.bars:entry.captured,symbolInfo:entry.symbolInfo}
    return /^1[DWM]$/.test(timeframe)?[feed,{...feed,timeframe:timeframe.slice(1)}]:[feed]
  })
  const hourly=site.series.get(frameKey(spec.peer,'60'))
  return {bars:main.bars,feeds,market:{...sample.market,symbolInfo:main.symbolInfo},
    chart:bar=>samePrices(bar,main.bars[main.siteIndex.get(bar.time)]),
    scalar:(name,output)=>{
      const source=site.series.get(frameKey(spec.peer,'1'+name[1]))
      const requested=output[name.slice(0,-1)+'T']
      if(requested===null)return true
      if(!sameSourceCloses(source,requested,name.endsWith('S')?3:name.endsWith('C')?1:0))return false
      const actual=source.bars[source.siteIndex.get(requested)]
      const expected=source.captured[source.nativeIndex.get(requested)]
      return actual.closeTime===expected.closeTime
    },
    lower:(bar,expected)=>expected===null||hourly.bars.length>0&&bar.time>=hourly.bars[0].time&&
      expected[0].every(time=>samePrices(hourly.captured[hourly.nativeIndex.get(time)],hourly.bars[hourly.siteIndex.get(time)])&&
        sameSourceCloses(hourly,time,3)),
  }
}

function plotRows(run,titles,columns) {
  const plots=new Map()
  for(const [i,name] of titles.entries())for(const point of run.plots?.[name]??[]){
    if(!plots.has(point.time))plots.set(point.time,{values:{}})
    plots.get(point.time).values[columns[i]]=point.value
  }
  return plots
}

function compareLower(checks,time,expected,actual) {
  record(checks,'arraySize',time,expected?.[0].length??null,actual===undefined?undefined:actual?.[0].length??null)
  if(expected===null)return
  for(const [i,column] of expected.entries())for(const [j,value] of column.entries()){
    record(checks,lowerFields[i],column.length?expected[0][j]:time,value,actual?.[i]?.[j])
  }
}

async function replay(page,sample,bars,feeds,first,calendars={},selection) {
  const {spec,source,columns,rows,lower}=sample
  const market=selection?.market??sample.market
  const titles=spec.version<5?columns.map(name=>'TH'+spec.version+'_'+name):[]
  const run=await executeChart(page,source,bars,market,false,titles,feeds,[],'static',{},[],
    {logs:titles.length===0,reads:true,calendars})
  const result={status:run.status,reads:run.reads,checkedBars:0,scalar:{},lower:{}}
  if(selection)result.unpaired={chart:0,scalar:0,lower:0}
  if(run.status!=='model')return {...result,message:run.message}
  const values=titles.length?plotRows(run,titles,columns):logRows(pineMessages(run.logs,/^TWHP\|/),columns,'TWHP')
  const lowerValues=parseLower(pineMessages(run.logs??[],/^TWHL\|/))
  const start=Math.max(first,bars.at(-1600)?.time??0)
  for(const [time,{candle,values:expected}] of rows){
    if(time<start)continue
    if(selection&&!selection.chart(candle)){result.unpaired.chart++;continue}
    const actual=values.get(time)?.values
    result.checkedBars++
    for(const name of columns){
      if(selection&&!selection.scalar(name,expected)){result.unpaired.scalar++;continue}
      record(result.scalar,name,time,expected[name],actual?.[name])
    }
    if(lower?.has(time)){
      if(selection&&!selection.lower(candle,lower.get(time)))result.unpaired.lower++
      else compareLower(result.lower,time,lower.get(time),lowerValues.get(time))
    }
  }
  result.totals={scalar:totals(Object.values(result.scalar)),lower:totals(Object.values(result.lower))}
  return result
}

async function main(){
  const [dist,output,...include]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass the Pine preview and report destination')
  const archive=await readFile(path.join(replayInputs,fixtureName))
  const fixture=JSON.parse(archive)
  const {files,native}=await readCaptures(fixture)
  const site=await prepareSite(fixture,native)
  const first=localOpen(fixture.firstCompared)
  const report={fixture_sha256:sha(archive),cutoff:fixture.cutoff,firstCompared:fixture.firstCompared,
    site_sha256:site.hashes,siteInputs:site.inputs,suspensionWeeks:site.suspensionWeeks,captures:[]}
  await withPineBrowser(dist,async(page,runtime)=>{
    report.runtime_sha256=runtime
    for(const sample of files){
      const {spec,excludedInputs}=sample
      if(include.length&&!include.includes(spec.id))continue
      const replayed=await replay(page,sample,candles(sample),nativeFeeds(native,spec.peer),first)
      const selection=siteSelection(site,sample)
      const siteReplay=selection?await replay(page,sample,selection.bars,selection.feeds,first,site.calendars,selection):
        {status:'unavailable',reason:'No site minute history for the chart symbol'}
      report.captures.push({id:spec.id,rows:spec.rows,excludedInputs,replayed,site:siteReplay})
      console.log(spec.id,replayed.status,replayed.totals??replayed.message,siteReplay.status,siteReplay.totals??siteReplay.message)
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
    }
  })
}

module.exports={readCaptures,prepareSite,openHaltReplayFeed}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
