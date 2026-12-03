// node --experimental-strip-types scripts/pine-taiwan-renko.cjs <preview> <report>
const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {siteFeed}=require('./pine-taiwan-price-grid.cjs')
const {record,totals}=require('./pine-taiwan-earnings.cjs')

const manifestName='pine-tv-taiwan-renko-20261125.json'
const calendarName='pine-site-calendar-multiples-20261124.json'
const fields=['time','closeTime','open','high','low','close','volume']
const brickFields=['time','index','open','close']
const chartFields=['time','closeTime','open','close']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const numeric=text=>text==null||text==='NaN'||text==='na'?null:Number(text)
const cells=text=>text===''?[]:text.split(',').map(numeric)
const present=value=>Number.isNaN(value)?null:value
const barOf=values=>Object.fromEntries(fields.map((field,i)=>[field,values[i]]))
const barsByTime=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const sameInput=(a,b)=>!!a&&!!b&&fields.every(field=>sameNumericValue(present(a[field]),present(b[field])))
const toPine=bar=>({...bar,openTime:bar.time,date:new Date(bar.time).toISOString().slice(0,10),
  session:'regular',forming:false,missing:false,gapBefore:false})
const toChart=bar=>({...bar,time:bar.openTime})
const width=([,,open,close])=>Number.isFinite(open)&&Number.isFinite(close)?Number(Math.abs(close-open).toPrecision(10)):null
const counts=checks=>totals(Object.values(checks))

function messages(source,tag){
  return source.filter(s=>s.startsWith(tag+'|')).map(s=>s.split('|').slice(1))
}

async function readCapture(spec,program,manifest){
  const zipped=await read(spec.file), raw=gunzipSync(zipped)
  assert.equal(sha(zipped),spec.sha256,spec.id)
  assert.equal(sha(raw),spec.csv_sha256,spec.id)
  if(spec.format==='chart-csv'){
    const rows=parseChartExport(raw,spec.titleNames,{allowExtra:true})
    assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last],spec.id)
    return {spec,program,rows}
  }
  const logs=messagesFromCSV(raw.toString('utf8'))
  const meta=messages(logs,'RMETA').map(([symbol,timeframe,session,timezone,tail])=>{
    assert.deepEqual([symbol,timeframe,session,timezone],
      [spec.symbol,program.version===5?'D':spec.timeframe,'regular',manifest.chartTimezone],spec.id)
    const [time,closeTime,mintick,confirmed,at]=tail.split(',')
    assert.ok(time&&mintick&&Number.isSafeInteger(Number(at)))
    return {time:Number(time),closeTime:numeric(closeTime),mintick:Number(mintick),confirmed:confirmed==='true',at:Number(at)}
  })
  assert.ok(meta.length)
  const rows=messages(logs,program.tag)
  const firstOf=row=>Number(row[program.tag==='RMETA'?4:0].split(',')[0])
  assert.deepEqual([rows.length,firstOf(rows[0]),firstOf(rows.at(-1))],[spec.rows,spec.first,spec.last],spec.id)
  return {spec,program,logs,rows,meta}
}

function samePriceTime(actual,expected,field){
  return sameNumericValue(actual,expected)||field==='closeTime'&&Number.isFinite(actual)&&Number.isFinite(expected)&&Math.abs(actual-expected)<=0.00025
}

