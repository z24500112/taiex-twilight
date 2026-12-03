const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {messagesFromCSV,sameNumericValue} = require('./pine-logs.cjs')
const {replayInputs} = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-renko-modes-20261124.json'
const fixtureHash = 'a9c37102a21521c8289bfed92f035e260ad985618212e82208a47f1b835f60c9'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const fields = ['openTime','closeTime','open','high','low','close','volume']
const mergeFields = ['lookaheadIndex','sparseTime','sparseClose','denseTime','denseClose']

function decode(text) {
  if(text==='NaN')return null
  assert.ok(text!==''&&Number.isFinite(Number(text)), 'Invalid numeric cell: '+text)
  return Number(text)
}

function checkSeries(keys) {
  const checks=Object.fromEntries(keys.map(key=>[key,{compared:0,differences:0}]))
  return {
    row(expected,actual,time) {
      for(const key of keys) {
        const check=checks[key], a=actual?.[key], b=expected[key]
        check.compared++
        if(sameNumericValue(a,b)||key==='closeTime'&&Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=0.00025)continue
        check.differences++
        check.first??={time,expected:b,actual:a??null}
        check.lastTime=time
      }
    },
    report() {
      const sum=key=>Object.values(checks).reduce((n,row)=>n+row[key],0)
      return {checks,comparisons:sum('compared'),differences:sum('differences')}
    },
  }
}

function packedBricks(groups) {
  const bricks=new Map()
  for(const group of groups) {
    const [,hostTime,last,packed]=group.split('|')
    assert.ok(packed.startsWith(';'))
    const tape=packed.slice(1).split(';')
    for(const [offset,brick] of tape.entries()){
      const [index,...values]=brick.split(',').map(decode)
      assert.equal(index,Number(last)-offset)
      assert.equal(values.length,fields.length)
      const raw=Object.fromEntries(fields.map((key,i)=>[key,values[i]]))
      const known=bricks.get(index)
      if(known) {
        for(const key of fields)if(key!=='closeTime')assert.equal(raw[key],known[key])
        if(raw.closeTime===null)raw.closeTime=known.closeTime
        if(known.closeTime!=null)assert.equal(raw.closeTime,known.closeTime)
      }
      assert.ok(raw.openTime>=0&&raw.openTime<Number(hostTime)+1000)
      bricks.set(index,raw)
    }
  }
  return [...bricks].sort(([a],[b])=>a-b)
}

function makePineBar(values) {
  const bar=Object.fromEntries(fields.map((key,i)=>[key,values[i]]))
  assert.ok(fields.every(key=>Number.isFinite(bar[key]))&&bar.closeTime>bar.openTime)
  return {...bar,date:new Date(bar.openTime).toISOString().slice(0,10),session:'regular',forming:false,missing:false,gapBefore:false}
}

