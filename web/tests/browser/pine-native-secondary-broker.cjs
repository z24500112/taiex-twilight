const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {buildBinanceTape,fields}=require('./pine-binance-boundary-data.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')
const {compareLedger}=require('./pine-native-live-broker.cjs')

const tag=/^LTFBROKER6\|/
const fixtureName='pine-tv-btcusdt-secondary-broker-v6-20261124.json'
const fixtureHash='be9d0b8bc3bf05b17b207170a37f5169169d3a1d36dddb2385ef693d57f8e7f6'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const fieldsOf=bar=>fields.map(name=>bar[name])
const header=['observedAt','state','seq','action','orders','flatChart','childNew']
const account=['position','average','open_trades','closed_trades','net','open_time','entry_time','exit_time',
  'entry_price','exit_price','quantity','profit','fees']
const monetary=['average','net','entry_price','exit_price','profit','fees']
const record=(keys,data)=>Object.fromEntries(keys.map((key,i)=>[key,data[i]]))

function numbers(text,count) {
  const values=text.split(',').map(cell=>{
    if(cell==='na')return null
    assert.match(cell,/^-?\d+(?:\.\d+)?$/)
    return Number(cell)
  })
  assert.equal(values.length,count)
  return values
}

function parseRows(messages) {
  return messages.map(line=>{
    assert.match(line,tag)
    const [,meta,primary,two,three,broker]=line.split('|')
    const state=numbers(meta,header.length), chart=numbers(primary,fields.length)
    const children={'2':numbers(two,fields.length),'3':numbers(three,fields.length)}
    const bar={...record(fields,chart),forming:!(state[1]&2)}
    return {value:{...record(header,state),...record(account,numbers(broker,account.length))},bar,children}
  })
}

function summarizeOrders(rows) {
  const submissions=[], fills=[]
  for(const [index,row] of rows.entries()){
    const v=row.value, previous=rows[index-1]?.value
    const context=v.flatChart?(v.childNew?'onlySecondary':'sameValues'):'primaryChanged'
    if(v.action)submissions.push({index,seq:v.seq,action:v.action,context,observedAt:v.observedAt})
    if(v.position===previous?.position || (!previous && v.position===0))continue
    const last=submissions.findLast(event=>event.index<index)
    assert.ok(last)
    const entering=v.position!==0
    const waiting=rows.slice(last.index+1,index).filter(tick=>tick.value.flatChart&&tick.value.childNew).length
    fills.push({index,seq:v.seq,entering,context,observedAt:v.observedAt,submitted:last.index,waiting,
      price:entering?v.average:v.exit_price})
  }
  return {submissions,fills}
}

function createLiveInputs(watched,fixture,tape) {
  const {chart,timeframes}=fixture
  const initial=tape.candlesBefore(chart.timeframe,fixture.begin)
  const tradeIds=[]
  let bars=initial
  const updates=watched.map((row,i)=>{
    const at=row.value.observedAt
    function matched(tf,tuple){
      const market=tape.lookup(tf,tuple,at)
      assert.ok(market.bar,'Unmatched Binance input '+JSON.stringify({i,tf,at,tuple,group:market.group}))
      return market
    }
    const primary=matched(chart.timeframe,fieldsOf(row.bar))
    const last={...primary.bar,forming:row.bar.forming}
    tradeIds.push(primary.lastTrade)
    assert.deepEqual(last,row.bar)
    const previous=bars.at(-1)
    if(previous.time===last.time)bars=[...bars.slice(0,-1),last]
    else{
      assert.equal(previous.closeTime,last.time)
      assert.equal(previous.forming,false)
      bars=[...bars,last]
    }
    const feeds=timeframes.map(timeframe=>{
      const candle=matched(timeframe,row.children[timeframe]).bar
      return {symbol:chart.symbol,timeframe,bars:[...tape.candlesBefore(timeframe,candle.time),candle]}
    })
    const reason=row.value.flatChart && row.value.childNew?'secondary':undefined
    return {bars,feeds,reason}
  })
  return {initial,updates,tradeIds,verifiedInputFields:updates.length*fields.length*(1+timeframes.length)}
}

