// node --experimental-strip-types scripts/pine-taiwan-atr-windows.cjs <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {replayInputs}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV}=require('../web/tests/browser/pine-logs.cjs')

const fixtureName='pine-tv-taiwan-atr-windows-20261125.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const values=text=>text===''?[]:text.split(',').map(value=>value==='NaN'?null:Number(value))
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const rounded=value=>Number(value.toPrecision(12))
const body=rows=>[...new Set(rows.flatMap(row=>Number.isFinite(row[3])&&Number.isFinite(row[4])?
  [rounded(Math.abs(row[4]-row[3]))]:[]))]

async function capture(spec){
  const compressed=await read(spec.file)
  assert.equal(sha(compressed),spec.sha256,spec.id)
  const csv=gunzipSync(compressed)
  assert.equal(sha(csv),spec.csv_sha256,spec.id)
  const messages=messagesFromCSV(csv.toString('utf8'))
  const rows=messages.filter(x=>x.startsWith(spec.tag+'|')).map(x=>x.split('|').slice(1).map(values))
  assert.deepEqual([messages.length,rows.length,rows[0]?.[0][0],rows.at(-1)?.[0][0]],
    [spec.records,spec.bars,spec.first,spec.last],spec.id)
  const meta=messages.filter(x=>x.startsWith('AMETA|')).map(x=>x.split('|').slice(1))
  assert.ok(meta.length&&meta.every(row=>row[0]===spec.host&&row[1]===spec.timeframe&&row[2]==='regular'&&row[3]==='Asia/Taipei'))
  return {rows,meta}
}

function untimed(rows){
  return rows.map(([openTime,closeTime,open,high,low,close,volume])=>
    ({openTime,closeTime,open,high,low,close,volume,forming:false}))
}

function inspectWindows(spec,rows,meta,fixture,engine){
  const tick=Number(meta[0][4].split(',')[3]), width=fixture.lengths.length
  assert.ok(tick>0&&rows.every(row=>row.length===1+(width+1)*fixture.frames.length),spec.id)
  const frames=fixture.frames.map(([,timeframe],frame)=>{
    const col=1+(width+1)*frame, raw=new Map(), changes=[]
    let unavailable=0
    for(const row of rows){
      const point=row[col], [time]=point
      if(!Number.isSafeInteger(time)||time<=0){unavailable++;continue}
      if(raw.has(time)&&!equal(raw.get(time),point))changes.push(time)
      raw.set(time,point)
    }
    const stamps=[...raw.keys()].sort((a,b)=>a-b), source=stamps.map(stamp=>raw.get(stamp))
    const canReplay=spec.host===fixture.atrCaptures[1].host && timeframe!=='60'||spec.timeframe==='60'&&timeframe==='60'
    const regular=untimed(source)
    const last=source.at(-1), previous=source.at(-2)
    const lengths=fixture.lengths.map((length,i)=>{
      const [observed,...other]=body(rows.map(row=>row[col+i+1]))
      assert.ok(observed>0&&!other.length,spec.id+'/'+timeframe+'/'+length)
      const nativeATR=last[7+i], tickRounded=value=>value===null?null:rounded(Math.max(1,Math.round(value/tick))*tick)
      let replay
      if(canReplay){
        let compared=0,differences=0,first
        for(const [index,row] of source.entries()){
          const value=engine.confirmedAtr(regular.slice(0,index+1),length)??null, expected=row[7+i]
          compared++
          if(value===expected||value!==null&&expected!==null&&Math.abs(value-expected)<=1e-9)continue
          differences++
          first??={time:row[0],expected,value}
        }
        replay={compared,differences,first}
      }
      return {length,observed,nativeATR,precedingATR:previous[7+i],lastRounded:tickRounded(nativeATR),
        precedingRounded:tickRounded(previous[7+i]),replay,
        candidateTimes:source.filter(row=>tickRounded(row[7+i])===observed).map(row=>row[0])}
    })
    return {timeframe,sourceBars:source.length,first:stamps[0],last:stamps.at(-1),unavailable,versionChanges:changes.length,lengths,
      commonTickRoundedAnchors:lengths[0].candidateTimes.filter(time=>lengths.every(row=>row.candidateTimes.includes(time)))}
  })
  return {id:spec.id,host:spec.host,timeframe:spec.timeframe,mintick:tick,frames}
}

