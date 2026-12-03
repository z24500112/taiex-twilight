const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const path=require('node:path')
const {pineMessages,sameValue}=require('./pine-logs.cjs')
const {executeChart,replayInputs}=require('./pine-test-browser.cjs')

const fixtureName='pine-tv-palette-merge-20261123.json'
const fixtureHash='61a18ed32def15217a23bad43a1b605c2557d8b9efbb36cee2094974593f7d1e'
const guardFixture='pine-tv-request-arguments-20261123.json'
const guardFixtureHash='3b41d3f4298d98bca429ca3229b5fa2423e1f5154990e90aac68c73226c6f2ed'
const candleFields=['time','closeTime','open','high','low','close','volume']
const mergeFields=['week_gaps_on_lookahead_off','week_gaps_on_lookahead_on',
  'hour_gaps_off_lookahead_off','hour_gaps_off_lookahead_on','hour_gaps_on_lookahead_off','hour_gaps_on_lookahead_on']
const rgbaFields=['r','g','b','t']
const sha=text=>createHash('sha256').update(text).digest('hex')

async function pinnedFixture(name,hash){
  const text=(await readFile(path.join(replayInputs,name),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),hash,'Unexpected fixture '+name)
  return JSON.parse(text)
}

function candle(text){
  const values=text.split('/').map(Number)
  assert.equal(values.length,candleFields.length)
  assert.ok(values.every(Number.isFinite))
  return Object.fromEntries(candleFields.map((field,i)=>[field,values[i]]))
}

function requestedCandles(lines){
  const chart=[],weekly=new Map(),hourly=[]
  for(const line of lines){
    chart.push(candle(line[3]))
    for(const text of line.slice(4,6)){
      const week=candle(text), previous=weekly.get(week.time)
      if(previous)assert.deepEqual(week,previous,'Conflicting captured weekly candle')
      else weekly.set(week.time,week)
    }
    hourly.push(...line[7].split(';').map(candle))
  }
  return {chart,weekly:[...weekly.values()].sort((a,b)=>a.time-b.time),hourly}
}

async function runLogs(page,source,bars,market,feeds,pattern){
  const run=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{reads:true,logs:true})
  return {run,logs:pineMessages(run.logs,pattern).map(line=>line.split('|'))}
}

function compare(checks,field,observed,expected,time){
  const metric=checks[field]??={compared:0,differences:0}
  metric.compared++
  if(sameValue(observed,expected))return
  metric.differences++
  metric.first??={time,expected,actual:observed??null}
}