function groupUpdates(rows,updates) {
  const batches=[]
  for(let i=0;i<rows.length;i++){
    const current=rows[i].value,next=rows[i+1]?.value
    if(current.state===6 && next?.state===5 && current.observedAt===next.observedAt &&
        JSON.stringify(updates[i].feeds)===JSON.stringify(updates[i+1].feeds)){
      batches.push({update:updates[++i],logs:2})
    }else batches.push({update:updates[i],logs:1})
  }
  return batches
}

function metric(){return {compared:0,differences:0}}

function compare(check,actual,expected,where) {
  check.compared++
  if(sameNumericValue(actual,expected))return
  check.differences++
  check.first??={where,expected,actual:actual??null,present:actual!==undefined}
}

function compareRows(expected,observed,positions,frames) {
  const result={flags:metric(),chart:metric(),requested:metric(),orderState:metric(),amounts:metric(),plot:metric()}
  for(const [i,row] of expected.entries()){
    const other=observed[i]
    for(const name of header.slice(1))compare(result.flags,other?.value[name],row.value[name],[i,name])
    for(const name of fields)compare(result.chart,other?.bar[name],row.bar[name],[i,name])
    for(const [tf,child] of Object.entries(row.children)){
      for(const [k,value] of child.entries())compare(result.requested,other?.children[tf][k],value,[i,tf,fields[k]])
    }
    for(const name of account){
      const check=monetary.includes(name)?result.amounts:result.orderState
      compare(check,other?.value[name],row.value[name],[i,name])
    }
    if(positions){
      // A batch with the close and the next open has one model. Both rows
      // are checked in Pine Logs, and the plot is compared once per model.
      if(frames[i]===frames[i+1])continue
      const point=positions[frames[i]]?.[0]?.find(p=>p.time===row.bar.time)
      compare(result.plot,point?.value,row.value.position,[i,'position'])
    }
  }
  return result
}

function priceAtTick(price,steps,tick) {
  return Number(((Math.round(price/tick)+steps)*tick).toPrecision(14))
}

function fillPriceEvidence(fills,rows,ids,exchange,{chart,slippage}) {
  const tick=chart.mintick
  return fills.flatMap(event=>{
    const {index,entering,price,observedAt}=event
    const chartClose=rows[index].bar.close
    const side=entering?1:-1
    if(sameNumericValue(priceAtTick(chartClose,side*slippage,tick),price))return []
    const exchangePrice=priceAtTick(price,-side*slippage,tick)
    const priorTrade=ids[index-1],lastTrade=ids[index]
    assert.ok(Number.isSafeInteger(priorTrade) && Number.isSafeInteger(lastTrade) && priorTrade<lastTrade)
    const witnesses=exchange.trades.rows.filter(([,stamp,p,,first,last])=>
      stamp<=observedAt && first<=lastTrade && last>priorTrade && Number(p)===exchangePrice)
    assert.ok(witnesses.length,'Recorded fill price absent from the matched Binance trade interval')
    return [{index,entering,chartClose,exchangePrice,nativeFill:price,priorTrade,lastTrade,
      witnesses:witnesses.map(([id,time,p,,first,last])=>({id,time,price:Number(p),first,last}))}]
  })
}

