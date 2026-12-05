const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('./pine-logs.cjs')
const {executeChart, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')
const {fields, minute} = require('./pine-binance-boundary-data.cjs')
const {compareLedger} = require('./pine-native-live-broker.cjs')

const fixtureName = 'pine-tv-btcusdt-conditional-orders-20261124.json'
const fixtureHash = '41add33dd379757adf106c22246431b4e3f761adda8546b667f21218abfb97b3'
const resultFields = ['action','position','average','net','open_trades','closed_trades','open_time','entry_time','exit_time',
  'entry_price','exit_price','quantity','profit','fees','open_id','closed_id']
const tags = version=>new RegExp('^COND'+version+'\\|')
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
const counts = ()=>({compared:0,differences:0})

function numbers(cells,count) {
  const values=cells.split(',').map(cell=>{
    if(cell==='na')return null
    assert.match(cell,/^-?\d+(?:\.\d+)?$/)
    return Number(cell)
  })
  assert.equal(values.length,count)
  return values
}

function parseRows(messages,version) {
  return messages.map(line=>{
    assert.match(line,tags(version))
    const [,main,children,state,ids]=line.split('|')
    const chart=numbers(main,fields.length)
    const values=[...numbers(state,resultFields.length-2),...ids.split(',')]
    assert.equal(values.length,resultFields.length)
    const lower=children===''?[]:children.split(';').map(row=>numbers(row,fields.length))
    const value=Object.fromEntries(resultFields.map((name,i)=>[name,values[i]]))
    return {chart,lower,values,value,time:chart[0]}
  })
}

function checkFields(result,actual,expected,field) {
  result.compared++
  if(sameNumericValue(actual,expected))return
  result.differences++
  result.first??={field,expected,actual:actual??null,present:actual!==undefined}
}

function candles(feed,from,to,width) {
  const bars=feed.rows.map(([time,open,high,low,close,volume,end],i)=>{
    assert.equal(time,from+i*width)
    assert.equal(end+1,time+width)
    return {time,closeTime:end+1,open:Number(open),high:Number(high),low:Number(low),close:Number(close),volume:Number(volume)}
  })
  assert.equal(bars.length,(to-from)/width)
  return bars
}

function verifyMarkets(rows,bars,minutes) {
  assert.equal(rows.length,bars.length)
  for(const [i,row] of rows.entries()){
    assert.deepEqual(row.chart,fields.map(name=>bars[i][name]),'Main chart exchange input '+i)
    assert.deepEqual(row.lower,minutes.slice(i*5,i*5+5).map(bar=>fields.map(name=>bar[name])),'One-minute exchange input '+i)
  }
}

function outcomes(rows,cases) {
  return cases.map(({id,name,signal,probe,end,stop,limit,competing})=>{
    const start=rows.find(row=>row.time===signal),cleanup=rows.find(row=>row.time===end)
    assert.equal(start.value.action,id)
    assert.equal(cleanup.value.action,-id)
    const opened=rows.find(row=>probe<=row.time && row.time<=end && row.value.open_id!=='-')
    return {id,name,signal,probe,end,stop,limit,competing,fill:opened?{id:opened.value.open_id,time:opened.value.open_time,
      price:opened.value.average,quantity:opened.value.position}:null}
  })
}

function compareResult(run,expected,actual) {
  const chart=counts(),lower=counts(),orders=counts(),plots=counts()
  for(const [i,row] of expected.entries()){
    const got=actual[i]
    for(const [k,value] of row.chart.entries())checkFields(chart,got?.chart[k],value,[i,fields[k]])
    checkFields(lower,got?.lower.length,row.lower.length,[i,'count'])
    for(const [child,bar] of row.lower.entries())for(const [k,value] of bar.entries()){
      checkFields(lower,got?.lower[child]?.[k],value,[i,child,fields[k]])
    }
    for(const [k,value] of row.values.entries())checkFields(orders,got?.values[k],value,[i,resultFields[k]])
    for(const [title,value] of [['Position',row.value.position],['Net',row.value.net]]){
      const point=run.plots?.[title]?.find(item=>item.time===row.time)
      checkFields(plots,point?.value,value,[i,title])
    }
  }
  return {chart,lower,orders,plots,ledger:compareLedger(run,expected)}
}

async function pinned(ref,normalize=false) {
  const raw=await readFile(path.join(replayInputs,ref.file))
  const bytes=normalize?raw.toString('utf8').replaceAll('\r\n','\n'):raw
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes.toString('utf8')
}

async function replayNativeConditionalOrders(page) {
  const fixture=JSON.parse(await pinned({file:fixtureName,sha256:fixtureHash},true))
  const {chart,window,cases,inputs,magnifierRestriction}=fixture
  const exchange=JSON.parse(await pinned(inputs))
  const bars=candles(exchange['5m'],window.from,window.to,minute*5)
  const lower=candles(exchange['1m'],window.from,window.to,minute)
  assert.deepEqual([bars.length,lower.length],[inputs.mainBars,inputs.lowerBars])
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',symbolInfo:{...chart,tickerid:chart.symbol,
    ticker:'BTCUSDT',prefix:'BINANCE',type:'crypto',basecurrency:'BTC',pointvalue:1}}
  const feeds=[{symbol:chart.symbol,timeframe:'1',bars:lower}]
  const captures=[]
  for(const sample of fixture.captures){
    const [source,csv]=await Promise.all([pinned(sample.program,true),pinned(sample.capture)])
    const rows=parseRows(messagesFromCSV(csv),sample.version)
    assert.equal(rows.length,sample.capture.rows)
    verifyMarkets(rows,bars,lower)
    const run=await executeChart(page,source,bars,market,true,['Position','Net'],feeds,[],'static',{},[],{logs:true})
    const actual=parseRows(pineMessages(run.logs,tags(sample.version)),sample.version)
    const checks=compareResult(run,rows,actual)
    const nativeCases=outcomes(rows,cases)
    const localCases=actual.length===rows.length?outcomes(actual,cases):[]
    captures.push({...sample,status:run.status,message:run.message,logged:actual.length,
      verifiedInputs:bars.length*fields.length+lower.length*fields.length,checks,nativeCases,
      orderDifferences:nativeCases.flatMap((item,i)=>{
        const reference=item.fill,local=localCases[i]?.fill??null
        if(reference&&local&&reference.id===local.id && reference.time===local.time &&
           sameNumericValue(reference.price,local.price) && reference.quantity===local.quantity || reference===local)return []
        return [{name:item.name,reference,local}]
      })})
  }
  const magSource=await pinned(magnifierRestriction.program,true)
  const localMagnifier=await executeChart(page,magSource,bars,market,true,[],feeds)
  const metrics=captures.flatMap(capture=>Object.values(capture.checks))
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,chart,window,inputs,
    cases:cases.length,captures,magnifierRestriction,localMagnifier:{status:localMagnifier.status,message:localMagnifier.message},
    comparisons:metrics.reduce((sum,check)=>sum+check.compared,0),differences:metrics.reduce((sum,check)=>sum+check.differences,0)}
}

// TradingView's plan restriction stops the original with the magnifier on.
// The site runs it since 2026-12-06; earlier builds reported it unimplemented.
function localMagnifierRan(result) {
  return result?.status==='model' ||
    result?.status==='diagnostic' && result.message?.includes('尚未實作 use_bar_magnifier=true')
}

function conditionalOrdersSucceeded(report) {
  return report.differences===0 && report.captures.every(item=>item.status==='model' && item.logged===item.capture.rows &&
    item.orderDifferences.length===0) && localMagnifierRan(report.localMagnifier)
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!dist||!output)throw Error('Pass the preview build and report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const result=await replayNativeConditionalOrders(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...result},null,2)+'\n')
    console.log(JSON.stringify({comparisons:result.comparisons,differences:result.differences,localMagnifier:result.localMagnifier,
      captures:result.captures.map(c=>({version:c.version,status:c.status,logged:c.logged,message:c.message,
        checks:c.checks,orderDifferences:c.orderDifferences}))}))
    if(!conditionalOrdersSucceeded(result))process.exitCode=1
  })
}

module.exports={replayNativeConditionalOrders,conditionalOrdersSucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
