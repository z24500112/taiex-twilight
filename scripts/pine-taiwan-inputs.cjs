// node --experimental-strip-types scripts/pine-taiwan-inputs.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {withPineBrowser,executeChart,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {siteFeedFromInputs} = require('./pine-taiwan-replay.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-inputs-20261125.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(join(replayInputs,file))
const byTime=bars=>new Map(bars.map(bar=>[bar.time,bar]))
const numeric=cell=>{
  if(cell==='NaN')return null
  assert.ok(cell && Number.isFinite(Number(cell)),cell)
  return Number(cell)
}
const columns=(fields,cells)=>{
  assert.equal(cells.length,fields.length)
  return Object.fromEntries(fields.map((field,i)=>[field,cells[i]]))
}
const prices=(bar,fields)=>fields.map(key=>bar?.[key])

async function readChecked(spec) {
  const bytes=await read(spec.file)
  assert.equal(sha(bytes),spec.sha256,spec.file)
  return bytes
}

function parseLine(fields,line) {
  const [tag,chart,ref,values,text,extra]=line.split('|')
  assert.deepEqual([tag,extra],['TWIN',undefined])
  const group=(kind,raw)=>columns(fields[kind],raw.split(',').map(numeric))
  return {chart:group('chart',chart),ref:group('ref',ref),values:group('values',values),text:columns(fields.text,text.split(','))}
}

async function captured(spec,fields) {
  const raw=gunzipSync(await readChecked(spec))
  assert.equal(sha(raw),spec.raw_sha256,spec.id)
  const rows=raw.toString().trimEnd().split('\n').map(line=>{
    const match=/^\[([^\]]+)\]: (TWIN\|.+)$/.exec(line)
    assert.ok(match,line)
    const row=parseLine(fields,match[2])
    assert.equal(Date.parse(match[1]),row.chart.time)
    return row
  })
  assert.deepEqual([rows.length,rows[0].chart.time,rows.at(-1).chart.time],[spec.rows,spec.first,spec.last])
  return {...spec,rows}
}

async function referenceBars(spec, prefix, fields) {
  const raw=gunzipSync(await read(spec.file))
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const bars=messagesFromCSV(raw.toString()).filter(line=>line.startsWith(prefix)).map(line=>
    columns(fields,line.split('|')[1].split(',').map(numeric)))
  assert.equal(bars.length,spec.rows??spec.bars,spec.file)
  return byTime(bars)
}

async function siteHistory(fixture) {
  const [packed,daily,higher,{createPineFeed}]=await Promise.all([
    readChecked(fixture.site),readChecked(fixture.dailyHistory).then(JSON.parse),
    readChecked(fixture.higherHistory).then(JSON.parse),import('../web/src/pine-feed.ts'),
  ])
  const site=JSON.parse(gunzipSync(packed))
  const configurations=[[fixture.symbol,'1D',180],['TPEX:6488','1M',59],[fixture.symbol,'1W',259],[fixture.symbol,'1M',59]]
  assert.equal(site.cutoff,fixture.closedThrough)
  const fields=fixture.fields.chart
  const series=await Promise.all(configurations.map(async ([symbol,timeframe,count])=>{
    const dailySpec=daily.captures.find(item=>item.id===fixture.dailyHistory.capture)
    const higherSpec=higher.captures.find(item=>item.symbol===symbol&&item.timeframe===timeframe&&item.version===6)
    const source=await referenceBars(timeframe==='1D'?dailySpec:higherSpec,timeframe==='1D'?'TWHP|':'TWM6|',fields)
    const {feed,calendars}=await siteFeedFromInputs(async name=>site.files[name],{symbol},createPineFeed,site.cutoff)
    try{
      const market={symbol,timeframe,session:fixture.session,symbolInfo:await feed.lookupSymbolInfo(symbol)}
      const available=(await feed.loadRange(market,{})).filter(bar=>!bar.forming)
      // The site has no 24 November close in this snapshot. The November
      // weekly and monthly bars are later than the verified historical window.
      const complete=available.filter(bar=>bar.closeTime<=Date.parse('2026-11-23T13:25:00+08:00'))
      const bars=complete.slice(-count)
      assert.equal(bars.length,count,symbol+' '+timeframe)
      if(timeframe==='1D')assert.equal(bars.at(-1).time,Date.parse('2026-11-23T09:00:00+08:00'))
      for(const bar of bars)assert.deepEqual(prices(bar,fields),prices(source.get(bar.time),fields),`${symbol}/${timeframe} ${bar.time}`)
      return {...market,bars,calendars,index:byTime(bars)}
    }finally{feed.destroy()}
  }))
  return series
}