function auditObservedGrids(captures,manifest,transforms){
  const day=captures.get('grid-daily'), hour=captures.get('grid-hourly'), daily=day.rows.map(row=>row.map(cells))
  const hourly=hour.rows.map(row=>row.map(cells))
  assert.deepEqual(day.rows,captures.get('grid-daily-repeat').rows)
  const hourlyByClose=new Map(hourly.map(row=>[row[0][1],row.slice(1)]))
  const requests={compared:0,differences:0}
  for(const row of daily){
    const sameClose=hourlyByClose.get(row[0][1])
    assert.ok(sameClose)
    for(const [i,values] of sameClose.entries()){
      requests.compared+=values.length
      requests.differences+=values.filter((value,j)=>value!==row[i+1][j]).length
    }
  }
  const windows={'1D':daily.map(r=>r[0]),'60':hourly.map(r=>r[0]),
    '1W':Array.from(new Map(daily.map(row=>[row[9][0],row[9]]).filter(([time])=>time!=null)).values())}
  const grids=manifest.periods.slice(0,-1).map((tf,i)=>{
    const offset=1+8*i
    const bars=windows[tf]?.map(raw=>toPine(barOf(raw)))
    const raw=daily.at(-1)[offset]
    const lengths=manifest.atrLengths.map((length,j)=>{
      const observed=[...new Set(daily.map(row=>width(row[offset+j+1])).filter(w=>w!==null))]
      const expectedAtr=raw[7+j], actualAtr=bars&&transforms.confirmedAtr(bars,length)
      const siteBox=bars&&transforms.atrBoxSize(bars,length,day.meta[0].mintick)
      return {length,observed,expectedAtr,actualAtr:actualAtr??null,siteBox:siteBox??null,
        matches:siteBox===undefined?null:observed.length===1&&sameNumericValue(siteBox,observed[0])}
    })
    return {timeframe:tf,ordinaryBars:bars?.length??null,lengths,
      ...(!bars&&{reason:'Pine Logs contain only the lower timeframe bars selected by the host resolution'})}
  })
  const sources=['source-00981a','source-2330'].map(id=>{
    const {spec,rows}=captures.get(id), variants=manifest.sourceVariants
    const saved=rows.map(r=>r.slice(1).map(cells))
    const periods=['1D','60'].map((tf,i)=>{
      const offset=i*(2+manifest.sourceLengths.length*variants.length)
      const differentOrdinaryBars=saved.filter(r=>r[offset].join(',')!==r[offset+1].join(',')).length
      const checks=manifest.sourceLengths.map((length,j)=>({
        length, ordinaryAtr:saved.at(-1)[offset][7+j], boxes:Object.fromEntries(variants.map((name,k)=>
          [name,[...new Set(saved.map(row=>width(row[offset+2+j*variants.length+k])).filter(w=>w!==null))]])),
      }))
      return {timeframe:tf,differentOrdinaryBars,checks}
    })
    return {symbol:spec.symbol,periods}
  })
  return {sameScriptReexportBars:day.rows.length,hostResolutionAlignment:requests,grids,sources}
}

function auditReplay(captures,siteBars,transforms){
  const {atrBoxSize,confirmedAtr,traditionalRenko}=transforms
  const ordinary=captures.get('grid-daily').rows.map(row=>toPine(barOf(cells(row[0]))))
  const nativeChart=captures.get('renko-native')
  const box=nativeChart.spec.legendBrickSize
  const siteTape=siteBars.map(toPine)
  const siteAudit={}
  const byTime=barsByTime(ordinary)
  for(const current of siteBars){
    const want=byTime.get(current.time)
    for(const field of fields)record(siteAudit,field,current.time,want?.[field],present(current[field]))
  }
  const candidates=[
    {name:'nativeQuotes',bars:ordinary.filter(b=>b.time<=siteBars.at(-1).time)},
    {name:'siteQuotes',bars:siteTape},
  ]
  const nativeBricks=Object.fromEntries(candidates.map(({name,bars})=>{
    const local=traditionalRenko(bars,box,false)
    const checks={}
    for(const [i,row] of nativeChart.rows.entries()){
      const expected=cells(row[0].split(',').slice(0,4).join(','))
      const got=local[i]
      const actual=[got?.openTime,got?.forming?null:got?.closeTime,got?.open,got?.close]
      chartFields.forEach((field,j)=>record(checks,field,expected[0],expected[j],
        samePriceTime(actual[j],expected[j],field)?expected[j]:actual[j]))
    }
    return [name,{rows:local.length,checks,totals:counts(checks)}]
  }))
  const liveRows=new Map(captures.get('replay-current').rows.map(row=>[cells(row[0])[0],row]))
  const replay=['replay-current','replay-april','replay-august'].map(id=>{
    const {spec,rows,meta}=captures.get(id)
    const input=ordinary.filter(b=>b.time<=spec.last)
    const localBox=atrBoxSize(input,14,meta[0].mintick)
    const bricks=(size)=>traditionalRenko(input,size,false)
    const checkSource=(bars)=>{
      const checks={}
      let j=-1
      for(const [raw,,native] of rows){
        const [time,closeTime]=cells(raw)
        while(j+1<bars.length&&bars[j+1].closeTime<=closeTime)j++
        const ref=cells(native), b=bars[j]
        const actual=b?[b.openTime,j,b.open,b.close]:[]
        for(const [k,field] of brickFields.entries())record(checks,field,time,ref[k]??null,actual[k]??null)
      }
      return {checks,totals:counts(checks)}
    }
    const change=[]
    for(const row of rows){
      const [time]=cells(row[0]), prior=liveRows.get(time)
      if(prior&&prior.slice(1).join('|')!==row.slice(1).join('|'))change.push({time,current:prior.slice(1),replay:row.slice(1)})
    }
    return {id,cutoff:spec.last,atr:confirmedAtr(input,14),width:box,localBox,confirmedHistory:meta.find(row=>row.confirmed).time,
      sameInputPriceData:input.length,withObservedWidth:checkSource(bricks(box)),withSiteWidth:checkSource(bricks(localBox)),
      changesFromFullHistory:change}
  })
  return {observedWidth:box,siteComparison:{checks:siteAudit,totals:counts(siteAudit)},nativeBricks,replay,
    status:replay.some(row=>row.withSiteWidth.totals.differences)?'pending: TradingView ATR grid selection':'observed history matched'}
}

