const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue} = require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName='pine-tv-company-events-20261123.json'
const fixtureHash='e3ce4593cc503db4929da18b17995a34848d4a1704dafc675cc909d12dde8756'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const barKeys=['time','closeTime','open','high','low','close','volume']
const chartTitles=['chart_time','chart_close_time','chart_open','chart_high','chart_low','chart_close','chart_volume']
const suffixes=['on_on','off_on','on_off','off_off']
const names=fields=>fields.flatMap(({name})=>suffixes.map(suffix=>name+'_'+suffix))
const check=()=>({compared:0,missing:0,differences:0,firstValid:null})

function number(cell) {
  if(cell==='' || cell==='NaN' || cell==='null')return null
  assert.ok(/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cell),cell)
  const value=Number(cell)
  assert.ok(Number.isFinite(value),cell)
  return value
}

function row(cells,titles) {
  assert.equal(cells.length,barKeys.length+titles.length)
  const values=cells.map(number)
  const bar=Object.fromEntries(barKeys.map((key,i)=>[key,values[i]]))
  assert.ok(barKeys.every(key=>Number.isFinite(bar[key])) && bar.time<bar.closeTime)
  return {bar,values:Object.fromEntries(titles.map((name,i)=>[name,values[barKeys.length+i]]))}
}

function parseLogRows(messages,version,titles) {
  return messages.filter(message=>message.startsWith('COMPANY'+version+'|'))
    .map(message=>row(message.split('|').slice(1),titles))
}

function parseChartRows(raw,titles) {
  const [header,...rows]=raw.trimEnd().split(/\r?\n/).map(line=>line.split(','))
  assert.equal(header.slice(0,6).join(','),'time,open,high,low,close,Volume')
  const indexes=[...chartTitles,...titles].map(name=>{
    const i=header.indexOf(name)
    assert.ok(i>5 && i===header.lastIndexOf(name),name)
    return i
  })
  return rows.map(cells=>{
    assert.equal(cells.length,header.length)
    const result=row(indexes.map(i=>cells[i]),titles)
    assert.equal(result.bar.time,Number(cells[0])*1000)
    for(const [i,key] of barKeys.slice(2).entries())assert.equal(result.bar[key],Number(cells[i+1]))
    return result
  })
}

async function reference(fixture,capture) {
  const bytes=await readFile(path.join(replayInputs,capture.file))
  assert.equal(sha(bytes),capture.sha256,capture.file)
  const fields=fixture.fields.filter(f=>capture.version>4 || f.field!=='standardized')
  const titles=names(fields)
  if(capture.format==='chart-csv')return {...capture,rows:parseChartRows(bytes.toString('utf8'),titles),titles}
  const messages=messagesFromCSV(bytes.toString('utf8'))
  const period=capture.version===5&&capture.timeframe==='1D'?'D':capture.timeframe
  const {symbol,timezone,currency,session,mintick}=fixture.chart
  assert.deepEqual(messages.filter(line=>line.startsWith('COMPANYMETA')),
    [['COMPANYMETA'+capture.version,symbol,period,timezone,currency,session,mintick].join('|')])
  return {...capture,rows:parseLogRows(messages,capture.version,titles),titles}
}

// The ex-date and split event values come from the native hourly gap pulses.
// The daily tape supplies the session boundary. Capture the opening carry only
// as an initial value, since its original event is outside the exported range.
function actionDatasets(fixture,refs) {
  const day=refs.find(ref=>ref.version===6&&ref.timeframe==='1D').rows
  const hour=refs.find(ref=>ref.version===6&&ref.timeframe==='60').rows
  const hourly=new Map(hour.map(record=>[record.bar.time,record]))
  const earliest=refs.find(ref=>ref.version===4&&ref.timeframe==='60').rows[0]
  const actions=[]
  const datasets=fixture.fields.map(({name,kind,field,ticker})=>{
    const unit=kind==='splits'?'ratio':'TWD/share'
    const items=[]
    if(kind!=='earnings'){
      let previous=earliest.values[name+'_off_on']
      assert.equal(previous,earliest.values[name+'_off_off'])
      assert.equal(previous,day[0].values[name+'_off_on'])
      if(previous!==null)items.push({time:earliest.bar.time-1,value:previous})
      const changes=[]
      for(const [i,current] of day.entries()){
        const value=current.values[name+'_on_on'], carry=current.values[name+'_off_on']
        const cleared=previous!==null && carry===null
        if(value!==null || cleared){
          const tape=hourly.get(current.bar.time)
          assert.ok(tape,ticker+' '+name)
          for(const suffix of suffixes)assert.equal(tape.values[name+'_'+suffix],value)
          assert.equal(carry,value)
          const {time,closeTime}=current.bar
          assert.equal(day[i+1].values[name+'_off_off'],value)
          assert.equal(day[i+1].values[name+'_on_off'],value)
          items.push({time,value,openTime:time,closeTime,availableAt:time})
          changes.push({time,value})
        }
        previous=carry
      }
      actions.push({name,kind,field,ticker,initial:items[0]?.time===earliest.bar.time-1?items[0].value:null,changes})
    }
    return {kind,field,ticker,dataset:{unit,items}}
  })
  return {datasets,actions}
}

