const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {row,sourceOf}=require('./pine-native-company-events.cjs')

const name='pine-tv-btcusdt-intrabar-live-20261123.json'
const sha256='b9cf28de14f2a920c86f0dd5291bea0910c4c13fbdc8de4372309afe6b117885'
const inputName='pine-binance-intrabar-live-20261123.json'
const inputHash='fbd058aa560fc35d06dc8b4e2234cd2ba7e98599da3d854f430d273a34b9c1a4'
const fields=['time','closeTime','open','high','low','close','volume']
const minute=60_000, units=value=>Math.round(Number(value)*100_000_000)

async function pinnedFixture(file,hash) {
  const raw=(await readFile(path.join(replayInputs,file),'utf8')).replaceAll('\r\n','\n')
  assert.equal(createHash('sha256').update(raw).digest('hex'),hash,file)
  return JSON.parse(raw)
}

function cells(value) {
  const parsed=value.split(',').map(x=>x==='na'||x==='NaN'?null:Number(x))
  assert.ok(parsed.every(x=>x===null||Number.isFinite(x)))
  return parsed
}

function panelMessage(text) {
  const line=/^\[([^\]]+)\]: (.+)$/.exec(text)
  assert.ok(line && Number.isFinite(Date.parse(line[1])),text)
  return line[2]
}

function parseIntrabarLog(line,timeframes,variants,expectedTag) {
  const [tag,stamp,chart,...values]=line.split('|')
  assert.equal(tag,expectedTag)
  const [observedAt,flags,seq]=cells(stamp)
  const bar=row(chart.split(','),[]).bar
  const width=variants.length+1
  assert.equal(values.length,width*timeframes.length)
  const outputs=Object.fromEntries(timeframes.map((tf,index)=>{
    const base=index*width
    const scalar=values.slice(base,base+variants.length).map(cells)
    const list=values[base+variants.length]
    const intrabars=list?list.split(';').map(cells):[]
    assert.ok([...scalar,...intrabars].every(block=>block.length===fields.length))
    return [tf,{scalar,intrabars}]
  }))
  return {observedAt,flags,seq,bar:{...bar,forming:!(flags&2)},outputs}
}

function compare(check,wanted,actual,where) {
  check.compared++
  if(sameNumericValue(actual,wanted))return
  check.differences++
  check.first??={where,wanted,actual:actual??null,present:actual!==undefined}
}

function compareIntrabarLogs(native,observed,timeframes,variants) {
  const metric=()=>({compared:0,differences:0})
  const checks={main:metric(),...Object.fromEntries(timeframes.map(tf=>[tf,{scalar:metric(),array:metric()}]))}
  for(const [i,want] of native.entries()){
    const got=observed[i],index=want.seq??i
    compare(checks.main,want.flags,got?.flags,[index,'flags'])
    for(const field of fields)compare(checks.main,want.bar[field],got?.bar[field],[index,field])
    for(const tf of timeframes){
      const expected=want.outputs[tf],actual=got?.outputs[tf]
      for(const [j,variant] of variants.entries())for(const [k,field] of fields.entries()){
        compare(checks[tf].scalar,expected.scalar[j][k],actual?.scalar[j]?.[k],[index,variant,field])
      }
      compare(checks[tf].array,expected.intrabars.length,actual?.intrabars.length,[index,'length'])
      for(const [j,child] of expected.intrabars.entries())for(const [k,field] of fields.entries()){
        compare(checks[tf].array,child[k],actual?.intrabars[j]?.[k],[index,j,field])
      }
    }
  }
  const metrics=[checks.main,...timeframes.flatMap(tf=>Object.values(checks[tf]))]
  return {checks,comparisons:metrics.reduce((n,c)=>n+c.compared,0),differences:metrics.reduce((n,c)=>n+c.differences,0)}
}

function binanceSnapshots(input) {
  const {startTime,endTime,klines,aggregate,fills,snapshots}=input
  const wanted=new Set(snapshots.flatMap(s=>[s.chart,...Object.values(s.lower)]))
  const quotes=new Map()
  const open=Number(aggregate.rows[0].p)
  let high=-Infinity,low=Infinity,volume=0
  function accumulate(id,price,quantity,time) {
    high=Math.max(high,price)
    low=Math.min(low,price)
    volume+=units(quantity)
    if(wanted.has(id))quotes.set(id,{time,minute:{time:startTime,closeTime:startTime+minute,
      open,high,low,close:price,volume:volume/100_000_000}})
  }
  const detail=fills.rows
  assert.equal(detail.length,3)
  for(const [i,trade] of aggregate.rows.entries()){
    const previous=aggregate.rows[i-1]
    assert.ok(startTime<=trade.T && trade.T<=endTime)
    if(previous){
      assert.equal(trade.a,previous.a+1)
      assert.equal(trade.f,previous.l+1)
      assert.ok(trade.T>=previous.T)
    }
    if(trade.f===detail[0].id){
      // TradingView observed one fill inside this aggregate. Expand it using
      // the exchange's actual individual trades instead of interpolating.
      assert.equal(trade.l,detail.at(-1).id)
      assert.equal(units(trade.q),detail.reduce((n,fill)=>n+units(fill.qty),0))
      for(const [j,fill] of detail.entries()){
        assert.equal(fill.id,trade.f+j)
        assert.equal(fill.time,trade.T)
        assert.equal(fill.price,trade.p)
        accumulate(fill.id,Number(fill.price),fill.qty,fill.time)
      }
    }else accumulate(trade.l,Number(trade.p),trade.q,trade.T)
  }
  assert.equal(quotes.size,wanted.size)
  const closed=klines.rows.map(([time,open,high,low,close,volume,end],i)=>{
    assert.equal(time,startTime-(klines.rows.length-i)*minute)
    assert.equal(end+1,time+minute)
    return {time,closeTime:end+1,open:Number(open),high:Number(high),low:Number(low),close:Number(close),volume:Number(volume)}
  })
  return {closed,quotes}
}

