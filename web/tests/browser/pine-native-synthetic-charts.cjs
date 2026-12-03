const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {build} = require('esbuild')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('./pine-logs.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')
const {replayNativeRenkoModes} = require('./pine-native-renko-modes.cjs')
const {replayNativePriceSizes} = require('./pine-native-price-sizes.cjs')
const {replayNativeRenkoParameters} = require('./pine-native-renko-parameters.cjs')

const fixtureName = 'pine-tv-synthetic-charts-20261124.json'
const fixtureHash = 'f89f32a15629f440a8081b79bce8b151ed1502b6d52f88d343cd12567c1a50c6'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const decode = text => text==='NaN' ? null : Number(text)
const nativeKeys = ['time','closeTime','open','high','low','close','volume','index']

function logRow(message, columns) {
  const [tag,...cells] = message.split('|')
  assert.equal(tag,'GRID')
  assert.equal(cells.length,nativeKeys.length+columns.length)
  assert.ok(cells.every(value=>value==='NaN'||value!==''&&Number.isFinite(Number(value))))
  const values=cells.map(decode)
  const bar=Object.fromEntries(nativeKeys.map((key,i)=>[key,values[i]]))
  assert.ok(nativeKeys.every(key=>Number.isFinite(bar[key]))&&bar.closeTime>bar.time)
  return {bar,values:values.slice(nativeKeys.length)}
}

async function capturesFor(fixture) {
  return Promise.all(fixture.captures.map(async capture=>{
    const csv=await readFile(path.join(replayInputs,capture.file))
    const source=capture.sourceLines.join('\n')
    assert.equal(sha(csv),capture.sha256)
    assert.equal(sha(source),capture.source_sha256)
    if (capture.format==='chart') {
      const rows=parseChartExport(csv,capture.columns.map(c=>c.column))
      assert.equal(rows.length,capture.rows)
      return {...capture,source,rows}
    }
    const messages=messagesFromCSV(csv.toString('utf8'))
    const info=fixture.market[capture.symbol]
    const period=capture.version===5&&capture.timeframe==='1D'?'D':capture.timeframe
    const meta=['GRIDMETA',capture.symbol,period,info.timezone,info.mintick].join('|')
    assert.equal(messages[0],meta)
    const rows=messages.filter(message=>message.startsWith('GRID|')).map(message=>logRow(message,capture.columns))
    assert.equal(rows.length,capture.rows)
    assert.ok(rows.every(({bar},i)=>bar.index===i&&bar.time>(rows[i-1]?.bar.time??0)))
    return {...capture,source,rows,meta}
  }))
}

async function siteTransforms() {
  const {outputFiles}=await build({stdin:{contents:`export * from './pine-tickers.ts'
    export {mergePriceSpan} from './pine-request-calendar.ts'`,resolveDir:path.resolve(__dirname,'../../src')},
    bundle:true,platform:'node',format:'esm',write:false})
  return import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
}

function derivedTicker(expression,version,transforms) {
  const [,fn,args]=/^(?:ticker\.)?(\w+)\((.*)\)$/.exec(expression)
  const [symbol,...values]=JSON.parse('['+args+']')
  if (fn==='heikinashi')return symbol+';heikinashi'
  if (fn==='linebreak')return transforms.linebreakTicker(symbol,values.at(-1))
  if (fn==='kagi')return transforms.kagiTicker(symbol,values.at(-1))
  if (fn==='pointfigure')return transforms.pnfTicker(symbol,...values)
  assert.equal(fn,'renko')
  if (version<=3) {
    const [source,style,size]=values
    return transforms.renkoTicker(symbol,style,size,false,source==='close'?'Close':source)
  }
  const [style,size,wicks=false,source='Close']=values
  return transforms.renkoTicker(symbol,style,size,wicks,source)
}

const toPineBar=bar=>({...bar,openTime:bar.time,date:new Date(bar.time).toISOString().slice(0,10),
  session:'regular',forming:false,missing:false,gapBefore:false})
const toChartBar=bar=>({...bar,time:bar.openTime})

function replayData(capture,fixture,captures,transforms) {
  const {symbol,timeframe,version,format}=capture
  const info=fixture.market[symbol]
  const primary={symbol,timeframe,session:'regular',symbolInfo:info}
  const alternate=captures.find(c=>c.id==='taiwan-v5')
  const reference=format==='logs'&&timeframe==='1D'?capture:alternate
  assert.equal(reference.symbol,symbol)
  const raw=reference.rows.map(({bar})=>toPineBar(bar))
  const first=format==='chart'?raw.findIndex(bar=>bar.time===capture.rows[0].bar.time):0
  if(format==='chart'){
    assert.ok(first>=0&&first+capture.rows.length===raw.length)
    // Chart export starts after the Pine history. The full daily log supplies
    // the earlier source candles as well as the host's previous closing edge.
    assert.ok(capture.rows.every(({bar},i)=>raw[first+i].time===bar.time&&
      ['open','high','low','close','volume'].every(key=>sameNumericValue(raw[first+i][key],bar[key]))))
  }
  const bars=format==='chart'?reference.rows.map(({bar})=>bar):capture.rows.map(({bar})=>bar)
  const feeds=[],datasets=new Map(),unavailable=[]
  for (const [key,expression] of capture.cases) {
    try {
      const ticker=derivedTicker(expression,version,transforms)
      if(!datasets.has(ticker)){
        const style=transforms.pineTickerContext(ticker)
        datasets.set(ticker,transforms.derivePineChart(raw,style,info.mintick).map(toChartBar))
      }
      const aliases=expression.includes('heikinashi(')
        ? [ticker,'heikinashi:'+symbol,transforms.nativePineTickerID(ticker)] : [ticker]
      for(const alias of aliases)for(const frame of ['D','1D'])if(!feeds.some(feed=>feed.symbol===alias&&feed.timeframe===frame)){
        feeds.push({symbol:alias,timeframe:frame,bars:datasets.get(ticker),symbolInfo:{...info,tickerid:alias}})
      }
    } catch(error) {unavailable.push({key,message:error.message})}
  }
  return {bars,feeds,primary,unavailable,reference:reference.id,first}
}

