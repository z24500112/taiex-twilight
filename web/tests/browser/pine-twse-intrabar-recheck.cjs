const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages}=require('./pine-logs.cjs')
const {buildBinanceTape,fields,minute}=require('./pine-binance-boundary-data.cjs')
const {executeChart,replayInputs}=require('./pine-test-browser.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')

const fixtureName='pine-tv-twse-2330-0958-20261123.json'
const fixtureHash='6081b9b9142a7be1605dc366beb03a7cba52de2661bf4758452035682277d702'
const tag='TWSE0958'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const values=bar=>fields.map(field=>bar[field])
const bar=tuple=>Object.fromEntries(fields.map((field,i)=>[field,tuple[i]]))

async function pinned(ref) {
  const raw=await readFile(path.join(replayInputs,ref.file))
  assert.equal(sha(raw),ref.sha256,ref.file)
  return raw.toString('utf8')
}

async function downloaded(capture,chart) {
  const messages=messagesFromCSV(await pinned(capture))
  assert.equal(messages.length,capture.rows)
  assert.deepEqual(messages.filter(row=>row.startsWith(tag+'META|')),
    [[tag+'META',chart.symbol,capture.timeframe,chart.timezone,chart.currency].join('|')])
  return messages
}

function scores(expected,actual) {
  let differences=0,compared=0,first
  for(const [i,row] of expected.entries()){
    for(const [field,wanted] of row.entries()){
      const received=actual[i]?.[field]
      compared++
      if(received===wanted)continue
      differences++
      first??={i,field,wanted,actual:received??null}
    }
  }
  return {compared,differences,unexpected:Math.max(0,actual.length-expected.length),first}
}

function requestRows(messages,tf) {
  return messages.filter(row=>row.startsWith(tag+'R'+tf+'|')).map(row=>{
    const [,parent,tuple]=row.split('|')
    return [Number(parent),...tuple.split(',').map(Number)]
  })
}

function chartRows(messages) {
  return messages.filter(row=>row.startsWith(tag+'CHART|'))
    .map(row=>row.split('|')[1].split(',').map(Number))
}

function priorRequest(rows,parent,target) {
  const columns=rows.find(row=>row.startsWith('LTFGAPS|'+parent+'|')).split('|')
  return columns.at(-2).split(';').map(row=>row.split(',').slice(0,fields.length).map(Number))
    .find(tuple=>tuple[0]===target)
}

function marketOf(chart,type) {
  const [prefix,ticker]=chart.symbol.split(':')
  return {symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',
    symbolInfo:{...chart,tickerid:chart.symbol,ticker,prefix,type,pointvalue:1}}
}

async function replayTwseIntrabarRecheck(page) {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const {captures,previous,primaryChart,secondaryChart,programs,exchange,suspectTime,precedingTime,start,end}=fixture
  const crossSource=sourceOf(programs.cross)
  sourceOf(programs.chart)
  const [cross,one,two,candles,oldTape,oldV5,oldV6]=await Promise.all([
    downloaded(captures.cross,primaryChart),downloaded(captures.one,secondaryChart),
    downloaded(captures.two,secondaryChart),pinned(exchange).then(JSON.parse),
    ...[previous.chart,previous.v5,previous.v6].map(ref=>pinned(ref).then(messagesFromCSV)),
  ])

  assert.equal(candles.rows.length,exchange.minutes)
  const tape=buildBinanceTape(candles,{symbol:candles.symbol,rows:[]})
  const main=tape.candlesBefore(primaryChart.timeframe,end)
  const history=new Map(oldV6.filter(row=>row.startsWith('LTFGAPS|')).map(row=>{
    const tuple=row.split('|').slice(1,fields.length+1).map(Number)
    return [tuple[0],tuple]
  }))
  for(const b of main)assert.deepEqual(values(b),history.get(b.time))

  const native={'1':chartRows(one),'2':chartRows(two)}
  const requests={'1':requestRows(cross,'1'),'2':requestRows(cross,'2')}
  const previousTwo=new Map(oldTape.filter(row=>row.startsWith('LTFTAPE|')).map(row=>{
    const tuple=row.split('|').slice(1).map(Number)
    return [tuple[0],tuple]
  }))
  // The first parent also includes the 09:44 child. The native chart's
  // current export begins at 09:45, so verify the earlier raw chart row.
  const leading=previousTwo.get(start-minute)
  assert.deepEqual(requests['2'][0],[start,...leading])
  const feeds=Object.entries(native).map(([timeframe,bars])=>{
    const inputs=timeframe==='2'?[leading,...bars]:bars
    const indexed=new Map(inputs.map(tuple=>[tuple[0],tuple]))
    for(const [,time,...rest] of requests[timeframe])assert.deepEqual([time,...rest],indexed.get(time))
    const {symbol,symbolInfo}=marketOf({...secondaryChart,timeframe},'stock')
    return {symbol,symbolInfo,timeframe,bars:inputs.map(bar)}
  })

  const parent=main.find(b=>b.time<=suspectTime&&b.closeTime>suspectTime).time
  const previousSuspect={chart:previousTwo.get(suspectTime),v5:priorRequest(oldV5,parent,suspectTime),
    v6:priorRequest(oldV6,parent,suspectTime)}
  const currentSuspect={
    chart1m:native['1'].filter(([time])=>time===suspectTime||time===suspectTime+minute),
    chart2m:native['2'].filter(([time])=>time===suspectTime),
    request1m:requests['1'].filter(([,time])=>time===suspectTime||time===suspectTime+minute),
    request2m:requests['2'].filter(([,time])=>time===suspectTime),
  }
  const preceding={
    previous:previousTwo.get(precedingTime),
    current:native['2'].find(([time])=>time===precedingTime),
  }
  const run=await executeChart(page,crossSource,main,marketOf(primaryChart,'crypto'),false,[],feeds,[],
    'static',{},[],{logs:true,reads:true})
  const actual=pineMessages(run.logs,/^TWSE0958R[12]\|/)
  const checks=Object.fromEntries(Object.entries(requests).map(([tf,expected])=>
    [tf,scores(expected,requestRows(actual,tf))]))
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,
    version:fixture.version,captures,exchange,previous,primaryChart,secondaryChart,
    source_sha256:{cross:programs.cross.source_sha256,chart:programs.chart.source_sha256},
    chartBars:main.length,verifiedChartFields:main.length*fields.length,
    verifiedChildFields:fields.length*(requests['1'].length+requests['2'].length),
    suspectTime,previousSuspect,currentSuspect,preceding,status:run.status,message:run.message,reads:run.reads,
    comparisons:Object.values(checks).reduce((sum,c)=>sum+c.compared,0),
    differences:Object.values(checks).reduce((sum,c)=>sum+c.differences+c.unexpected,0),checks}
}

module.exports={replayTwseIntrabarRecheck}
