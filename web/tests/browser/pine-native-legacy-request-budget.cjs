const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {messagesFromCSV,sameNumericValue}=require('./pine-logs.cjs')
const {executeChart,parseChartExport,compareChartSeries,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')

const fixtureName='pine-tv-legacy-request-budget-20261124.json'
const fixtureHash='06d5f71dac8658a45c66230469ae24814f48d0602bed3b07e34f744ead90ec84'
const scopesName='pine-tv-legacy-request-scopes-20261124.json'
const scopesHash='97c924c6ebfcf181752b85650b1f12edfbddaa0934d93894473454a13ec73ef5'
const transfersName='pine-tv-legacy-loop-transfers-20261124.json'
const transfersHash='76f2a57b5c19db4ba831113abc952a485073ca733b977216db738ad849aadc72'
const extractionName='pine-tv-legacy-request-extraction-20261124.json'
const extractionHash='25e812e3303bd3ef8196340c68a6084699a180673043a18328223397daeea7a8'
const tuplesName='pine-tv-request-tuples-20261124.json'
const tuplesHash='67d7c5ad07f1d946da019002ad3e1c4f66e41397e35d429771959479f87e96fc'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const priceFields=['open','high','low','close','volume']
const day=86_400_000

async function nativeCsv(reference) {
  const zipped=await readFile(path.join(replayInputs,reference.file)), raw=gunzipSync(zipped)
  assert.equal(sha(zipped),reference.sha256)
  assert.equal(sha(raw),reference.csv_sha256)
  return raw.toString('utf8')
}

function originalSource(reference) {
  const source=reference.sourceLines.join('\n')
  assert.equal(sha(source),reference.source_sha256)
  assert.equal(reference.sourceLines[0],'//@version='+reference.version)
  return source
}

function chartRows(csv,plots,recordedHeader) {
  const [header,...lines]=csv.trimEnd().split(/\r?\n/)
  const host=['time','open','high','low','close']
  assert.equal(header,recordedHeader??[...host,...plots,'Volume'].join(','))
  const columns=header.split(','), selected=[...host,'Volume',...plots]
  const indices=selected.map(name=>{
    const index=columns.indexOf(name)
    assert.ok(index>=0&&index===columns.lastIndexOf(name))
    return index
  })
  return parseChartExport([selected.join(','),...lines.map(line=>{
    const cells=line.split(',')
    assert.equal(cells.length,columns.length)
    return indices.map(index=>cells[index]).join(',')
  })].join('\n'),plots)
}

function warmupBars(csv) {
  return messagesFromCSV(csv).filter(line=>line.startsWith('PAIR|')).map(line=>{
    const [time,closeTime,open,high,low,close,volume]=line.split('|').slice(1,8).map(Number)
    assert.ok([time,closeTime,open,high,low,close,volume].every(Number.isFinite))
    return {time,closeTime,open,high,low,close,volume}
  })
}

async function capturedRows(reference,plots) {
  const raw=chartRows(await nativeCsv(reference),plots,reference.csvHeader)
  assert.equal(raw.length,reference.rows)
  assert.equal(raw[0].bar.time,reference.firstBar)
  assert.equal(raw.at(-1).bar.time,reference.lastBar)
  if(reference.confirmedRows===undefined)return {raw,confirmed:raw}
  const forming=plots.indexOf(reference.formingColumn)
  assert.ok(forming>=0)
  assert.equal(reference.confirmedRows,raw.length-1)
  assert.ok(raw.every((row,i)=>row.values[forming]===Number(i===reference.confirmedRows)))
  return {raw,confirmed:raw.slice(0,reference.confirmedRows)}
}

async function requestedSeries(reference) {
  originalSource(reference)
  const {confirmed}=await capturedRows(reference,reference.plots)
  const timeClose=reference.plots.indexOf(reference.closeTimeColumn)
  assert.ok(timeClose>=0)
  const bars=confirmed.map(({bar,values})=>({...bar,closeTime:values[timeClose]}))
  assert.ok(bars.every((bar,i)=>bar.closeTime>bar.time&&(i===0||bar.time===bars[i-1].closeTime)))
  const {sourceLines,...metadata}=reference
  return {feed:{symbol:reference.symbol,timeframe:reference.timeframe,bars},
    proof:{...metadata,deliveredBars:bars.length,lastClose:bars.at(-1).closeTime}}
}

async function replayLegacyRequestFixture(page,file,digest) {
  const text=(await readFile(path.join(replayInputs,file),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(text),digest)
  const fixture=JSON.parse(text), {symbol,timeframe,session}=fixture
  const primary={symbol,timeframe,session:'regular',symbolInfo:{ticker:'BTCUSDT',tickerid:symbol,prefix:'BINANCE',
    timezone:'Etc/UTC',session,currency:'USDT',type:'crypto',mintick:0.01,pointvalue:1}}
  const history=warmupBars(await nativeCsv(fixture.warmup))
  const requested=fixture.requestedData?await requestedSeries(fixture.requestedData):undefined
  const captures=[], compilations=[]
  for(const reference of fixture.captures){
    const {sourceLines,...proof}=reference
    const plots=reference.plots??fixture.plots
    const {raw,confirmed:rows}=await capturedRows(reference,plots)
    const first=history.findIndex(bar=>bar.time===reference.firstBar), offset=fixture.warmup.bars
    assert.ok(first>=offset)
    const opening=history.slice(first-offset,first)
    assert.equal(opening[0].time+offset*day,reference.firstBar)
    const inputBars=[...opening,...rows.map(({bar})=>({...bar,closeTime:bar.time+day}))]
    assert.ok(inputBars.every((bar,i)=>i===0||bar.time===inputBars[i-1].closeTime))
    const feeds=requested&&reference.expectedReads?.length?[requested.feed]:[]
    const run=await executeChart(page,originalSource(reference),inputBars,primary,false,plots,feeds,[],
      'static',{},[],{reads:true})
    const checks=Object.fromEntries(plots.map((plot,index)=>[plot,
      compareChartSeries(run.plots?.[plot]?.slice(offset),rows,index,sameNumericValue)]))
    for(const [plot,sample] of Object.entries(reference.plotSamples??{}))
      for(const [field,expected] of Object.entries(sample))assert.equal(checks[plot][field],expected)
    const hostDifferences=[]
    const referenceByTime=new Map(history.slice(first).map(bar=>[bar.time,bar]))
    for(const {bar} of raw){
      const existing=referenceByTime.get(bar.time)
      if(!existing)continue
      for(const field of priceFields)if(!sameNumericValue(existing[field],bar[field]))
        hostDifferences.push({time:bar.time,field,warmup:existing[field],chart:bar[field]})
    }
    if(reference.expectedHostDifferences)assert.deepEqual(hostDifferences,reference.expectedHostDifferences)
    captures.push({...proof,expected:'model',status:run.status,message:run.message??null,prepared:run.prepared,
      rendered:run.rendered,reads:run.reads,inputBars:inputBars.length,warmupFirst:opening[0].time,
      ...(reference.plots?{checks}:{check:checks[plots[0]]}),hostDifferences,
      openAtExport:raw.at(-1).bar.time+day>Date.parse(reference.downloadedAt)})
  }
  for(const reference of fixture.compilations){
    const {sourceLines,status:expected,...proof}=reference
    const run=await executeChart(page,originalSource(reference),history.slice(-45),primary,false,[],[],[],
      'static',{},[],{reads:true})
    const message=run.message??null
    const matched=run.status===expected&&run.rendered===(expected==='model')&&run.prepared===run.rendered&&
      (expected==='model'?message===null:message===`第 ${reference.line} 行，第 ${reference.column} 欄：${reference.text}`)
    compilations.push({...proof,expected,status:run.status,message,prepared:run.prepared,rendered:run.rendered,reads:run.reads,matched})
  }
  const runtimeErrors=[]
  for(const reference of fixture.runtimeErrors??[]){
    const {sourceLines,status:expected,...proof}=reference
    const feed={symbol:reference.invalidSymbol,timeframe:'1D',error:{status:404,message:reference.text}}
    const run=await executeChart(page,originalSource(reference),history.slice(-45),primary,false,[],[feed],[],
      'static',{},[],{reads:true})
    const message=run.message??null
    const matched=run.status==='diagnostic'&&run.prepared&&!run.rendered&&message?.endsWith(reference.text)===true
    runtimeErrors.push({...proof,expected,status:run.status,message,prepared:run.prepared,rendered:run.rendered,reads:run.reads,matched})
  }
  const checked=captures.flatMap(c=>c.check?[c.check]:Object.values(c.checks))
  return {source:fixture.source,fixture:'testdata/'+file,fixture_sha256:digest,symbol,timeframe,
    warmup:fixture.warmup,captures,compilations,comparisons:checked.reduce((n,c)=>n+c.compared,0),
    differences:checked.reduce((n,c)=>n+c.differences,0),diagnostics:compilations.filter(c=>c.expected==='diagnostic').length,
    ...(requested?{requestedData:requested.proof}:{}),
    ...(fixture.runtimeErrors?{runtimeErrors}:{})}
}

async function replayNativeLegacyRequestBudget(page) {
  const budget=await replayLegacyRequestFixture(page,fixtureName,fixtureHash)
  const scopes=await replayLegacyRequestFixture(page,scopesName,scopesHash)
  const transfers=await replayLegacyRequestFixture(page,transfersName,transfersHash)
  const extraction=await replayLegacyRequestFixture(page,extractionName,extractionHash)
  const tuples=await replayLegacyRequestFixture(page,tuplesName,tuplesHash)
  return {...budget,scopes,transfers,extraction,tuples}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeLegacyRequestBudget(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    for(const evidence of [report,report.scopes,report.transfers,report.extraction,report.tuples]){
      const failed=[...evidence.compilations,...(evidence.runtimeErrors??[])].filter(c=>!c.matched)
      console.log(JSON.stringify({fixture:evidence.fixture,comparisons:evidence.comparisons,differences:evidence.differences,
        captures:evidence.captures.map(c=>[c.id,c.status,(c.check?[c.check]:Object.values(c.checks)).map(p=>p.differences),c.message]),
        compilations:evidence.compilations.length,failed:failed.map(c=>[c.id,c.status,c.message])}))
      if(evidence.differences||failed.length)process.exitCode=1
    }
  })
}

module.exports={replayNativeLegacyRequestBudget}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