function equalCell(actual,value,field) {
  if (field==='time'||field==='bar_index')return actual===value
  if (field==='time_close')return actual===value||Number.isFinite(actual)&&Number.isFinite(value)&&Math.abs(actual-value)<=0.00025
  return sameNumericValue(actual,value)
}

function compare(capture,outcome,bars,first) {
  const chart=capture.format==='chart', titles=capture.columns.map(c=>c.column)
  const messages=pineMessages(outcome.logs,/^GRID(?:META)?\|/)
  const actual=messages.filter(l=>l.startsWith('GRID|')).map(l=>logRow(l,capture.columns))
  const checks=Object.fromEntries(titles.map(title=>[title,{compared:0,missing:0,differences:0}]))
  let barDifferences=0
  const metaMatches=chart||messages[0]===capture.meta
  for (const [n,{values}] of capture.rows.entries()) {
    const bar=bars[n+first],emitted=actual[n]
    if(!chart&&!nativeKeys.every(key=>equalCell(emitted?.bar[key],bar[key],key)))barDifferences++
    for(const [i,c] of capture.columns.entries()){
      const check=checks[c.column],value=values[i]
      const point=chart?outcome.plots[c.column]?.[n+first]:undefined
      const got=chart?point?.value:emitted?.values[i]
      check.compared++
      if(value===null)check.missing++
      if(equalCell(got,value,c.name)&&(!chart||point?.time===bar.time))continue
      check.differences++
      check.first??={time:bar.time,actual:got??null,expected:value}
      check.lastTime=bar.time
    }
  }
  const sum=field=>Object.values(checks).reduce((total,check)=>total+check[field],0)
  return {checks,comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences'),barDifferences,
    ...(chart?{}:{metaMatches,loggedRows:actual.length})}
}

async function replayNativeSyntheticCharts(page) {
  const text=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),fixtureHash)
  const fixture=JSON.parse(text)
  const [captures,transforms]=await Promise.all([capturesFor(fixture),siteTransforms()])
  const renkoModes=await replayNativeRenkoModes(captures,transforms)
  const priceSizes=await replayNativePriceSizes(page,transforms)
  const gridParameters=await replayNativeRenkoParameters(page,transforms,derivedTicker)
  const results=[]
  for (const capture of captures) {
    const data=replayData(capture,fixture,captures,transforms)
    const titles=capture.format==='chart'?capture.columns.map(c=>c.column):['gridHostClose']
    const {bars,primary,feeds,unavailable,reference,first}=data
    const run=await executeChart(page,capture.source,bars,primary,false,titles,feeds,[], 'static',{},[],{logs:true,reads:true})
    const last=bars.at(-1)
    const proof={id:capture.id,version:capture.version,symbol:capture.symbol,timeframe:capture.timeframe,
      source_sha256:capture.source_sha256,sha256:capture.sha256,file:capture.file,status:run.status,
      bars:capture.rows.length,inputBars:bars.length,reference,reads:run.reads,unavailable,
      openAtExport:last.closeTime>Date.parse(capture.exportedAt)?{time:last.time,closeTime:last.closeTime}:null}
    results.push(run.status==='model'?{...proof,...compare(capture,run,bars,first)}:{...proof,message:run.message??run.status})
  }
  const diagData=replayData(captures.find(c=>c.id==='taiwan-v4'),fixture,captures,transforms)
  const diagnostics=[]
  for (const {sourceLines,...reference} of fixture.diagnostics) {
    const source=sourceLines.join('\n')
    assert.equal(sha(source),reference.source_sha256)
    const run=await executeChart(page,source,diagData.bars.slice(0,3),diagData.primary,false,[],diagData.feeds,[],
      'static',{},[],{reads:true})
    diagnostics.push({...reference,status:run.status,message:run.message??null,prepared:run.prepared,rendered:run.rendered})
  }
  const sum=field=>results.reduce((total,c)=>total+(c[field]??0),0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,captures:results,diagnostics,renkoModes,priceSizes,gridParameters,
    bars:sum('bars'),comparisons:sum('comparisons'),missing:sum('missing'),differences:sum('differences'),
    barDifferences:sum('barDifferences')}
}

async function main() {
  const [dist,output,section]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    if(section==='--parameters'){
      const report=await replayNativeRenkoParameters(page,await siteTransforms(),derivedTicker)
      await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
      console.log(JSON.stringify(report.captures.map(c=>[c.id,c.status,c.message])))
      console.log(JSON.stringify(report.diagnostics.map(c=>[c.id,c.status,c.prepared,c.localMessage])))
      return
    }
    const report=await replayNativeSyntheticCharts(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify(report.captures.map(({id,status,bars,differences,barDifferences,message})=>
      ({id,status,bars,differences,barDifferences,message}))))
    console.log(JSON.stringify(report.diagnostics.map(({id,status,message})=>({id,status,message}))))
  })
}

module.exports={replayNativeSyntheticCharts}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