async function replayCapture(capture,fixture,priorCaptures,transforms) {
  const {sourceLines,...proof}=capture
  const compressed=await readFile(path.join(replayInputs,capture.file))
  const csv=gunzipSync(compressed)
  assert.equal(sha(compressed),capture.sha256)
  assert.equal(sha(csv),capture.csv_sha256)
  assert.equal(sha(sourceLines.join('\n')),capture.source_sha256)
  assert.equal(sourceLines[0],'//@version='+capture.version)
  const logs=messagesFromCSV(csv.toString('utf8'))
  const raw=logs.filter(line=>line.startsWith('RAW|')).map(line=>line.split('|').slice(1).map(decode))
  const groups=logs.filter(line=>line.startsWith('BRICKS|'))
  const meta=logs.filter(line=>line.startsWith('META|')).map(line=>line.split('|').slice(1))
  assert.equal(raw.length,capture.rows)
  assert.equal(raw[0][0],capture.firstBar)
  assert.equal(raw.at(-1)[0],capture.lastBar)
  assert.ok(raw.every((row,i)=>row.length===fields.length+mergeFields.length&&row[0]>(raw[i-1]?.[0]??0)))
  assert.equal(groups.length,capture.groups)
  assert.deepEqual(meta.map(record=>new Date(Number(record[4])).toISOString()),capture.exportTimestamps)
  const period=capture.version===5?'D':'1D'
  assert.ok(meta.every(record=>record[0]===capture.symbol&&record[1]===period))
  const first=raw[0][0]
  const source=priorCaptures.find(c=>c.id===capture.prehistory)
  const earlier=source?.rows.filter(({bar})=>bar.time<first).map(({bar})=>
    makePineBar([bar.time,...fields.slice(1).map(key=>bar[key])]))??[]
  if(capture.prehistory) {
    assert.ok(source&&earlier.length&&source.rows.length===raw.length+earlier.length)
    for(const [i,record] of raw.entries())if(record[0]!==capture.observedWhileOpen){
      const {bar}=source.rows[i+earlier.length]
      assert.ok([bar.time,...fields.slice(1).map(key=>bar[key])].every((value,j)=>sameNumericValue(value,record[j])))
    }
  }
  const input=[...earlier,...raw.map(values=>({...makePineBar(values),forming:values[0]===capture.observedWhileOpen}))]
  const confirmed=meta.find(record=>record[5]==='true')
  assert.ok(confirmed)
  const confirmedOpen=Number(confirmed[2]), minTick=Number(confirmed[6])
  const ticker=transforms.renkoTicker(capture.symbol,'Traditional',capture.box,true,'OHLC')
  const chart=transforms.derivePineChart(input,transforms.pineTickerContext(ticker),minTick)
  const bricks=packedBricks(groups)
  const absent=[], projectionCloses=[]
  const closedBricks=checkSeries(fields), openBricks=checkSeries(fields)
  let preceding=-1, openCount=0
  for(const [index,expected] of bricks){
    for(let i=preceding+1;i<index;i++)absent.push(i)
    preceding=index
    const direct=chart[index]
    const actual=(direct?.pendingClose??direct?.forming)?{...direct,closeTime:null}:direct
    if(capture.observedWhileOpen!=null&&direct?.forming)
      projectionCloses.push({openTime:expected.openTime,expected:expected.closeTime,actual:actual.closeTime})
    const whileOpen=capture.observedWhileOpen!=null&&expected.openTime>=capture.observedWhileOpen
    if(whileOpen)openCount++
    const checks=whileOpen?openBricks:closedBricks
    checks.row(expected,actual,expected.openTime)
  }
  const closedMerge=checkSeries(mergeFields), openMerge=checkSeries(mergeFields)
  for(const [index,values] of raw.entries()){
    const [time,end]=values
    const previousEnd=input[earlier.length+index-1]?.closeTime
    const merge=(lookahead,gaps)=>transforms.mergePriceSpan(chart,time,end,previousEnd,lookahead,gaps)
    const sparse=chart[merge(false,true)], dense=chart[merge(false,false)]
    const ri=merge(true,false)
    const expected=Object.fromEntries(mergeFields.map((key,i)=>[key,values[i+fields.length]]))
    const actual={lookaheadIndex:ri<0?null:ri,sparseTime:sparse?.openTime??null,sparseClose:sparse?.close??null,
      denseTime:dense?.openTime??null,denseClose:dense?.close??null}
    const mergeChecks=time===capture.observedWhileOpen?openMerge:closedMerge
    mergeChecks.row(expected,actual,time)
  }
  const confirmedInput=input.filter(bar=>bar.openTime<=confirmedOpen)
  const readWidth=tag=>logs.filter(line=>line.startsWith(tag+'|')).map(line=>line.split('|').slice(1).map(decode))
  const percent=readWidth('PCT'), atr=readWidth('ATR')
  assert.deepEqual(percent.map(r=>r[0]),meta.map(r=>Number(r[2])))
  assert.deepEqual(atr.map(r=>r[0]),percent.map(r=>r[0]))
  assert.ok(percent.every(r=>r.length===fixture.percentInputs.length+1)&&atr.every(r=>r.length===2*fixture.atrLengths.length+1))
  const nativeATR=atr.find(r=>r[0]===confirmedOpen)
  const widths={
    percentInputs:fixture.percentInputs,percent,
    atrLengths:fixture.atrLengths,atr,
    confirmedATR:fixture.atrLengths.map((length,i)=>{
      const raw=transforms.confirmedAtr(confirmedInput,length)
      const localBox=transforms.atrBoxSize(confirmedInput,length,minTick)
      const expectedRaw=nativeATR[2*i+1], expectedBox=nativeATR[2*i+2]
      return {length,raw,expectedRaw,rawMatched:sameNumericValue(raw,expectedRaw),localBox,expectedBox,boxMatched:sameNumericValue(localBox,expectedBox)}
    }),
  }
  return {...proof,inputBars:input.length,prehistoryBars:earlier.length,brickRows:bricks.length,replayedBricks:chart.length,
    absentBrickIndices:absent,openBrickRows:openCount,closedBricks:closedBricks.report(),openBricks:openBricks.report(),
    closedMerge:closedMerge.report(),openMerge:openMerge.report(),projectionCloses,widths}
}

async function replayNativeRenkoModes(priorCaptures,transforms) {
  const text=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),fixtureHash)
  const fixture=JSON.parse(text)
  const captures=await Promise.all(fixture.captures.map(c=>replayCapture(c,fixture,priorCaptures,transforms)))
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,captures}
}

module.exports={replayNativeRenkoModes}
