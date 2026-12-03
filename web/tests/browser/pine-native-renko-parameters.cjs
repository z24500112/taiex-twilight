const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {messagesFromCSV,sameNumericValue}=require('./pine-logs.cjs')
const {compareChartSeries,executeChart,parseChartExport,replayInputs}=require('./pine-test-browser.cjs')

const fixtureName='pine-tv-renko-parameters-20261124.json'
const fixtureHash='e0776cc753d9e04af3121c94fcfcd59161026c384002389107776c7ab9ada8f7'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const prices=['open','high','low','close','volume']

async function chartCapture({sourceLines,...reference}){
  const source=sourceLines.join('\n')
  assert.equal(sha(source),reference.source_sha256)
  assert.equal(sourceLines[0],'//@version='+reference.version)
  const zipped=await readFile(path.join(replayInputs,reference.file)), raw=gunzipSync(zipped)
  assert.equal(sha(zipped),reference.sha256)
  assert.equal(sha(raw),reference.csv_sha256)
  const [header,...lines]=raw.toString('utf8').trimEnd().split(/\r?\n/)
  assert.deepEqual(header.split(','),reference.columns)
  const titles=reference.livePlot?[...reference.plots,reference.livePlot]:reference.plots
  const columns=['time','open','high','low','close','Volume',...titles]
  const indexes=columns.map(name=>reference.columns.indexOf(name))
  assert.ok(indexes.every(index=>index>=0))
  const csv=lines.map(line=>{
    const cells=line.split(',')
    assert.equal(cells.length,reference.columns.length)
    return indexes.map(i=>cells[i]).join(',')
  })
  const rows=parseChartExport([columns.join(','),...csv].join('\n'),titles)
  assert.equal(rows.length,reference.rows)
  assert.equal(rows[0].bar.time,reference.firstBar)
  assert.equal(rows.at(-1).bar.time,reference.lastBar)
  assert.equal(reference.lastBar,reference.formingBar)
  if(reference.livePlot)assert.ok(rows.every(({values},i)=>values.at(-1)===Number(i===rows.length-1)))
  return {reference,source,rows,confirmed:rows.slice(0,-1)}
}

async function readWarmup(reference){
  const zipped=await readFile(path.join(replayInputs,reference.file))
  assert.equal(sha(zipped),reference.sha256)
  const rows=messagesFromCSV(gunzipSync(zipped).toString('utf8')).filter(line=>line.startsWith('PAIR|'))
    .map(line=>{
      const [time,closeTime,open,high,low,close,volume,index]=line.split('|',9).slice(1).map(Number)
      assert.ok([time,closeTime,open,high,low,close,volume,index].every(Number.isFinite))
      return {time,closeTime,open,high,low,close,volume,index}
    })
  assert.equal(rows.length,reference.rows)
  assert.ok(rows.every((bar,i)=>bar.index===i&&bar.closeTime>bar.time&&bar.time>(rows[i-1]?.time??0)))
  return rows
}

function inputBars(capture,warmup,prehistory){
  assert.equal(warmup.length,prehistory+capture.rows.length)
  const inputDifferences=[]
  const tail=capture.rows.map(({bar},i)=>{
    const older=warmup[prehistory+i]
    assert.equal(older.time,bar.time)
    for(const field of prices)if(!sameNumericValue(older[field],bar[field]))
      inputDifferences.push({time:bar.time,field,warmup:older[field],chart:bar[field]})
    return {...bar,closeTime:older.closeTime}
  })
  return {bars:[...warmup.slice(0,prehistory),...tail],inputDifferences}
}

function requestedFeeds({source,reference},bars,primary,transforms,derivedTicker){
  const raw=bars.map(bar=>({...bar,openTime:bar.time,date:new Date(bar.time).toISOString().slice(0,10),
    session:'regular',forming:bar.time===reference.formingBar,missing:false,gapBefore:false}))
  const tickers=new Set(), constructionFailures=[]
  for(const [expression] of source.matchAll(/(?:ticker\.)?(?:renko|pointfigure|linebreak)\([^()\n]+\)/g)){
    try {
      tickers.add(derivedTicker(expression.replace('syminfo.tickerid',JSON.stringify(primary.symbol)),reference.version,transforms))
    }catch(error){
      constructionFailures.push({expression,message:error.message})
    }
  }
  const feeds=[...tickers].flatMap(symbol=>{
    const context=transforms.pineTickerContext(symbol)
    const derived=transforms.derivePineChart(raw,context,primary.symbolInfo.mintick).map(bar=>({...bar,time:bar.openTime}))
    return ['D','1D'].map(timeframe=>({symbol,timeframe,bars:derived,symbolInfo:{...primary.symbolInfo,tickerid:symbol}}))
  })
  return {feeds,constructionFailures}
}

function plotEquality(title){
  if(!/(?:off|on)(?:off|on)e$/.test(title))return sameNumericValue
  return (actual,expected)=>actual===expected || Number.isFinite(actual)&&Number.isFinite(expected)&&
    Math.abs(actual-expected)<=0.00025
}