function compare(result,actual,expected,time) {
  result.compared++
  if(expected===null)result.missing++
  else result.firstValid??=time
  if(!sameNumericValue(actual,expected)){
    result.differences++
    result.first??={time,expected,actual:actual??null,present:actual!==undefined}
  }
}

function sourceOf(program) {
  const source=program.sourceLines.join('\n')
  assert.equal(sha(source),program.source_sha256)
  return source
}

async function readCompanyEventReferences() {
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const refs=await Promise.all(fixture.captures.map(capture=>reference(fixture,capture)))
  return {fixture,refs}
}

function companyMarket({symbol,session,timezone,currency,mintick},timeframe) {
  return {symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker:'2330',prefix:'TWSE_DLY',
    timezone,currency,mintick,type:'stock',session:'0900-1330:23456',pointvalue:1}}
}

async function replayNativeCompanyEvents(page) {
  const {fixture,refs}=await readCompanyEventReferences()
  const {datasets,actions}=actionDatasets(fixture,refs)
  const comparedNames=names(actions)
  const captures=[]
  const marketFor=timeframe=>companyMarket(fixture.chart,timeframe)
  for(const {rows,titles,version,timeframe,format,file,sha256} of refs){
    assert.ok(rows.every((r,i)=>!i||r.bar.time>=rows[i-1].bar.closeTime))
    const legacy=version===4
    const bars=rows.map(r=>r.bar)
    const program=fixture.sources[version]
    const inputs=legacy?datasets.filter(d=>d.field!=='standardized'):datasets
    // This replay isolates ex-date observations. The actual EPS comparison
    // loads an independent issuer dataset in pine-native-earnings.cjs.
    const scope=[...comparedNames,...(legacy?chartTitles:[])]
    const run=await executeChart(page,sourceOf(program),bars,marketFor(timeframe),false,scope,[],inputs,
      'static',{},[],{logs:!legacy,reads:true})
    const checks=Object.fromEntries(scope.map(name=>[name,check()]))
    for(const [i,r] of rows.entries())for(const name of scope){
      const expected=r.values[name]??(name.startsWith('chart_')?r.bar[barKeys[chartTitles.indexOf(name)]]:null)
      const actual=run.plots?.[name]?.[i]
      compare(checks[name],actual?.time===r.bar.time?actual.value:undefined,expected,r.bar.time)
    }
    const logChecks=Object.fromEntries([...barKeys,...comparedNames].map(name=>[name,check()]))
    const logs=legacy?[]:parseLogRows(pineMessages(run.logs,/^COMPANY[56]\|/),version,titles)
    if(!legacy)for(const [i,r] of rows.entries()){
      const record=logs[i]?.bar.time===r.bar.time?logs[i]:undefined
      for(const name of barKeys)compare(logChecks[name],record?.bar[name],r.bar[name],r.bar.time)
      for(const name of comparedNames)compare(logChecks[name],record?.values[name],r.values[name],r.bar.time)
    }
    const earningsNative=Object.fromEntries(titles.filter(name=>name.startsWith('tsm_')&&!comparedNames.includes(name))
      .map(name=>[name,rows.reduce((n,r)=>n+(r.values[name]!==null),0)]))
    captures.push({version,timeframe,format,file,sha256,source_sha256:program.source_sha256,
      first:bars[0].time,last:bars.at(-1).time,bars:bars.length,status:run.status,message:run.message,reads:run.reads,
      logs:logs.length,checks,logChecks,earningsNative})
  }
  const diagnostics=[]
  for(const program of fixture.diagnostics){
    const run=await executeChart(page,sourceOf(program),[refs[0].rows[0].bar],marketFor('1D'))
    const name=program.message.split("'")[1]
    diagnostics.push({reference:program.message,line:program.line,source_sha256:program.source_sha256,status:run.status,
      prepared:run.prepared,message:run.message,matched:run.status==='diagnostic'&&run.message?.includes(name)===true})
  }
  const metrics=captures.flatMap(c=>[...Object.values(c.checks),...Object.values(c.logChecks)])
  const sum=key=>metrics.reduce((n,c)=>n+c[key],0)
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,chart:fixture.chart,
    etf:fixture.etf,actions,captures,diagnostics,comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences')}
}

function companyEventsSucceeded(report) {
  return report.differences===0 && report.diagnostics.every(d=>d.matched) &&
    report.captures.every(c=>c.status==='model' && c.logs===(c.version===4?0:c.bars))
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeCompanyEvents(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,missing:report.missing,differences:report.differences,
      captures:report.captures.map(c=>[c.version,c.timeframe,c.bars,c.status,c.logs,c.message??null,
        Object.entries(c.checks).filter(([,v])=>v.differences).map(([k,v])=>[k,v.differences,v.first])]),
      diagnostics:report.diagnostics}))
    if(!companyEventsSucceeded(report))process.exitCode=1
  })
}

module.exports={replayNativeCompanyEvents,companyEventsSucceeded,readCompanyEventReferences,companyMarket,row,sourceOf}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
