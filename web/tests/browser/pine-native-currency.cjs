const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('./pine-logs.cjs')
const {compareChartSeries,executeChart,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')
const {sourceOf} = require('./pine-native-company-events.cjs')

const fixtureFile='pine-tv-btcusdt-fx-20261124.json'
const fixtureHash='cf7bfbab07df9832193ceab16e833358867db5658a9895528b397e5d57cb7329'
const sha=data=>createHash('sha256').update(data).digest('hex')
const number=value=>{
  if(/^na(n)?$/i.test(value))return null
  assert.ok(value && Number.isFinite(Number(value)),value)
  return Number(value)
}
const barColumns=['time','time_close','open','high','low','close','volume']
const rateColumns=['usd_twd','twd_usd','lower','same_unknown','same_empty','same_none',
  'from_empty','to_empty','none_to_usd','invalid']

function chartMarket(chart,timeframe){
  const {symbol,timezone,session,currency,mintick}=chart
  const [prefix,ticker]=symbol.split(':')
  return {symbol,timeframe,session:'regular',symbolInfo:{tickerid:symbol,ticker,prefix,type:'crypto',
    timezone,session,currency,mintick,pointvalue:1}}
}

async function readCapture(capture){
  const {id,category,version,timeframe,file,sha256,source_sha256}=capture
  const source=sourceOf(capture)
  const raw=await readFile(path.join(replayInputs,file))
  assert.equal(sha(raw),sha256)
  const messages=messagesFromCSV(raw.toString('utf8'))
  const distinct=[...new Set(messages)]
  assert.equal(messages.length,capture.rows,file)
  assert.equal(distinct.length,capture.distinctRows,file)
  const proof={id,category,version,timeframe,file,sha256,source_sha256}
  if(category==='constants'){
    const rows=distinct.map(message=>{
      const [tag,name,value]=message.split('|')
      assert.equal(tag,'FXCONST')
      return [name,value]
    })
    assert.deepEqual(rows.map(([name])=>name),capture.codes)
    return {source,proof,rows,logTime:Date.parse(raw.toString('utf8').split(/\r?\n/)[1].split(',')[0])}
  }
  const tag={rates:'FXRATES',quotes:'FXREPLAY',clock:'FXCLOCK',security:'FXSEC'}[category]
  const rows=distinct.filter(message=>message.startsWith(tag+'|')).map(message=>{
    const fields=message.split('|').slice(1)
    assert.equal(fields.length,capture.columns.length,file)
    const values=Object.fromEntries(capture.columns.map((name,i)=>[name,name.endsWith('_ccy')?fields[i]:number(fields[i])]))
    const {time,time_close:closeTime,open,high,low,close,volume}=values
    for(const column of barColumns)assert.ok(Number.isFinite(values[column]),file+' '+column)
    return {bar:{time,closeTime,open,high,low,close,volume},values}
  })
  assert.equal(rows.length,distinct.length-(category==='clock'?1:0),file)
  assert.ok(rows.every(({bar},i)=>Number.isSafeInteger(bar.time) && bar.closeTime>bar.time &&
    (!i||bar.time>=rows[i-1].bar.closeTime)),file)
  return {source,proof,rows}
}

function rateSeries(rows,prefix){
  const dates=new Map()
  for(const {bar,values} of rows){
    const time=values[prefix+'_start']
    const quoteOpen=values[prefix+'_prev_start']
    const quoteClose=values[prefix+'_prev_close']
    const value=values[prefix+'_prev_value']
    assert.ok(quoteOpen<quoteClose && quoteClose<=time && time<=bar.time && value>0)
    const quote={time,value,quoteOpen,quoteClose}
    if(dates.has(time))assert.deepEqual(dates.get(time),quote)
    else dates.set(time,quote)
  }
  return [...dates.values()]
}

function compareLogs(rows,logs){
  const emitted=pineMessages(logs,/^FXRATES\|/).map(message=>message.split('|').slice(1).map(number))
  const columns=[...barColumns,...rateColumns]
  const checks={}
  for(const [column,name] of columns.entries()){
    const result={compared:rows.length,missing:0,differences:0}
    for(const [i,{bar,values}] of rows.entries()){
      const actual=emitted[i]?.[column],expected=values[name]
      if(expected===null)result.missing++
      if(emitted[i]?.[0]===bar.time && sameNumericValue(actual,expected))continue
      result.differences++
      result.first??={time:bar.time,expected,actual:actual??null,present:actual!==undefined}
    }
    checks[name]=result
  }
  return {rows:emitted.length,exactWidth:emitted.every(row=>row.length===columns.length),checks}
}

function quoteCandidateDifferences(rows){
  const pairs={usd_twd:'fx_close',twd_usd:'inv_close',usd_jpy:'jp_close',eur_usd:'eur_close',eur_jpy:'cross_close'}
  return Object.fromEntries(Object.entries(pairs).map(([pair,field])=>
    [pair,{compared:rows.length,differences:rows.filter(({values:v})=>!sameNumericValue(v[pair],v[field])).length}]))
}

async function replayNativeCurrencyRates(page){
  const raw=(await readFile(path.join(replayInputs,fixtureFile),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const refs=await Promise.all(fixture.captures.map(readCapture))
  const byId=Object.fromEntries(refs.map(ref=>[ref.proof.id,ref]))
  const fxPairs=[['USD','TWD','d'],['TWD','USD','i']].map(([base,quote,prefix])=>{
    const observations=rateSeries(byId.replay6.rows,prefix)
    assert.deepEqual(observations,rateSeries(byId.replay5.rows,prefix))
    return {base,quote,observations}
  })
  // Use only independent FX_IDC price and time columns, never the output of
  // request.currency_rate() as an input to its own replay.
  const events=fxPairs.map(({base,quote,observations})=>({kind:'currency_rate',ticker:base,field:quote,
    dataset:{unit:quote+'/'+base,items:observations.map(({time,value})=>({time,value}))}}))
  for(const ticker of ['NONE','?'])events.push({kind:'currency_rate',ticker,field:'USD',
    error:{message:'無效的 Pine 幣別代碼',status:404}})
  const captures=[]
  for(const {proof,source,rows} of refs.filter(ref=>ref.proof.category==='rates')){
    const bars=rows.map(row=>row.bar)
    const run=await executeChart(page,source,bars,chartMarket(fixture.chart,proof.timeframe),false,rateColumns,[],events,
      'static',{},[],{reads:true,logs:true})
    const plots=Object.fromEntries(rateColumns.map(name=>[name,compareChartSeries(run.plots?.[name],
      rows.map(({bar,values})=>({bar,values:{[name]:values[name]}})),name,sameNumericValue)]))
    captures.push({...proof,bars:bars.length,first:bars[0].time,last:bars.at(-1).time,status:run.status,
      ...(run.message&&{message:run.message}),reads:run.reads,plots,logs:compareLogs(rows,run.logs)})
  }
  const constants=[]
  for(const {proof,source,rows,logTime} of refs.filter(ref=>ref.proof.category==='constants')){
    const bars=byId.rates6.rows.map(row=>row.bar).filter(bar=>bar.time<=logTime)
    assert.equal(bars.at(-1).time,logTime)
    const run=await executeChart(page,source,bars,chartMarket(fixture.chart,proof.timeframe),false,[],[],[],
      'static',{},[],{logs:true})
    const logs=pineMessages(run.logs,/^FXCONST\|/).map(message=>message.split('|').slice(1))
    constants.push({...proof,logTime,status:run.status,...(run.message&&{message:run.message}),emitted:logs.length,
      values:Object.fromEntries(rows.map(([name,expected],i)=>[name,{
        expected,actual:logs[i]?.[0]===name?logs[i][1]:null,
      }]))})
  }
  const diagnostics=[]
  const recentFile='pine-tv-taiwan-dollar-20261126.json'
  const recentBytes=await readFile(path.join(replayInputs,recentFile))
  assert.equal(sha(recentBytes),'667743773a483240b9dc9963714fa400fc361d823b63016ba7af5859d48b4444')
  const recent=JSON.parse(recentBytes)
  for(const ref of fixture.diagnostics.filter(ref=>ref.id!=='clock6-named-to')){
    const run=await executeChart(page,sourceOf(ref),[byId.rates6.rows[0].bar],chartMarket(fixture.chart,'60'))
    const repeat=recent.diagnostics.find(d=>d.source.sha256===ref.source_sha256)
    const actual=run.message?.replace(/^Failed to transpile Pine Script version 5: /,'')
    diagnostics.push({id:ref.id,reference:ref.compilerMessage,source_sha256:ref.source_sha256,status:run.status,
      prepared:run.prepared,message:run.message,historicalMessageMatched:actual===ref.compilerMessage,
      ...(repeat&&{repeatedReference:{file:recentFile,id:repeat.id,message:repeat.message}}),
      matched:run.status==='diagnostic'&&actual===(repeat?.message??ref.compilerMessage)})
  }
  const checks=captures.flatMap(c=>[...Object.values(c.plots),...Object.values(c.logs.checks)])
  const constantValues=constants.flatMap(c=>Object.values(c.values))
  const observations=refs.filter(ref=>['quotes','clock','security'].includes(ref.proof.category)).map(({proof,rows})=>({
    ...proof,bars:rows.length,...(proof.category==='clock'&&{candidateDifferences:quoteCandidateDifferences(rows)}),
  }))
  return {fixture:'testdata/'+fixtureFile,fixture_sha256:fixtureHash,chart:fixture.chart,fxPairs,
    observations,diagnostics,captures,constants,bars:captures.reduce((n,c)=>n+c.bars,0),
    comparisons:checks.reduce((n,c)=>n+c.compared,constantValues.length),
    missing:checks.reduce((n,c)=>n+c.missing,0),
    differences:checks.reduce((n,c)=>n+c.differences,constantValues.filter(c=>c.expected!==c.actual).length)}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const evidence=await replayNativeCurrencyRates(page)
    await require('node:fs/promises').writeFile(output,JSON.stringify({runtime_sha256,...evidence},null,2)+'\n')
    console.log(JSON.stringify({bars:evidence.bars,comparisons:evidence.comparisons,differences:evidence.differences,
      captures:evidence.captures.map(({id,status,message,logs})=>({id,status,message,logs:logs.rows})),
      constants:evidence.constants.map(({id,status,emitted})=>({id,status,emitted})),diagnostics:evidence.diagnostics}))
    if(evidence.differences||evidence.diagnostics.some(d=>!d.matched))process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={replayNativeCurrencyRates}