const pointsFor=(rows,column)=>rows.map(row=>({time:row.bar.time,value:row.values[column]}))

function relationChecks(capture,points){
  const {reference,confirmed}=capture
  return reference.pairs.map(([fraction,integer])=>{
    const left=points(fraction), right=points(integer)
    const expected=confirmed.map(({bar},i)=>({bar,values:[right[i]?.time===bar.time?right[i].value:undefined]}))
    const check=compareChartSeries(left,expected,0,sameNumericValue)
    const missing=left?.filter(point=>point.value===null).length??0
    return {fraction,integer,...check,finite:expected.filter(({values:[value]})=>Number.isFinite(value)).length,
      leftMissing:missing}
  })
}

function nativeComparison(capture,basis){
  const checked=capture.confirmed, reference=basis.confirmed
  const inputs=checked.flatMap(({bar},i)=>{
    assert.equal(bar.time,reference[i].bar.time)
    return prices.filter(field=>!sameNumericValue(bar[field],reference[i].bar[field]))
      .map(field=>({time:bar.time,field,actual:bar[field],expected:reference[i].bar[field]}))
  })
  const titles=capture.reference.plots, baseTitles=basis.reference.plots
  assert.deepEqual(titles.map(title=>title.split(' ').at(-1)),baseTitles.map(title=>title.split(' ').at(-1)))
  const checks=Object.fromEntries(baseTitles.map((title,i)=>
    [title,compareChartSeries(pointsFor(checked,i),reference,i,plotEquality(title))]))
  return {id:capture.reference.id,against:basis.reference.id,sameSource:capture.source===basis.source,inputs,checks,
    compared:checked.length*baseTitles.length,differences:Object.values(checks).reduce((sum,c)=>sum+c.differences,0)}
}

async function replayCapture(page,capture,warmup,prehistory,primary,transforms,derivedTicker){
  const {reference,confirmed,source}=capture, {id,version,plots,file,sha256,csv_sha256,source_sha256,exportedAt,formingBar}=reference
  const {bars,inputDifferences}=inputBars(capture,warmup,prehistory)
  const {feeds,constructionFailures}=requestedFeeds(capture,bars,primary,transforms,derivedTicker)
  const outcome=await executeChart(page,source,bars,primary,false,plots,feeds,[],'static',{},[],{reads:true})
  const nativePairs=relationChecks(capture,title=>pointsFor(confirmed,plots.indexOf(title)))
  const result={id,version,file,sha256,csv_sha256,source_sha256,exportedAt,formingBar,confirmedBars:confirmed.length,
    inputBars:bars.length,inputDifferences,constructionFailures,nativePairs,status:outcome.status,message:outcome.message??null,
    prepared:outcome.prepared,rendered:outcome.rendered,reads:outcome.reads}
  if(outcome.status!=='model')return result
  // The CSV's forming row provides the source snapshot, including its effect
  // on past provisional results. Static replay measures confirmed rows only.
  const local=title=>outcome.plots[title]?.slice(prehistory,prehistory+confirmed.length)
  const localPairs=relationChecks(capture,local)
  const history=Object.fromEntries(plots.map((title,i)=>[title,compareChartSeries(local(title),confirmed,i,plotEquality(title))]))
  return {...result,localPairs,history}
}

async function replayNativeRenkoParameters(page,transforms,derivedTicker){
  const manifest=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(manifest),fixtureHash)
  const fixture=JSON.parse(manifest), {market,repeat}=fixture
  const [warmup,captures]=await Promise.all([readWarmup(fixture.warmup),Promise.all(fixture.captures.map(chartCapture))])
  const primary={symbol:market.tickerid,timeframe:fixture.timeframe,session:'regular',symbolInfo:market}
  const sample=id=>captures.find(capture=>capture.reference.id===id)
  const nativeRepeats=[repeat.initial,...repeat.controls].map(id=>nativeComparison(sample(id),sample(repeat.settled)))
  const results=[]
  for(const capture of captures){
    results.push(await replayCapture(page,capture,warmup,fixture.warmup.prehistory,primary,transforms,derivedTicker))
  }
  const atr=sample('atr-confirmed-btc')
  const widths=fixture.atrLengths.map(length=>{
    const title='Grid atr-confirmed-btc width '+length, i=atr.reference.plots.indexOf(title)
    const native=[...new Set(atr.confirmed.map(({values})=>values[i]))]
    return {length,native}
  })
  const diagnostics=[]
  for(const {sourceLines,...reference} of fixture.diagnostics){
    const source=sourceLines.join('\n')
    assert.equal(sha(source),reference.source_sha256)
    const run=await executeChart(page,source,warmup.slice(0,3),primary,false,[],[],[],'static',{},[],{reads:true})
    diagnostics.push({...reference,status:run.status,prepared:run.prepared,rendered:run.rendered,
      localMessage:run.message??null,reads:run.reads})
  }
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    warmup:fixture.warmup,nativeRepeats,widths,captures:results,diagnostics}
}

module.exports={replayNativeRenkoParameters}
