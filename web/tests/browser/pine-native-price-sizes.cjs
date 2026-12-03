const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {build}=require('esbuild')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {executeChart,parseChartExport,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')

const fixtureName='pine-tv-price-sizes-20261124.json'
const fixtureHash='3f0cb4803e0cfffa170e970e89dd2aa29e271c55c11836c729e01a5fbea051cd'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const fields=['time','closeTime','open','high','low','close','volume','index']
const prices=['open','high','low','close','volume']

async function readCapture({sourceLines,...reference}) {
  const source=sourceLines.join('\n')
  assert.equal(sha(source),reference.source_sha256)
  assert.equal(sourceLines[0],'//@version='+reference.version)
  const file=await readFile(path.join(replayInputs,reference.file)), raw=gunzipSync(file)
  assert.equal(sha(file),reference.sha256)
  assert.equal(sha(raw),reference.csv_sha256)
  return {reference,source,raw:raw.toString('utf8')}
}

function value(cell) {
  if(cell==='NaN')return null
  assert.ok(cell!==''&&Number.isFinite(Number(cell)))
  return Number(cell)
}

function check() {
  return {compared:0,missing:0,differences:0}
}

function compare(check,expected,actual,time,field) {
  check.compared++
  if(expected===null)check.missing++
  if(sameNumericValue(actual,expected)||field==='closeTime'&&Number.isFinite(actual)&&Number.isFinite(expected)&&
    Math.abs(actual-expected)<=0.00025)return
  check.differences++
  check.first??={time,expected,actual:actual??null}
  check.lastTime=time
}

function marketFor(reference) {
  const {symbol,market}=reference, [prefix,ticker]=market.base.split(':')
  return {symbol,timeframe:'1D',session:'regular',symbolInfo:{
    ticker,tickerid:symbol,prefix,timezone:market.timezone,session:market.session,currency:market.currency,
    type:market.type,mintick:0.01,pointvalue:1,
  }}
}

function checkWidths(capture,transforms) {
  const {reference,raw}=capture
  const logs=messagesFromCSV(raw)
  const metadata=logs.filter(line=>line.startsWith('META|')).map(line=>line.split('|').slice(1))
  const widths=logs.filter(line=>line.startsWith('SIZE|')).map(line=>line.split('|').slice(1).map(value))
  const [, , , ,lastPrice,,tick]=metadata.at(-1)
  const percent=reference.inputs.map(input=>transforms.percentageLtpBoxSize([{close:Number(lastPrice)}],input,Number(tick)))
  const implied=[...percent,...reference.fixed]
  assert.equal(metadata.length,reference.rows)
  assert.equal(widths.length,metadata.length)
  const frames=widths.map(([time,...expected],i)=>{
    const [ticker,open,close,now,price,_previous,minTick,confirmed]=metadata[i]
    assert.equal(ticker,reference.symbol)
    assert.equal(time,Number(open))
    assert.equal(minTick,tick)
    assert.equal(expected.length,implied.length)
    const pct=check(),fixed=check(),differences=[]
    for(const [index,native] of expected.entries()){
      const result=index<percent.length?pct:fixed
      compare(result,native,implied[index],time)
      if(!sameNumericValue(implied[index],native))differences.push({index,expected:native,actual:implied[index]})
    }
    return {time,end:Number(close),observedAt:Number(now),basis:Number(price),confirmed:confirmed==='true',pct,fixed,differences,expected}
  })
  return {...reference,mintick:Number(tick),lastPrice:Number(lastPrice),frames}
}

function pairRows(raw,keys) {
  const rows=[]
  for(const message of raw){
    if(!message.startsWith('PAIR|'))continue
    const values=message.split('|').slice(1).map(value)
    assert.equal(values.length,fields.length*(keys.length+1))
    const bar=Object.fromEntries(fields.map((key,i)=>[key,values[i]]))
    assert.equal(bar.index,rows.length)
    assert.ok(bar.closeTime>bar.time&&bar.time>(rows.at(-1)?.bar.time??0))
    rows.push({bar,values:values.slice(fields.length)})
  }
  return rows
}

function tickerFor(expression,symbol,transforms) {
  const [,fn,params]=/^ticker\.(\w+)\(syminfo\.tickerid, (.*)\)$/.exec(expression)
  const args=JSON.parse('['+params+']')
  if(fn==='renko')return transforms.renkoTicker(symbol,...args)
  if(fn==='pointfigure')return transforms.pnfTicker(symbol,...args)
  assert.equal(fn,'kagi')
  return transforms.kagiTicker(symbol,...args)
}

function secondaryFeeds(tickers,bars,primary,transforms) {
  const raw=bars.map(bar=>({...bar,openTime:bar.time,date:new Date(bar.time).toISOString().slice(0,10),
    forming:false,missing:false,gapBefore:false,session:'regular'}))
  return [...new Set(tickers)].flatMap(symbol=>{
    const context=transforms.pineTickerContext(symbol)
    const derived=transforms.derivePineChart(raw,context,primary.symbolInfo.mintick).map(bar=>({...bar,time:bar.openTime}))
    return ['D','1D'].map(timeframe=>({symbol,timeframe,bars:derived,symbolInfo:{...primary.symbolInfo,tickerid:symbol}}))
  })
}

function checkPairEquality(reference,rows) {
  const pairs=[['pd','fd'],['ps','fs'],['po','fo'],['ad','td'],['as','ts'],['pp','fp'],['pk','fk']]
  const keys=reference.cases.map(([id])=>id)
  return Object.fromEntries(pairs.filter(([a])=>keys.includes(a)).map(([a,fixed])=>{
    const result=check(), from=keys.indexOf(a)*fields.length, to=keys.indexOf(fixed)*fields.length
    for(const {bar,values} of rows)for(const [i,key] of fields.entries())
      compare(result,values[from+i],values[to+i],bar.time,key)
    return [a,result]
  }))
}

function comparePairResults(reference,rows,actual) {
  const history=Object.fromEntries(reference.cases.map(([id])=>[id,check()]))
  const forming=Object.fromEntries(reference.cases.map(([id])=>[id,check()]))
  const main=check()
  for(const [i,{bar,values}] of rows.entries()){
    const observed=actual[i]
    for(const field of fields)compare(main,bar[field],observed?.bar[field],bar.time,field)
    const stage=bar.time===reference.formingBar?forming:history
    for(const [j,[id]] of reference.cases.entries())for(const [k,field] of fields.entries()){
      const col=j*fields.length+k
      compare(stage[id],values[col],observed?.values[col],bar.time,field)
    }
  }
  return {loggedRows:actual.length,main,history,forming}
}

async function replayPair(page,capture,transforms) {
  const {reference,raw,source}=capture
  const logs=messagesFromCSV(raw)
  const rows=pairRows(logs,reference.cases)
  assert.equal(rows.length,reference.rows)
  assert.equal(rows[0].bar.time,reference.firstBar)
  assert.equal(rows.at(-1).bar.time,reference.lastBar)
  const primary=marketFor(reference), bars=rows.map(({bar})=>bar)
  const feed=secondaryFeeds(reference.cases.map(([,expr])=>tickerFor(expr,reference.symbol,transforms)),bars,primary,transforms)
  const outcome=await executeChart(page,source,bars,primary,false,['Chart close'],feed,[],'static',{},[],{logs:true,reads:true})
  const {status,prepared,rendered,message}=outcome
  const proof={...reference,status,prepared,rendered,message:message??null,comparison:checkPairEquality(reference,rows)}
  if(status!=='model')return {bars,report:proof}
  const native=pineMessages(outcome.logs,/^PAIR\|/)
  const actual=pairRows(native,reference.cases)
  return {bars,report:{...proof,...comparePairResults(reference,rows,actual)}}
}

function replayClosePairs(capture,transforms) {
  const {reference,raw}=capture
  const rows=pairRows(messagesFromCSV(raw),reference.cases)
  assert.equal(rows.length,reference.rows)
  assert.equal(rows[0].bar.time,reference.firstBar)
  assert.equal(rows.at(-1).bar.time,reference.lastBar)
  const primary=marketFor(reference), bars=rows.map(({bar})=>bar)
  const tickers=reference.cases.map(([,expr])=>tickerFor(expr,reference.symbol,transforms))
  const feeds=secondaryFeeds(tickers,bars,primary,transforms)
  const series=tickers.map(ticker=>feeds.find(feed=>feed.symbol===ticker).bars)
  // The additional ATR inspection uses intraday feeds. Replay the daily
  // requests in the paired log using the production price and merge functions.
  const actual=bars.map((bar,i)=>({bar,values:reference.cases.flatMap(([id],j)=>{
    const data=series[j]
    const index=transforms.mergePriceSpan(data,bar.time,bar.closeTime,bars[i-1]?.closeTime,false,id.endsWith('s'))
    const source=data[index]
    if(!source)return fields.map(()=>null)
    return [source.time,source.forming?null:source.closeTime,...prices.map(field=>source[field]),index]
  })}))
  return {...reference,comparison:checkPairEquality(reference,rows),...comparePairResults(reference,rows,actual)}
}

async function replayLegacy(page,capture,warmup,transforms) {
  const {reference,raw,source}=capture
  const columns=['time','open','high','low','close',...reference.plots,'Volume']
  const [header,...lines]=raw.trimEnd().split(/\r?\n/)
  assert.equal(header,columns.join(','))
  const canonicalHeader=[...columns.slice(0,5),'Volume',...reference.plots].join(',')
  const canonical=lines.map(line=>{
    const values=line.split(',')
    return [...values.slice(0,5),values.at(-1),...values.slice(5,-1)].join(',')
  })
  const rows=parseChartExport([canonicalHeader,...canonical].join('\n'),reference.plots)
  assert.equal(rows.length,reference.rows)
  assert.equal(rows[0].bar.time,reference.firstBar)
  assert.equal(rows.at(-1).bar.time,reference.lastBar)
  const first=warmup.findIndex(bar=>bar.time===reference.firstBar)
  assert.ok(first>=0&&warmup.length===first+rows.length)
  const replayInputDifferences=[]
  for(const [i,{bar}] of rows.entries()){
    const age=warmup[first+i]
    assert.equal(bar.time,age.time)
    for(const field of prices)if(!sameNumericValue(bar[field],age[field]))
      replayInputDifferences.push({time:bar.time,field,chart:bar[field],paired:age[field]})
  }
  const bars=[...warmup.slice(0,first),...rows.map(({bar},i)=>({...bar,closeTime:warmup[first+i].closeTime}))]
  const primary=marketFor(reference), symbol=reference.symbol
  const tickers=[
    transforms.renkoTicker(symbol,'PercentageLTP',2,false,'Close'),transforms.renkoTicker(symbol,'Traditional',1000,false,'Close'),
    transforms.pnfTicker(symbol,'hl','PercentageLTP',2,3),transforms.pnfTicker(symbol,'hl','Traditional',1000,3),
  ]
  const proof={...reference,inputBars:bars.length,prehistoryBars:first,replayInputDifferences}
  const equality=check()
  for(const {bar,values} of rows)for(const i of [0,2])compare(equality,values[i],values[i+1],bar.time)
  const outcome=await executeChart(page,source,bars,primary,false,reference.plots,secondaryFeeds(tickers,bars,primary,transforms))
  proof.nativePairs=equality
  proof.status=outcome.status
  proof.message=outcome.message??null
  if(outcome.status!=='model')return proof
  const history=Object.fromEntries(reference.plots.map(name=>[name,check()]))
  const forming=Object.fromEntries(reference.plots.map(name=>[name,check()]))
  for(const [i,{bar,values}] of rows.entries()){
    const results=bar.time===reference.lastBar?forming:history
    for(const [n,name] of reference.plots.entries()){
      const got=outcome.plots[name]?.[i+first]
      compare(results[name],values[n],got?.time===bar.time?got.value:undefined,bar.time)
    }
  }
  return {...proof,history,forming}
}

async function replayNativePriceSizes(page,transforms) {
  const text=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),fixtureHash)
  const fixture=JSON.parse(text)
  const read=list=>Promise.all(list.map(readCapture))
  const [widthsInput,pairsInput,legacyInput,closeInput]=await Promise.all(
    [read(fixture.widths),read(fixture.pairs),read(fixture.legacy),readCapture(fixture.closePairs)])
  const widths=widthsInput.map(capture=>checkWidths(capture,transforms)), pairs=[], legacy=[], diagnostics=[]
  const inputs=new Map()
  for(const capture of pairsInput){
    const {bars,report}=await replayPair(page,capture,transforms)
    pairs.push(report)
    inputs.set(capture.reference.id,bars)
  }
  for(const capture of legacyInput)legacy.push(await replayLegacy(page,capture,inputs.get(capture.reference.warmup),transforms))
  for(const {sourceLines,...proof} of fixture.diagnostics){
    const source=sourceLines.join('\n')
    assert.equal(sha(source),proof.source_sha256)
    const sample=pairsInput.find(c=>c.reference.symbol===proof.symbol)
    const primary=marketFor(sample.reference)
    const outcome=await executeChart(page,source,inputs.get(sample.reference.id).slice(0,4),primary)
    diagnostics.push({...proof,status:outcome.status,prepared:outcome.prepared,rendered:outcome.rendered,message:outcome.message})
  }
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,widths,pairs,legacy,diagnostics,
    closePairs:replayClosePairs(closeInput,transforms)}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass a preview build and destination report.')
  const {outputFiles}=await build({stdin:{contents:`export * from './pine-tickers.ts'
    export {mergePriceSpan} from './pine-request-calendar.ts'`,resolveDir:path.resolve(__dirname,'../../src')},
    bundle:true,platform:'node',format:'esm',write:false})
  const transforms=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativePriceSizes(page,transforms)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    const counts=sections=>Object.fromEntries(Object.entries(sections??{}).map(([k,v])=>[k,[v.compared,v.differences]]))
    console.log(JSON.stringify({widths:report.widths.map(c=>[c.id,c.frames.map(f=>[f.confirmed,f.differences])]),
      pairs:report.pairs.map(c=>[c.id,c.status,c.message,c.main,counts(c.history),counts(c.forming),counts(c.comparison)]),
      close:counts(report.closePairs.history),
      legacy:report.legacy.map(c=>[c.id,c.status,c.message,counts(c.history),counts(c.forming)]),
      diagnostics:report.diagnostics.map(c=>[c.id,c.status,c.prepared,c.message])}))
  })
}

module.exports={replayNativePriceSizes}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
