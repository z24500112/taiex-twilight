const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('./pine-logs.cjs')
const {buildBinanceTape, fields} = require('./pine-binance-boundary-data.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')
const {compareLedger} = require('./pine-native-live-broker.cjs')

const fixtureName = 'pine-tv-btcusdt-fill-callback-v6-20261124.json'
const fixtureHash = '6e1654b4ad9435debdb575f666c5caa6b41d5d6a7533f17e6e28a1cdf1e5818c'
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
const tag = /^LTFILL6\|/
const state = ['observedAt','state','seq','action','orders','fills','callback','chartChanged','childrenChanged']
const account = ['position','average','open_trades','closed_trades','net','open_time','entry_time','exit_time',
  'entry_price','exit_price','quantity','profit','fees']
const keyed = (names, values)=>Object.fromEntries(names.map((name,i)=>[name,values[i]]))
const quoted = values=>values.split(',').map(value=>{
  if(value==='na')return null
  assert.match(value,/^-?\d+(?:\.\d+)?$/)
  return Number(value)
})

function parseRows(messages) {
  return messages.map(message=>{
    assert.match(message,tag)
    const [,meta,primary,two,three,broker] = message.split('|')
    const values = [meta,primary,two,three,broker].map(quoted)
    assert.deepEqual(values.map(part=>part.length),[state.length,fields.length,fields.length,fields.length,account.length])
    const value = {...keyed(state,values[0]),...keyed(account,values[4])}
    const bar = {...keyed(fields,values[1]),forming:!(value.state&2)}
    return {value,bar,children:{'2':values[2],'3':values[3]},values}
  })
}

function inputs(rows,fixture,tape) {
  const {chart,timeframes,windowStart} = fixture
  function requested(timeframe,tuple,clock){
    const matched=tape.lookup(timeframe,tuple,clock)
    assert.ok(matched.bar,'No matching public exchange print '+JSON.stringify({timeframe,tuple,clock,group:matched.group}))
    return matched
  }
  const snapshots=rows.map(({value,bar,children})=>{
    const primary=requested(chart.timeframe,fields.map(name=>bar[name]),value.observedAt)
    const chartBar={...primary.bar,forming:bar.forming}
    assert.deepEqual(chartBar,bar)
    const feeds=timeframes.map(timeframe=>{
      const candle=requested(timeframe,children[timeframe],value.observedAt)
      return {symbol:chart.symbol,timeframe,bars:[...tape.candlesBefore(timeframe,candle.bar.time),candle.bar],stamp:candle.stamp}
    })
    return {bar:chartBar,feeds,primary,reason:!value.chartChanged&&value.childrenChanged?'secondary':undefined,replayAt:value.observedAt}
  })
  const attach=snapshots[1]
  const initial=[...tape.candlesBefore(chart.timeframe,attach.bar.time),attach.bar]
  const updates=[]
  // The logging window starts after initial attachment. The first captured
  // primary update sees two unchanged child quotes, both independently traded
  // before the window opened. Populate those quotes while keeping the primary
  // snapshot from attachment. This setup run is outside the logged interval.
  const priorChildren=snapshots[2].feeds
  assert.ok(rows[2].value.chartChanged && !rows[2].value.childrenChanged)
  assert.ok(priorChildren.every(feed=>feed.stamp<windowStart))
  updates.push({bars:initial,feeds:priorChildren,reason:'secondary',replayAt:windowStart-1})
  let bars=initial
  for(const {bar,feeds,reason,replayAt} of snapshots.slice(2)){
    if(bars.at(-1).time===bar.time){
      assert.ok(bars.at(-1).forming)
      bars=[...bars.slice(0,-1),bar]
    }else{
      assert.equal(bars.at(-1).forming,false)
      assert.equal(bars.at(-1).closeTime,bar.time)
      bars=[...bars,bar]
    }
    updates.push({bars,feeds,reason,replayAt})
  }
  return {initial,initialFeeds:attach.feeds,updates,snapshots,verifiedInputFields:snapshots.length*fields.length*(1+timeframes.length)}
}

function fillPrices(rows,snapshots,marketTrades,fixture) {
  const {mintick}=fixture.chart
  const atTick=price=>Math.round(price/mintick)
  return rows.flatMap(({value,bar},i)=>{
    if(!value.callback)return []
    const previous=rows[i-1].bar
    assert.equal(value.fills,rows[i-1].value.fills+1)
    assert.equal(value.chartChanged,1)
    assert.equal(bar.time,previous.time)
    const higher=bar.high>previous.high,lower=bar.low<previous.low
    const priceFrom=higher===lower?'close':higher?'high':'low'
    const side=value.position!==0?1:-1
    const nativeTick=atTick(side>0?value.average:value.exit_price)-side*fixture.slippage
    const expectedTick=atTick(bar[priceFrom])
    const prior=snapshots[i-1].primary.lastTrade, latest=snapshots[i].primary.lastTrade
    assert.ok(prior<latest)
    const trades=marketTrades.rows.filter(([,at,price,,first,last])=>
      at<=value.observedAt && first<=latest && last>prior && atTick(Number(price))===nativeTick)
    assert.ok(trades.length,'Fill price is absent in the original exchange interval')
    return [{seq:value.seq,at:value.observedAt,priceFrom,multipleExtremes:higher&&lower,chartClose:bar.close,
      nativeTick,expectedTick,closeTick:atTick(bar.close),prior,latest,trades:trades.map(([id])=>id)}]
  })
}