async function replayNativePaletteMerge(page){
  const fixture=await pinnedFixture(fixtureName,fixtureHash)
  const first=fixture.captures[0].logs.map(line=>line.split('|')).filter(line=>line[0]==='TVMERGE5')
  const {chart,weekly,hourly}=requestedCandles(first)
  assert.deepEqual([chart.length,weekly.length,hourly.length],[5,2,25])
  const {symbol,timezone}=fixture.chart
  const market={symbol,timeframe:fixture.chart.timeframe,session:'regular',symbolInfo:{
    ticker:'2330',prefix:'TWSE',tickerid:symbol,timezone,session:'0900-1330:23456',type:'stock',currency:'TWD',mintick:5,pointvalue:1}}
  const feeds=[['60',hourly],['W',weekly],['1W',weekly]].map(([timeframe,bars])=>({symbol,timeframe,bars}))
  const captures=[]
  for(const capture of fixture.captures){
    const {version,reference_sha256,source_sha256}=capture
    const source=capture.sourceLines.join('\n')
    assert.equal(sha(source),source_sha256)
    assert.equal(sha(capture.logs.slice().sort().join('\n')),reference_sha256)
    const ref=capture.logs.map(line=>line.split('|'))
    const {run,logs}=await runLogs(page,source,chart,market,feeds,new RegExp('^TV(?:MERGE|PALETTE)'+version+'\\|'))
    const timeOf=line=>Number(line?.[0]?.startsWith('TVMERGE')?line?.[3]?.split('/')[0]:line?.[1])
    const rowID=line=>line?.[0]+'|'+timeOf(line)
    const byRow=new Map(logs.map(line=>[rowID(line),line]))
    const checks={},palette={}
    for(const line of ref){
      const time=timeOf(line),got=byRow.get(rowID(line))
      if(line[0]==='TVPALETTE'+version){
        const wanted=line[2].split(';'),colors=got?.[2]?.split(';')??[]
        compare(checks,'paletteSize',String(colors.length),String(wanted.length),time)
        for(const [i,name] of fixture.colors.entries()){
          const metrics=palette[name]??={},actual=colors[i]?.split('/'),expected=wanted[i].split('/')
          for(const [j,channel] of rgbaFields.entries())compare(metrics,channel,actual?.[j],expected[j],time)
        }
        continue
      }
      compare(checks,'symbol',got?.[1],line[1],time)
      compare(checks,'timeframe',got?.[2],line[2],time)
      for(const [i,label] of ['chart','week_gaps_off_lookahead_off','week_gaps_off_lookahead_on'].entries()){
        const expected=line[i+3].split('/'),actual=got?.[i+3]?.split('/')
        for(const [j,key] of candleFields.entries())compare(checks,label+'_'+key,actual?.[j],expected[j],time)
      }
      const expected=line[6].split('/'),actual=got?.[6]?.split('/')
      for(const [i,field] of mergeFields.entries())compare(checks,field,actual?.[i],expected[i],time)
      const inside=line[7].split(';'),seen=got?.[7]?.split(';')??[]
      compare(checks,'intrabarCount',String(seen.length),String(inside.length),time)
      for(const [i,entry] of inside.entries()){
        const bar=entry.split('/'),seenBar=seen[i]?.split('/')
        for(const [j,key] of candleFields.entries())compare(checks,'intrabar_'+key,seenBar?.[j],bar[j],time)
      }
    }
    captures.push({version,source_sha256,reference_sha256,status:run.status,loggedRows:logs.length,
      shapeExact:logs.length===ref.length&&byRow.size===ref.length&&ref.every(line=>byRow.get(rowID(line))?.length===line.length),
      reads:run.reads,checks,palette,...(run.message&&{message:run.message})})
  }
  const saved=await pinnedFixture(guardFixture,guardFixtureHash)
  const guardCapture=saved.captures.find(row=>row.id==='v6-weekly-guard')
  const source=guardCapture.sourceLines.join('\n'),expected=guardCapture.logs.map(line=>line.split('|'))
  const {run,logs}=await runLogs(page,source,chart,market,feeds,/^PINEGUARD6\|/)
  const guard={source_sha256:sha(source),reference_sha256:sha(guardCapture.logs.join('\n')),status:run.status,
    fixture:'testdata/'+guardFixture,fixture_sha256:guardFixtureHash,
    weeklyBars:weekly.length,loggedRows:logs.length,shapeExact:logs.length===expected.length&&logs.every(line=>line.length===4),
    reads:run.reads,checks:{},...(run.message&&{message:run.message})}
  const names=['time','guardedClose','weeklyClose']
  for(const [i,row] of expected.entries())
    for(const [j,field] of names.entries())compare(guard.checks,field,logs[i]?.[j+1],row[j+1],Number(row[1]))
  const rejectedV1=[]
  for(const {explicitVersion,sourceLines,diagnostic,line,column} of fixture.rejectedV1){
    const script=sourceLines.join('\n')
    const local=await executeChart(page,script,chart,market)
    rejectedV1.push({explicitVersion,source_sha256:sha(script),referenceDiagnostic:diagnostic,line,column,local})
  }
  const checks=[...captures.flatMap(row=>[...Object.values(row.checks),...Object.values(row.palette).flatMap(Object.values)]),
    ...Object.values(guard.checks)]
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,capturedDate:fixture.recordedDate,
    chart:fixture.chart,firstSession:fixture.firstSession,lastSession:fixture.lastSession,
    inputBars:{daily:chart.length,weekly:weekly.length,hourly:hourly.length},
    intrabarCloseDifferences:chart.filter((bar,i)=>bar.close!==hourly[i*5+4].close).length,captures,guard,rejectedV1,
    comparisons:checks.reduce((n,m)=>n+m.compared,0),differences:checks.reduce((n,m)=>n+m.differences,0)}
}

module.exports={replayNativePaletteMerge}