function replayingData(host,prices,ticker,market,renko,symbolInfo,transforms){
  return [
    {symbol:host,timeframe:'1D',bars:prices,symbolInfo:market.symbolInfo},
    ...[ticker,transforms.internalPineTickerID(ticker)].map(symbol=>({symbol,timeframe:'1D',bars:renko,symbolInfo:{...symbolInfo,tickerid:symbol}})),
  ].flatMap(feed=>[feed,{...feed,timeframe:'D'}])
}

async function checkTickerScript(page,capture,bars,market,feeds,reference,independent=false){
  const {spec,program,rows,logs}=capture
  const titles=spec.titleNames??[]
  const outcome=await executeChart(page,program.source,bars,market,false,titles,feeds,[],'static',{},[],{logs:!titles.length,reads:true})
  const plotValues=titles.map(title=>barsByTime(outcome.plots?.[title]??[]))
  const actualLines=pineMessages(outcome.logs,/^(?:RID|RTAPE)\|/)
  const actualIds=new Map(messages(actualLines,'RID'))
  const actualTape=new Map(messages(actualLines,'RTAPE').map(([row])=>[cells(row)[0],cells(row)]))
  const checks={}, siteRows=barsByTime(bars), omissions={prices:0,cutoff:0}
  const orderDifferences=[]
  for(const [key,expected] of messages(logs??[],'RID')){
    const got=actualIds.get(key)
    record(checks,key,spec.last,expected,got)
    if(!got||got===expected||!got.startsWith('={')||!expected.startsWith('={'))continue
    const flatten=value=>{
      const {inputs,...rest}=JSON.parse(value.slice(1))
      return {...rest,inputs:Object.entries(inputs).sort(([a],[b])=>a.localeCompare(b))}
    }
    if(JSON.stringify(flatten(got))===JSON.stringify(flatten(expected)))orderDifferences.push(key)
  }
  const compare=(time,values,keys,actual)=>{
    if(independent){
      if(time>=bars.at(-1).time){omissions.cutoff++;return}
      if(!sameInput(reference.get(time),siteRows.get(time))){omissions.prices++;return}
    }
    keys.forEach((key,i)=>record(checks,key,time,values[i],actual(i)))
  }
  if(titles.length)for(const {bar,values} of rows){
    assert.ok(fields.filter(f=>f!=='closeTime').every(field=>sameNumericValue(bar[field],reference.get(bar.time)?.[field])),spec.id)
    compare(bar.time,values,titles,i=>plotValues[i].get(bar.time)?.value)
  }
  if(program.tag==='RTAPE')for(const [raw] of rows){
    const values=cells(raw), [time]=values
    assert.ok(sameInput(barOf(values),reference.get(time)),spec.id)
    compare(time,values.slice(7),['brickTime','brickOpen','brickClose'],i=>actualTape.get(time)?.[7+i])
  }
  return {status:outcome.status,message:outcome.message,checks,totals:counts(checks),omissions,orderDifferences,reads:outcome.reads}
}

function nativeOrderVariants(captures){
  const first=captures.get('ticker-v6'), repeat=captures.get('ticker-v6-repeat')
  assert.equal(first.program.source_sha256,repeat.program.source_sha256)
  assert.deepEqual(first.rows,repeat.rows)
  const [before,after]=[first,repeat].map(c=>new Map(messages(c.logs,'RID')))
  assert.deepEqual([...before.keys()],[...after.keys()])
  return {nativeInputs:repeat.rows.length,captures:[first.spec.id,repeat.spec.id],
    differences:[...before].filter(([key,value])=>value!==after.get(key)).map(([key,value])=>
      ({key,first:value,repeat:after.get(key)}))}
}