function aggregateBar(minutes,timeframe,stamp,forming) {
  const duration=minute*Number(timeframe)
  const time=Math.floor(stamp/duration)*duration,closeTime=time+duration
  const selected=minutes.filter(b=>time<=b.time && b.closeTime<=closeTime)
  assert.equal(selected[0]?.time,time)
  return {time,closeTime,forming,open:selected[0].open,high:Math.max(...selected.map(b=>b.high)),
    low:Math.min(...selected.map(b=>b.low)),close:selected.at(-1).close,
    volume:selected.reduce((sum,b)=>sum+units(b.volume),0)/100_000_000}
}

async function replayNativeLiveIntrabars(page) {
  const [fixture,input]=await Promise.all([pinnedFixture(name,sha256),pinnedFixture(inputName,inputHash)])
  const {chart,timeframes,variants}=fixture
  const [prefix,ticker]=chart.symbol.split(':')
  assert.equal(input.symbol,ticker)
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',
    symbolInfo:{...chart,tickerid:chart.symbol,ticker,prefix,type:'crypto',pointvalue:1}}
  const parse=line=>parseIntrabarLog(line,timeframes,variants,'LTFSTREAM6')
  const native=fixture.lines.map(text=>parse(panelMessage(text)))
  const earlier=panelMessage(fixture.precedingObservedLog)
  assert.match(earlier,/^EDGE6\|/)
  const earlierChart=row(earlier.split('|')[1].split(','),[]).bar
  const {closed,quotes}=binanceSnapshots(input)
  const prior=aggregateBar(closed,chart.timeframe,closed[0].time,false)
  assert.deepEqual(prior,{...earlierChart,forming:false})
  assert.equal(native.length,4)
  assert.ok(native.every((r,i)=>r.flags===4&&r.seq===i+4&&r.bar.time===prior.closeTime&&
    r.observedAt>=r.bar.time&&r.observedAt<r.bar.closeTime&&(!i||r.observedAt>native[i-1].observedAt)))

  assert.equal(input.snapshots.length,native.length)
  const schedule=native.map((entry,i)=>{
    const snapshot=input.snapshots[i]
    assert.equal(snapshot.seq,entry.seq)
    const candle=(frame,id)=>{
      const quote=quotes.get(id)
      assert.ok(quote.time<=entry.observedAt)
      const bar=aggregateBar([...closed,quote.minute],frame,quote.time,true)
      assert.ok(entry.observedAt<bar.closeTime)
      return bar
    }
    const chartBar=candle(chart.timeframe,snapshot.chart)
    assert.deepEqual(chartBar,entry.bar)
    const feeds=timeframes.map(timeframe=>{
      const bar=candle(timeframe,snapshot.lower[timeframe])
      assert.deepEqual(fields.map(k=>bar[k]),entry.outputs[timeframe].scalar[0])
      return {symbol:chart.symbol,timeframe,bars:[bar]}
    })
    return {bars:[prior,chartBar],feeds}
  })
  // The recorded rows are already in the middle of a bar. Load the current
  // quote first, then deliver each visible update through the live chart path.
  const initial=schedule[0]
  const run=await executeChart(page,sourceOf(fixture.program),initial.bars,market,false,[],initial.feeds,[],
    'live',{},schedule,{logs:true,reads:true})
  const observed=pineMessages(run.logs,/^LTFSTREAM6\|/).map(parse).filter(r=>r.flags&4)
  return {fixture:'testdata/'+name,fixture_sha256:sha256,source:fixture.source,source_sha256:fixture.program.source_sha256,
    chart,version:6,captured:native.length,logged:observed.length,first:native[0].observedAt,last:native.at(-1).observedAt,
    inputs:{fixture:'testdata/'+inputName,sha256:inputHash,aggregateTrades:input.aggregate.rows.length,
      individualFills:input.fills.rows.length,minuteBars:closed.length,
      fields:(1+schedule.length*(1+timeframes.length))*fields.length},
    status:run.status,message:run.message,reads:run.reads,...compareIntrabarLogs(native,observed,timeframes,variants)}
}

function liveIntrabarSucceeded(result) {
  return result.status==='model'&&result.logged===result.captured&&result.differences===0
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeLiveIntrabars(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    console.log(JSON.stringify(result))
    if(!liveIntrabarSucceeded(result))process.exitCode=1
  })
}

module.exports={replayNativeLiveIntrabars,liveIntrabarSucceeded,parseIntrabarLog,compareIntrabarLogs}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