function inspectDepth(spec,rows,fixture){
  assert.ok(rows.every(row=>row.length===7+fixture.depths.length),spec.id)
  const regular=body(rows.map(row=>row[4])), explicit=body(rows.map(row=>row[5])), extended=body(rows.map(row=>row[6]))
  const fields=['time','closeTime','open','high','low','close','volume','index','atr']
  const compare=(a,b)=>Object.fromEntries(fields.map((field,i)=>[field,rows.filter(row=>row[a][i]!==row[b][i]).length]))
  return {id:spec.id,timeframe:spec.timeframe,bars:rows.length,widths:{regular,explicit,extended},
    regularVersusExplicit:compare(1,2),regularVersusExtended:compare(1,3),
    depth:fixture.depths.map((count,i)=>({count,compared:rows.length,differences:rows.filter(row=>!equal(row[4],row[7+i])).length}))}
}

async function main(){
  const output=process.argv[2]
  assert.ok(output,'Pass a report destination')
  const bytes=await read(fixtureName), fixture=JSON.parse(bytes)
  const [input,pine]=await Promise.all([Promise.all(fixture.atrCaptures.map(capture)),import('../web/src/pine-tickers.ts')])
  for(const source of [...Object.values(fixture.atrPrograms),fixture.initial]){
    assert.equal(sha((await read(source.file)).toString('utf8').replaceAll('\r\n','\n')),source.source_sha256,source.file)
  }
  const windows=[],depth=[]
  for(const [i,spec] of fixture.atrCaptures.entries()){
    const {rows,meta}=input[i]
    if(spec.tag==='AWIN')windows.push(inspectWindows(spec,rows,meta,fixture,pine))
    else depth.push(inspectDepth(spec,rows,fixture))
  }
  const [,daily,hour]=windows
  const hostWidthMatches=daily.frames.flatMap((frame,i)=>frame.lengths.map((item,j)=>item.observed===hour.frames[i].lengths[j].observed))
  assert.ok(hostWidthMatches.every(Boolean))
  const byStock=windows.slice(0,2).flatMap(w=>w.frames.flatMap(f=>f.lengths))
  const regularReplayed=[...daily.frames.filter(frame=>frame.timeframe!=='60'),hour.frames.find(frame=>frame.timeframe==='60')]
    .flatMap(frame=>frame.lengths.map(row=>row.replay))
  const summary={distinctWidths:byStock.length,hostWidthMatches:hostWidthMatches.filter(Boolean).length,
    lastWidthMatches:byStock.filter(row=>row.observed===row.lastRounded).length,
    precedingWidthMatches:byStock.filter(row=>row.observed===row.precedingRounded).length,
    groupsWithCommonAnchor:windows.slice(0,2).flatMap(w=>w.frames).filter(frame=>frame.commonTickRoundedAnchors.length>0).length,
    rawATRCompared:regularReplayed.reduce((n,row)=>n+row.compared,0),rawATRDifferences:regularReplayed.reduce((n,row)=>n+row.differences,0),
    sharedDepthRows:depth.flatMap(row=>row.depth).reduce((n,row)=>n+row.compared,0),
    sharedDepthDifferences:depth.flatMap(row=>row.depth).reduce((n,row)=>n+row.differences,0),
    status:'Renko ATR size selection pending'}
  const implementation=await readFile(join(__dirname,'../web/src/pine-tickers.ts'))
  await writeFile(output,JSON.stringify({fixture:fixtureName,fixture_sha256:sha(bytes),implementation_sha256:sha(implementation),
    windows,depth,summary},null,2)+'\n')
  console.log(JSON.stringify(summary))
}

main().catch(error=>{console.error(error);process.exitCode=1})