function referenceAmounts(rows,fills,priceFor,{commissionPercent,qty}) {
  const rate=commissionPercent/100, amount=(price)=>price*qty*rate
  const expected={average:null,net:0,entry_price:null,exit_price:null,profit:0,fees:0}
  let realized=0,entry
  const events=new Map(fills.map(fill=>[fill.index,fill]))
  return rows.map((row,index)=>{
    const fill=events.get(index)
    if(fill){
      const price=priceFor(fill,row)
      if(fill.entering){
        entry=price
        expected.average=entry
        expected.net=realized-amount(entry)
      }else{
        assert.ok(Number.isFinite(entry))
        expected.entry_price=entry
        expected.exit_price=price
        expected.fees=amount(entry)+amount(price)
        expected.profit=(price-entry)*qty-expected.fees
        realized+=expected.profit
        expected.net=realized
        expected.average=null
      }
    }
    return {...row,value:{...row.value,...expected}}
  })
}

function amountChecks(expected,actual) {
  const result=metric()
  for(const [i,row] of expected.entries()){
    for(const field of monetary)compare(result,actual[i]?.value[field],row.value[field],[i,field])
  }
  return result
}

function executionMarket(chart) {
  const [prefix,ticker]=chart.symbol.split(':')
  return {symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',symbolInfo:{...chart,
    tickerid:chart.symbol,ticker,prefix,type:'crypto',basecurrency:'BTC',pointvalue:1}}
}

async function replay(page,fixture,live,history,exchange) {
  const source=sourceOf(fixture.program),market=executionMarket(fixture.chart)
  const tape=buildBinanceTape(exchange.candles,exchange.trades,exchange.fills)
  const watched=live.filter(row=>row.value.state&4)
  assert.ok(watched.length)
  const {initial,updates,tradeIds,verifiedInputFields}=createLiveInputs(watched,fixture,tape)
  const batches=groupUpdates(watched,updates)
  // This opening reports that neither requested snapshot changed. Confirm
  // the preceding Binance candle with those same snapshots before opening.
  const primed=Number(watched[0].value.childNew===0)
  const start=primed?[...initial.slice(0,-1),{...initial.at(-1),forming:true}]:initial
  const sequence=batches.map(batch=>batch.update)
  if(primed)sequence.unshift({bars:initial,feeds:updates[0].feeds})
  const run=await executeChart(page,source,start,market,true,['position'],updates[0].feeds,[],
    'live',{},sequence,{logs:true,frames:true})
  const parsed=logs=>parseRows(pineMessages(logs,tag))
  const logFrames=run.logFrames, modelIndices=[]
  const observed=batches.flatMap(({logs},i)=>{
    modelIndices.push(...Array(logs).fill(i+1+primed))
    const from=logFrames[i+primed],to=logFrames[i+1+primed]
    return to-from===logs?parsed(run.logs.slice(from,to)):Array(logs).fill(undefined)
  })
  const orders=summarizeOrders(watched)
  const liveReport={status:run.status,message:run.message,rows:watched.length,logged:observed.filter(Boolean).length,
    models:run.frames.length,batches:batches.length,primed,verifiedInputFields,orders,
    secondaryUpdates:watched.filter(row=>row.value.flatChart&&row.value.childNew).length,
    checks:compareRows(watched,observed,run.frames,modelIndices)}
  liveReport.ledger=compareLedger(run,watched)
  liveReport.tradePriceDifferences=fillPriceEvidence(orders.fills,watched,tradeIds,exchange,fixture)
  const native=referenceAmounts(watched,orders.fills,fill=>fill.price,fixture)
  const snapshots=referenceAmounts(watched,orders.fills,(fill,{bar})=>{
    const prior=watched[fill.index-1].bar
    assert.ok(prior.time===bar.time&&bar.forming)
    const higher=bar.high>prior.high,lower=bar.low<prior.low
    assert.ok(!(higher&&lower),'Both extremes need their own reference captures')
    const price=higher?bar.high:lower?bar.low:bar.close
    return priceAtTick(price,fill.entering?fixture.slippage:-fixture.slippage,fixture.chart.mintick)
  },fixture)
  liveReport.nativePriceAmounts=amountChecks(native,watched)
  liveReport.marketSnapshotAmounts=amountChecks(snapshots,observed)
  liveReport.marketSnapshotLedger=compareLedger(run,snapshots)

  const bars=tape.candlesBefore(fixture.chart.timeframe,fixture.end)
  for(const row of history){
    assert.deepEqual(bars.find(bar=>bar.time===row.bar.time),row.bar)
    for(const [tf,tuple] of Object.entries(row.children)){
      assert.deepEqual(fieldsOf(tape.closedBar(tuple[0],tf)),tuple)
    }
  }
  const following=updates.at(-1).bars.at(-1)
  assert.equal(following.time,fixture.end)
  const feeds=fixture.timeframes.map(timeframe=>({symbol:fixture.chart.symbol,timeframe,
    bars:tape.candlesBefore(timeframe,fixture.end)}))
  const reloaded=await executeChart(page,source,[...bars,following],market,true,[],feeds,[],'live',{},[],{logs:true})
  const after=parsed(reloaded.logs)
  return {live:liveReport,reload:{status:reloaded.status,message:reloaded.message,rows:history.length,logged:after.length,
    verifiedInputFields:history.length*fields.length*(1+fixture.timeframes.length),
    checks:compareRows(history,after),ledger:compareLedger(reloaded,history)}}
}