async function secondaryDailyHistory(fixture) {
  const {manifest,input,capture,rows}=fixture.secondaryDaily
  const [{feeds},nativeBytes,site,{createPineFeed}]=await Promise.all([
    readChecked(manifest).then(JSON.parse),readChecked(input).then(gunzipSync),
    readChecked(fixture.site).then(gunzipSync).then(JSON.parse),import('../web/src/pine-feed.ts'),
  ])
  const spec=feeds.find(spec=>spec.id===capture)
  assert.equal(spec.file,input.file)
  assert.equal(sha(nativeBytes),spec.csv_sha256)
  assert.equal(site.cutoff,fixture.closedThrough)
  const {symbol,timeframe,session,tag}=spec,fields=fixture.fields.chart
  const values=messagesFromCSV(nativeBytes.toString()).filter(line=>line.startsWith(tag+'|')).map(line=>
    columns(fields,line.split('|')[1].split(',').slice(0,fields.length).map(numeric)))
  const native=byTime(values)
  assert.equal(native.size,spec.bars)
  const {feed}=await siteFeedFromInputs(async name=>site.files[name],{symbol},createPineFeed,site.cutoff)
  try{
    const market={symbol,timeframe,session,symbolInfo:await feed.lookupSymbolInfo(symbol)}
    const bars=(await feed.loadRange(market,{})).filter(bar=>!bar.forming&&
      bar.closeTime<=Date.parse('2026-11-23T13:25:00+08:00')).slice(-rows)
    assert.equal(bars.length,rows,symbol+' '+timeframe)
    for(const bar of bars)assert.deepEqual(prices(bar,fields),prices(native.get(bar.time),fields),`${symbol}/${timeframe} ${bar.time}`)
    return {...market,bars,index:byTime(bars)}
  }finally{feed.destroy()}
}

function checkValue(checks,key,time,expected,actual,decimalPlaces) {
  const check=checks[key]??={compared:0,missing:0,differences:0,firstValid:null,maxError:0}
  check.compared++
  if(expected===null)check.missing++
  else check.firstValid??=time
  if(actual===expected)return
  if(Number.isFinite(actual)&&Number.isFinite(expected)&&!(Number.isSafeInteger(actual)&&Number.isSafeInteger(expected))){
    const error=Math.abs(actual-expected)
    check.maxError=Math.max(check.maxError,error)
    if(decimalPlaces!==undefined ? Number(actual.toFixed(decimalPlaces))===expected : error<=1.1e-10)return
  }
  check.differences++
  check.firstDifference??={time,expected,actual:actual??null}
}

