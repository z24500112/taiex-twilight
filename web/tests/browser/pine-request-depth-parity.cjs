// Replay the independent v5 calc_bars_count reference at its saved tick time.
const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameValue}=require('./pine-logs.cjs')
const {executeChart,withPineBrowser,replayInputs}=require('./pine-test-browser.cjs')
const {aggregate,hash,inputHashes,market,pinned,symbol}=require('./pine-security-parity.cjs')

const base='v5/parity/harness_security_cbc'
const minute=60_000
function parse(log) {
  const columns=log.find(line=>line.startsWith('OPSCHEAD|'))?.slice(9).split(',')??[]
  const rows=new Map(), firstRows=new Map()
  for(const line of log){
    if(!line.startsWith('OPSC|'))continue
    const values=line.slice(5).split(',')
    const index=Number(values[0])
    if(!rows.has(index))firstRows.set(index,values)
    rows.set(index,values)
  }
  return {columns,rows,firstRows,summary:log.filter(line=>line.startsWith('OPSCSUM|')).at(-1)}
}

function candles(csv) {
  return csv.trim().split('\n').slice(1).map(line=>{
    const [time,open,high,low,close,volume]=line.split(',').map(Number)
    return {time,open,high,low,close,volume,closeTime:time+minute}
  })
}

async function main(){
  const [dir,inputs,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass conformance, market data, preview and report paths.')
  const script=base+'.pine', reference=base+'.BTCUSDT.5.csv'
  const source_sha256='5a6a52a91e11ec6daf3290bb1aed29a44cab565a83feb84abdd195e9df2c4ec8'
  const reference_sha256='1e3544a919e092966a46163df0dd556cfcd9621db2bcb7d01c5725df821d33ff'
  const [code,csv,raw,tape,warmup]=await Promise.all([
    pinned(path.join(dir,script),source_sha256),pinned(path.join(dir,reference),reference_sha256),
    pinned(path.join(inputs,'minutes.csv'),inputHashes.minuteCandles),
    pinned(path.join(inputs,'last-hour-trades.csv'),inputHashes.aggregateTrades),
    readFile(path.join(replayInputs,'pine-binance-btcusdt-oct19-warmup.csv'),'utf8'),
  ])
  const ref=parse(messagesFromCSV(csv))
  const terminal=[...ref.rows.values()].at(-1),liveTime=Number(terminal[1])
  const lastRow=csv.trimEnd().split('\n').filter(line=>line.includes('"OPSC|')).at(-1)
  const snapshot=Date.parse(lastRow.slice(0,lastRow.indexOf(',')))
  const historical=candles(raw).filter(bar=>bar.time<liveTime)
  const prior=candles(warmup.replaceAll('\r\n','\n')).filter(bar=>bar.time<historical[0].time)
  assert.equal(prior.length,60)
  assert.ok(prior.concat(historical).every((bar,i)=>bar.time===prior[0].time+i*minute))
  const trades=[]
  for(const line of tape.trimEnd().split('\n').slice(1)){
    const [micros,price,volume]=line.split(',').map(Number)
    const time=Math.floor(micros/1000)
    if(time<liveTime)continue
    if(time>snapshot)break
    trades.push({time,open:price,high:price,low:price,close:price,volume})
  }
  function snapshotAt(tape){
    const partial=aggregate(tape,1)
    assert.equal(partial.length,1)
    partial[0].forming=true
    const lower=historical.concat(partial)
    const bars=aggregate(lower,5), hourly=aggregate(prior.concat(lower),60)
    const feeds=[['1',lower],['5',bars],['60',hourly]].map(([timeframe,bars])=>({symbol,timeframe,bars}))
    return {bars,feeds,minuteBars:lower.length,hourBars:hourly.length}
  }
  assert.ok(trades.length>1)
  // The first log has the exchange bar's opening timestamp; the first
  // trade in that minute supplies the still-forming input without inventing OHLCV.
  const initial=snapshotAt(trades.slice(0,1)), updated=snapshotAt(trades)
  assert.equal(updated.bars.length,5464)
  // Only the last preceding hour is in the independent price inputs. Compare
  // hourly indices and cumulative ones relative to their observed origins.
  // A missing value at the origin must still fail as a missing observation.
  const origin=Number(ref.rows.get(0)[4])
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const run=await executeChart(page,code,initial.bars,market,false,[],initial.feeds,[],'live',{},[updated],{logs:true})
    const pattern=/^OPSC(?:HEAD|SUM)?\|/
    const log=pineMessages(run.logs,pattern),modelBoundaries=run.logFrames
    const actual=parse(log),checks={}
    const initialModel=parse(pineMessages(run.logs.slice(0,modelBoundaries[0]),pattern))
    assert.equal(modelBoundaries.length,2)
    for(const [index,column] of ref.columns.entries()){
      const check=checks[column]={compared:0,differences:0}
      const observedIndex=actual.columns.indexOf(column)
      const lastBar=updated.bars.length-1
      const samples=[...ref.rows,[lastBar,ref.firstRows.get(lastBar)]]
      for(const [i,[bar,values]] of samples.entries()){
        const expected=/^h_/.test(column)?String(Number(values[index])-origin):values[index]
        const got=(i===ref.rows.size?initialModel.rows:actual.rows).get(bar)?.[observedIndex]
        check.compared++
        if(sameValue(got,expected))continue
        check.differences++
        check.first??={bar,expected,actual:got??null}
      }
    }
    const fields=Object.values(checks)
    const capture={version:5,script,reference,source_sha256,reference_sha256,status:run.status,message:run.message,
      bars:ref.rows.size+1,loggedBars:[...ref.rows.keys()].filter(index=>actual.rows.has(index)).length+
        Number(initialModel.rows.has(updated.bars.length-1)),
      liveModels:modelBoundaries.length,headerExact:ref.columns.join(',')===actual.columns.join(','),
      summaryExact:ref.summary===actual.summary,summary:actual.summary,checks}
    const report={runtime_sha256,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      mainBars:updated.bars.length,minuteBars:updated.minuteBars,hourBars:updated.hourBars,referenceHourlyOffset:origin,
      snapshot,minuteInputs:inputHashes,precedingHourSha256:hash(warmup.replaceAll('\r\n','\n')),captures:[capture],
      comparisons:fields.reduce((n,f)=>n+f.compared,0),differences:fields.reduce((n,f)=>n+f.differences,0)}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log({status:run.status,bars:actual.rows.size,summary:actual.summary,differences:report.differences,
      first:Object.entries(checks).filter(([,c])=>c.first).map(([name,c])=>[name,c.differences,c.first])})
    if(run.status!=='model'||!capture.summaryExact||!capture.headerExact||report.differences)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