function compare(result,actual,expected,where) {
  result.compared++
  if(sameNumericValue(actual,expected))return
  result.differences++
  result.first??={where,expected,actual:actual??null,present:actual!==undefined}
}

async function pinned(ref,normalize=false) {
  const raw=await readFile(path.join(replayInputs,ref.file))
  const data=normalize?raw.toString('utf8').replaceAll('\r\n','\n'):raw
  assert.equal(sha(data),ref.sha256,ref.file)
  return data.toString('utf8')
}

async function replayNativeFillCallback(page) {
  const fixture=JSON.parse(await pinned({file:fixtureName,sha256:fixtureHash},true))
  const [source,csv,marketData]=await Promise.all([
    pinned(fixture.program,true),pinned(fixture.live),pinned(fixture.inputs).then(JSON.parse),
  ])
  const rows=parseRows(messagesFromCSV(csv))
  assert.equal(rows.length,fixture.live.rows)
  assert.ok(rows.every((row,i)=>row.value.seq===i))
  assert.equal(rows.filter(row=>row.value.state&4).length,fixture.live.realtimeRows)
  assert.ok(rows.slice(2).every(row=>row.value.state&4 && fixture.windowStart<=row.value.observedAt && row.value.observedAt<=fixture.windowEnd))
  assert.equal(marketData.candles.rows.length,fixture.inputs.minutes)
  assert.equal(marketData.trades.rows.length,fixture.inputs.aggregates)
  assert.equal(marketData.fills.length,fixture.inputs.expandedGroups)
  assert.equal(marketData.fills.reduce((n,g)=>n+g.rows.length,0),fixture.inputs.individualFills)
  const tape=buildBinanceTape(marketData.candles,marketData.trades,marketData.fills)
  const {initial,initialFeeds,updates,snapshots,verifiedInputFields}=inputs(rows,fixture,tape)
  const {chart}=fixture
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',symbolInfo:{...chart,tickerid:chart.symbol,
    ticker:'BTCUSDT',prefix:'BINANCE',type:'crypto',basecurrency:'BTC',pointvalue:1}}
  const fills=fillPrices(rows,snapshots,marketData.trades,fixture)
  const run=await executeChart(page,source,initial,market,true,['position'],initialFeeds,[],
    'live',{},updates,{logs:true,frames:true,replayStartAt:rows[0].value.observedAt})
  const actual=parseRows(pineMessages(run.logs,tag))
  const logs={compared:0,differences:0}, plot={compared:0,differences:0}
  const groups=[state,fields,fields,fields,account]
  for(const [i,row] of rows.entries()){
    for(const [g,values] of row.values.entries())for(const [column,value] of values.entries()){
      if(i<2&&g===0&&column===0)continue // replay uses one load time for the two initialization rows
      compare(logs,actual[i]?.values[g][column],value,[i,g,groups[g][column]])
    }
    if(i<2)continue
    const point=run.frames[i]?.[0]?.find(p=>p.time===row.bar.time)
    compare(plot,point?.value,row.value.position,[i,'position'])
  }
  const ledger=compareLedger(run,rows)
  const nativePriceDiffersFromClose=fills.filter(fill=>fill.nativeTick!==fill.closeTick)
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,version:fixture.version,chart,
    windowStart:fixture.windowStart,windowEnd:fixture.windowEnd,program:fixture.program,live:fixture.live,inputs:fixture.inputs,
    status:run.status,message:run.message,verifiedInputFields,logs:{...logs,expected:rows.length,observed:actual.length},
    plot,ledger,orderFills:fills.length,frames:run.frames.length,expectedFrames:updates.length+1,
    closePriceDifferences:nativePriceDiffersFromClose,extremePriceDifferences:fills.filter(fill=>fill.expectedTick!==fill.nativeTick),
    comparisons:logs.compared+plot.compared+ledger.compared,differences:logs.differences+plot.differences+ledger.differences}
}

function fillCallbackSucceeded(report) {
  return report.status==='model' && report.differences===0 && report.logs.expected===report.logs.observed &&
    report.frames===report.expectedFrames && report.extremePriceDifferences.length===0
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!dist||!output)throw Error('Pass the preview build and report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeFillCallback(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    const {status,message,comparisons,differences,logs,plot,ledger,orderFills,closePriceDifferences,extremePriceDifferences}=report
    console.log(JSON.stringify({status,message,comparisons,differences,logs,plot,ledger,orderFills,closePriceDifferences,extremePriceDifferences}))
    if(!fillCallbackSucceeded(report))process.exitCode=1
  })
}

module.exports={replayNativeFillCallback,fillCallbackSucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