function compare(fixture,spec,frame,history,sourceSHA) {
  const actual=byTime(pineMessages(frame.logs,/^TWIN\|/).map(line=>{
    const row=parseLine(fixture.fields,line)
    return {...row,time:row.chart.time}
  }))
  const plot=byTime(frame.plots.Signal??[]), checks={}
  const remote=history.find(data=>data.symbol===spec.requested&&data.timeframe===spec.requestedTimeframe)
  assert.equal(actual.size,spec.rows.length,spec.id)
  for(const row of spec.rows){
    const {time}=row.chart
    assert.deepEqual(prices(history[0].index.get(time),fixture.fields.chart),prices(row.chart,fixture.fields.chart))
    assert.deepEqual(prices(remote.index.get(row.ref.time),fixture.fields.chart),prices(row.ref,fixture.fields.chart))
    const got=actual.get(time)
    for(const [group,fields] of Object.entries(fixture.fields))
      for(const field of fields)checkValue(checks,group+'.'+field,time,row[group][field],got?.[group][field],10)
    checkValue(checks,'plot.Signal',time,row.values.signal,plot.get(time)?.value,10)
  }
  return {id:spec.id,version:spec.version,source_sha256:sourceSHA,rows:spec.rows.length,
    settings:spec.values,reads:frame.reads.filter(([kind])=>kind!=='calendar'),
    checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview build and report path')
  const raw=await read(fixtureFile), fixture=JSON.parse(raw)
  const [history,samples]=await Promise.all([siteHistory(fixture),Promise.all(fixture.captures.map(c=>captured(c,fixture.fields)))])
  const byId=new Map(samples.map(spec=>[spec.id,spec]))
  const [{bars,calendars,symbol,timeframe,session,symbolInfo},...other]=history
  const market={symbol,timeframe,session,symbolInfo}
  const feeds=other.flatMap(({symbol,timeframe,bars,symbolInfo})=>[timeframe,timeframe.slice(1)].map(tf=>({symbol,timeframe:tf,bars,symbolInfo})))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[], inputSchemas={}
    for(const [program,ids] of [['v6',['v6-default','v6-edited']],['v5',['v5-default','v5-disabled','v5-carried']]]){
      const meta=fixture.sources[program]
      const source=(await readChecked(meta)).toString()
      const steps=ids.map(id=>byId.get(id))
      const schema=await executeChart(page,source,bars,market,false,['Signal'],feeds,[],'static',{},[],
        {inputs:true,calendars})
      assert.equal(schema.status,'model',schema.message)
      assert.equal(schema.inputs.length,14)
      inputSchemas[program]=schema.inputs
      const keyOf=new Map(schema.inputs.map(input=>[input.title,input.key]))
      const initialInputs=Object.fromEntries(schema.inputs.map(input=>[input.key,input.defval]))
      const overrides=steps.slice(1).map(step=>Object.fromEntries(Object.entries(step.values).map(([title,value])=>{
        assert.ok(keyOf.has(title),title)
        return [keyOf.get(title),value]
      })))
      const run=await executeChart(page,source,bars,market,false,['Signal'],feeds,[],'static',{},[],
        {logs:true,reads:true,calendars,initialInputs,inputUpdates:overrides})
      assert.equal(run.status,'model',run.message)
      assert.equal(run.inputFrames.length,steps.length)
      const chosen={...initialInputs}
      for(const [i,step] of steps.entries()){
        if(i)Object.assign(chosen,overrides[i-1])
        const frame=run.inputFrames[i]
        assert.deepEqual(frame.values,chosen,step.id)
        cases.push(compare(fixture,step,frame,history,meta.sha256))
      }
    }
    const summary={...totals(cases.map(c=>c.totals)),cases:cases.length,
      inputs:Object.fromEntries(history.map(h=>[h.symbol+'/'+h.timeframe,h.bars.length])),
      maxError:Math.max(...cases.flatMap(c=>Object.values(c.checks).map(v=>v.maxError)))}
    const inputs={native:sha(raw),site:fixture.site.sha256,daily:fixture.dailyHistory.sha256,higher:fixture.higherHistory.sha256}
    const report={fixture:fixtureFile,inputs,runtime_sha256,method:'static-parameter-updates',referenceDecimals:10,
      inputSchemas,cases,summary,passed:cases.length===5&&summary.differences===0}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(summary))
    if(!report.passed)process.exitCode=1
  })
}
module.exports={siteHistory,secondaryDailyHistory,checkValue}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