async function main(){
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out)
  const [manifestRaw,calendarRaw,transforms,{createPineFeed}]=await Promise.all([
    read(manifestName),read(calendarName),import('../web/src/pine-tickers.ts'),import('../web/src/pine-feed.ts'),
  ])
  const manifest=JSON.parse(manifestRaw), archiveRaw=await read(manifest.siteArchive), site=JSON.parse(gunzipSync(archiveRaw))
  const programs=new Map(await Promise.all(Object.entries(manifest.sources).map(async ([key,spec])=>{
    const source=(await read(spec.file)).toString('utf8').replaceAll('\r\n','\n')
    assert.equal(sha(source),spec.source_sha256,key)
    assert.equal(source.split('\n')[0],'//@version='+spec.version,key)
    return [key,{...spec,source}]
  })))
  const captures=new Map(await Promise.all(manifest.captures.map(async spec=>
    [spec.id,await readCapture(spec,programs.get(spec.program),manifest)])))
  const calendar=JSON.parse(calendarRaw), feed=siteFeed(site,calendar,createPineFeed)
  try {
    const grid=captures.get('grid-daily'), symbol=grid.spec.symbol, timeframe=grid.spec.timeframe
    const nativeBars=grid.rows.map(row=>barOf(cells(row[0]))), basis=barsByTime(nativeBars)
    const siteBars=await feed.loadRange({symbol,timeframe,session:'regular'}, {})
    const nativeIdentifier=messages(captures.get('ticker-v6').logs,'RID').find(([name])=>name==='renkoFixed')[1]
    const width=captures.get('renko-native').spec.legendBrickSize
    const context=transforms.pineTickerContext(nativeIdentifier)
    assert.deepEqual([context.symbol,context.chart,context.size,context.source,context.wicks],[symbol,'renko',width,'Close',false])
    const market={symbol,timeframe,session:'regular',symbolInfo:await feed.lookupSymbolInfo(symbol)}
    const nativeRenko=transforms.derivePineChart(nativeBars.map(toPine),context,grid.meta[0].mintick).map(toChart)
    const siteRenko=await feed.loadRange({...market,symbol:nativeIdentifier},{})
    const siteInfo=await feed.lookupSymbolInfo(nativeIdentifier)
    const gridChecks=auditObservedGrids(captures,manifest,transforms)
    const replayChecks=auditReplay(captures,siteBars,transforms)
    const stringOrder=nativeOrderVariants(captures)
    const nativeFeeds=replayingData(symbol,nativeBars,nativeIdentifier,market,nativeRenko,siteInfo,transforms)
    const siteFeeds=replayingData(symbol,siteBars,nativeIdentifier,market,siteRenko,siteInfo,transforms)
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const capture of captures.values()){
        const {spec,program}=capture
        if(!spec.format&&!/^(?:ticker|modifier)-v[56](?:-repeat)?$/.test(spec.id))continue
        const native=await checkTickerScript(page,capture,nativeBars,market,nativeFeeds,basis)
        const independent=await checkTickerScript(page,capture,siteBars,market,siteFeeds,basis,true)
        cases.push({id:spec.id,version:program.version,native,independent})
        console.log(JSON.stringify({id:spec.id,native:native.status,independent:independent.status,
          compared:native.totals,site:independent.totals,stringOrder:native.orderDifferences,
          failures:Object.keys(native.checks).filter(key=>native.checks[key].differences)}))
      }
      const summary={native:totals(cases.map(c=>c.native.totals)),independent:totals(cases.map(c=>c.independent.totals))}
      const report={runtime_sha256,manifest:manifestName,manifest_sha256:sha(manifestRaw),
        siteArchive:manifest.siteArchive,site_sha256:sha(archiveRaw),calendar:calendarName,calendar_sha256:sha(calendarRaw),
        gridChecks,replayChecks,stringOrder,cases,summary}
      await writeFile(out,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(c=>[c.native,c.independent].some(run=>run.status!=='model'||!run.totals.compared||
        run.totals.differences!==run.orderDifferences.length || run.orderDifferences.some(key=>
          !stringOrder.captures.includes(c.id)||!stringOrder.differences.some(sample=>sample.key===key)))))
        process.exitCode=1
    })
  } finally {feed.destroy()}
}

main().catch(error=>{console.error(error);process.exitCode=1})