async function pinned(ref) {
  const bytes=await readFile(path.join(replayInputs,ref.file))
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes.toString('utf8')
}

async function replayNativeSecondaryBroker(page) {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash,fixtureName)
  const fixture=JSON.parse(raw)
  const parse=text=>parseRows(messagesFromCSV(text))
  const [live,history,exchange]=await Promise.all([
    pinned(fixture.live).then(parse),pinned(fixture.reload).then(parse),pinned(fixture.inputs).then(JSON.parse),
  ])
  assert.equal(live.length,fixture.live.rows)
  assert.equal(live.filter(row=>row.value.state&4).length,fixture.live.realtimeRows)
  assert.equal(history.length,fixture.reload.rows)
  assert.ok(history.every(row=>!(row.value.state&4) && row.value.state&2))
  assert.equal(exchange.candles.rows.length,fixture.inputs.minutes)
  assert.equal(exchange.trades.rows.length,fixture.inputs.aggregates)
  assert.equal(exchange.fills.length,fixture.inputs.expandedGroups)
  assert.equal(exchange.fills.reduce((n,g)=>n+g.rows.length,0),fixture.inputs.individualFills)
  const runs=await replay(page,fixture,live,history,exchange)
  const checks=Object.values(runs).flatMap(run=>[...Object.values(run.checks),run.ledger])
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,version:fixture.version,source:fixture.source,
    chart:fixture.chart,source_sha256:fixture.program.source_sha256,inputs:fixture.inputs,
    captures:{live:fixture.live,reload:fixture.reload},comparisons:checks.reduce((n,c)=>n+c.compared,0),
    differences:checks.reduce((n,c)=>n+c.differences,0),...runs}
}

function secondaryBrokerReplaySucceeded(report) {
  const {live,reload}=report
  return report.differences===0 && live.status==='model' && reload.status==='model' &&
    live.logged===live.rows && reload.logged===reload.rows &&
    live.nativePriceAmounts.differences===0 && live.marketSnapshotAmounts.differences===0 &&
    live.marketSnapshotLedger.differences===0
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!dist||!output)throw Error('Pass the preview build and the report output path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeSecondaryBroker(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    const {live,reload}=report
    console.log(JSON.stringify({comparisons:report.comparisons,differences:report.differences,
      live:live.logged,reloaded:reload.logged,fills:live.orders.fills.length,differentFillPrices:live.tradePriceDifferences.length,
      secondaryUpdates:live.secondaryUpdates,matchedOrderState:live.checks.orderState}))
    if(!secondaryBrokerReplaySucceeded(report))process.exitCode=1
  })
}

module.exports={replayNativeSecondaryBroker,secondaryBrokerReplaySucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
