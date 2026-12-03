const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {row,sourceOf}=require('./pine-native-company-events.cjs')

const fixtureName='pine-tv-intrabars-20261123.json'
const fixtureHash='bd26f9162ad2b4fba6a8b8779fb2b5f8517a4ca85474d78991aecc852ff930a5'
const gapsName='pine-tv-intrabar-gaps-20261123.json'
const gapsHash='f21a30079c597ae5fd81d20c78a48c2d6f65e8a6b6ca93cedc4893b3e2a3d93a'
const durations=['2','3']
const barKeys=['time','closeTime','open','high','low','close','volume']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const value=s=>s==='' || s==='na' || s==='NaN' || s==='null'?null:Number(s)
const cell=s=>s==='na'?'':s

async function readCapture(capture) {
  const bytes=await readFile(path.join(replayInputs,capture.file))
  assert.equal(sha(bytes),capture.sha256,capture.file)
  return bytes.toString('utf8')
}

async function readFixture(name,hash) {
  const raw=(await readFile(path.join(replayInputs,name),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),hash,name)
  return JSON.parse(raw)
}

function bounds(capture,bars) {
  assert.equal(bars.length,capture.bars)
  assert.equal(bars[0].time,capture.first)
  assert.equal(bars.at(-1).time,capture.last)
  assert.ok(bars.every((b,i)=>!i || b.time>=bars[i-1].closeTime),capture.file)
}

function metadata(messages,tag,chart,timeframe) {
  assert.deepEqual(messages.filter(line=>line.startsWith(tag+'|')),
    [[tag,chart.symbol,timeframe,chart.timezone,chart.currency,chart.session,chart.mintick].join('|')])
}

async function tape(capture,chart) {
  const messages=messagesFromCSV(await readCapture(capture))
  metadata(messages,'LTFTAPEMETA',chart,capture.timeframe)
  const bars=messages.filter(line=>line.startsWith('LTFTAPE|')).map(line=>row(line.split('|').slice(1),[]).bar)
  bounds(capture,bars)
  return {symbol:chart.symbol,timeframe:capture.timeframe,bars}
}

function modernRows(messages,tag,columns,tupleFields) {
  const expected=1+barKeys.length+columns.length
  return messages.filter(line=>line.startsWith(tag+'|')).map(line=>{
    const words=line.split('|')
    assert.equal(words.length,expected+durations.length)
    const main=row(words.slice(1,expected).map(cell),columns)
    const arrays=Object.fromEntries(words.slice(expected).map((list,i)=>[durations[i],list===''?[]:
      list.split(';').map(entry=>{
        const tuple=entry.split(',').map(value)
        assert.equal(tuple.length,tupleFields.length)
        assert.ok(tuple.every(c=>c===null || Number.isFinite(c)))
        return tuple
      })]))
    return {...main,arrays}
  })
}

function legacyRows(raw,columns,knownBars,start=-Infinity,end=Infinity) {
  const [header,...lines]=raw.trimEnd().split(/\r?\n/).map(line=>line.split(','))
  assert.equal(header.slice(0,6).join(','),'time,open,high,low,close,Volume')
  const indexes=columns.map(name=>{
    const i=header.indexOf(name)
    assert.ok(i>5 && i===header.lastIndexOf(name),name)
    return i
  })
  return lines.flatMap(cells=>{
    assert.equal(cells.length,header.length)
    const time=Number(cells[0])*1000
    if(time<start||time>=end)return []
    const exact=knownBars.get(time)
    assert.ok(exact,'Missing matching TradingView five-minute candle')
    const comparison=row([String(time),String(exact.closeTime),...cells.slice(1,6),...indexes.map(i=>cells[i])],columns)
    assert.deepEqual(comparison.bar,exact)
    if(columns.includes('parentEnd'))assert.equal(comparison.values.parentEnd,exact.closeTime)
    return [comparison]
  })
}

function metric(){return {compared:0,missing:0,differences:0,firstValid:null}}
function compare(result,actual,expected,time,element) {
  result.compared++
  if(expected===null)result.missing++
  else result.firstValid??=time
  if(!sameNumericValue(actual,expected)){
    result.differences++
    result.first??={time,element,expected,actual:actual??null,present:actual!==undefined}
  }
}

function comparePlots(rows,columns,plots) {
  return Object.fromEntries(columns.map(name=>{
    const check=metric()
    for(const [i,{bar,values}] of rows.entries()){
      const point=plots?.[name]?.[i]
      compare(check,point?.time===bar.time?point.value:undefined,values[name],bar.time)
    }
    return [name,check]
  }))
}

function compareTuples(rows,actual,tupleFields,skipInput) {
  const byTime=new Map(actual.map(r=>[r.bar.time,r]))
  assert.equal(byTime.size,actual.length,'Native and replay logs should have one entry per chart bar')
  return Object.fromEntries(durations.map(tf=>{
    const checks=Object.fromEntries(['length',...tupleFields].map(name=>[name,metric()]))
    for(const {bar,arrays} of rows){
      const expected=arrays[tf], observed=byTime.get(bar.time)?.arrays[tf]
      compare(checks.length,observed?.length,expected.length,bar.time)
      for(const [i,tuple] of expected.entries())for(const [j,field] of tupleFields.entries()){
        if(skipInput?.(tf,bar.time,tuple[0],field)){
          checks[field].excluded=(checks[field].excluded??0)+1
          continue
        }
        compare(checks[field],observed?.[i]?.[j],tuple[j],bar.time,i)
      }
    }
    return [tf,checks]
  }))
}

function compareInputs(rows,feeds) {
  const checks={matched:0,differences:0}
  for(const feed of feeds){
    const byStart=new Map(feed.bars.map(b=>[b.time,b]))
    for(const {bar,arrays} of rows)for(const tuple of arrays[feed.timeframe]){
      const source=byStart.get(tuple[0])
      if(source && barKeys.every((key,i)=>sameNumericValue(source[key],tuple[i])))checks.matched++
      else {
        checks.differences++
        checks.first??={time:bar.time,requested:tuple.slice(0,barKeys.length),source}
      }
    }
  }
  return checks
}

async function replayNativeIntrabars(page){
  const fixture=await readFixture(fixtureName,fixtureHash), {chart,tupleFields}=fixture
  sourceOf(fixture.tape)
  const feeds=await Promise.all(fixture.tapes.map(c=>tape(c,chart)))
  const [prefix,ticker]=chart.symbol.split(':')
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:chart.session,symbolInfo:{...chart,
    tickerid:chart.symbol,ticker,prefix,type:'stock',session:chart.exchangeHours,pointvalue:1}}
  const captures=[], knownBars=new Map()
  for(const capture of fixture.captures){
    const {version}=capture, program=fixture.programs[version], columns=program.columns
    const raw=await readCapture(capture), modern=version>=5, tag='LTFMAIN'+version
    const messages=modern?messagesFromCSV(raw):[]
    if(modern)metadata(messages,'LTFMETA'+version,chart,chart.timeframe)
    const rows=modern?modernRows(messages,tag,columns,tupleFields):legacyRows(raw,columns,knownBars)
    const bars=rows.map(r=>r.bar)
    bounds(capture,bars)
    if(version===6)for(const bar of bars)knownBars.set(bar.time,bar)
    const run=await executeChart(page,sourceOf(program),bars,market,false,columns,feeds,[],
      'static',{},[],{logs:modern,reads:true})
    const checks=comparePlots(rows,columns,run.plots)
    const actual=modern?modernRows(pineMessages(run.logs,new RegExp('^'+tag+'\\|')),tag,columns,tupleFields):[]
    captures.push({...capture,source_sha256:program.source_sha256,status:run.status,message:run.message,reads:run.reads,
      checks,...(modern&&{logs:actual.length,inputs:compareInputs(rows,feeds),tuples:compareTuples(rows,actual,tupleFields)})})
  }
  const rejected=fixture.diagnostics
  const execution=await executeChart(page,sourceOf(rejected),[knownBars.values().next().value],market,false,[],feeds)
  const diagnostic={source_sha256:rejected.source_sha256,code:rejected.code,line:rejected.line,reference:rejected.message,
    status:execution.status,prepared:execution.prepared,message:execution.message,
    matched:execution.status==='diagnostic'&&execution.prepared&&
      /cannot (?:call array methods when id of array is|use an? array ID that is) ['"]?na\b/i.test(execution.message??'')}
  const checks=captures.flatMap(c=>[...Object.values(c.checks),...Object.values(c.tuples??{}).flatMap(t=>Object.values(t))])
  const sum=k=>checks.reduce((total,c)=>total+c[k],0)
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,source:fixture.source,chart,
    tapes:fixture.tapes,captures,diagnostic,comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences')}
}

function succeeded(report) {
  return report.differences===0 && report.diagnostic.matched && report.captures.every(c=>
    c.status==='model' && (c.version<5 || c.logs===c.bars && c.inputs.differences===0))
}

function compareLoggedValues(rows,actual,columns) {
  const byTime=new Map(actual.map(r=>[r.bar.time,r.values]))
  assert.equal(byTime.size,actual.length,'One log entry per chart bar')
  return Object.fromEntries(columns.map(name=>{
    const check=metric()
    for(const {bar,values} of rows)compare(check,byTime.get(bar.time)?.[name],values[name],bar.time)
    return [name,check]
  }))
}

function invalidRows(messages) {
  return messages.filter(line=>line.startsWith('LTFINVALID|')).map(line=>{
    const [tag,time,...cells]=line.split('|')
    assert.equal(cells.length,6,tag)
    assert.ok(cells.every(c=>c==='NaN'||c==='na'||Number.isFinite(Number(c))),line)
    return {bar:{time:Number(time)},values:Object.fromEntries(
      ['scalar','timeArray','closeArray','singleArray','validTimes','validCloses'].map((name,i)=>[name,value(cells[i])]))}
  })
}

async function replayNativeIntrabarGaps(page) {
  const fixture=await readFixture(gapsName,gapsHash),{chart,tupleFields,mismatchedInput}=fixture
  const tapeFixture=await readFixture(fixture.tapeFixture,fixture.tapeFixture_sha256)
  sourceOf(tapeFixture.tape)
  const feeds=await Promise.all(tapeFixture.tapes.map(c=>tape(c,tapeFixture.chart)))
  const secondary=tapeFixture.chart,[prefix,ticker]=secondary.symbol.split(':')
  for(const feed of feeds)feed.symbolInfo={...secondary,tickerid:secondary.symbol,ticker,prefix,
    session:secondary.exchangeHours,type:'stock',pointvalue:1}
  const [marketPrefix,marketTicker]=chart.symbol.split(':')
  const market={symbol:chart.symbol,timeframe:chart.timeframe,session:'regular',symbolInfo:{...chart,
    tickerid:chart.symbol,ticker:marketTicker,prefix:marketPrefix,type:'crypto',pointvalue:1}}
  const captures=[],knownBars=new Map(),tag='LTFGAPS'
  for(const {program,...capture} of fixture.captures){
    const {version}=capture,modern=version>=5,columns=program.columns,raw=await readCapture(capture)
    const rows=modern?modernRows(messagesFromCSV(raw),tag,columns,tupleFields):
      legacyRows(raw,columns,knownBars,fixture.start,fixture.endExclusive)
    const bars=rows.map(r=>r.bar)
    bounds(capture,bars)
    if(version===6)for(const bar of bars)knownBars.set(bar.time,bar)
    if(version===5)assert.deepEqual(bars,[...knownBars.values()])
    const run=await executeChart(page,sourceOf(program),bars,market,false,modern?[]:columns,feeds,[],
      'static',{},[],{logs:modern,reads:true})
    const actual=modern?modernRows(pineMessages(run.logs,/^LTFGAPS\|/),tag,columns,tupleFields):[]
    const checks=modern?compareLoggedValues(rows,actual,columns):comparePlots(rows,columns,run.plots)
    let inputs,tuples
    if(modern){
      inputs=compareInputs(rows,feeds)
      const {timeframe,parentTime,time,field,chartExport,requested}=mismatchedInput
      const source=feeds.find(f=>f.timeframe===timeframe).bars.find(b=>b.time===time)
      const expected=rows.find(r=>r.bar.time===parentTime).arrays[timeframe].find(t=>t[0]===time)
      assert.equal(source[field],chartExport)
      assert.equal(expected[tupleFields.indexOf(field)],requested)
      assert.deepEqual(inputs.first,{time:parentTime,source,requested:expected.slice(0,barKeys.length)})
      assert.equal(inputs.differences,1,'TradingView inputs differ at exactly one recorded child candle')
      tuples=compareTuples(rows,actual,tupleFields,(tf,parent,child,key)=>
        tf===timeframe&&parent===parentTime&&child===time&&key===field)
      assert.equal(tuples[timeframe][field].excluded,1)
    }
    captures.push({...capture,source_sha256:program.source_sha256,status:run.status,message:run.message,reads:run.reads,checks,
      ...(modern&&{logs:actual.length,inputs,tuples,
        empty:Object.fromEntries(durations.map(tf=>[tf,rows.filter(r=>r.values['n'+tf]===0).length]))})})
  }
  const invalid=[]
  const invalidFeed={symbol:fixture.invalidTicker,timeframe:'2',error:{status:404,message:'Fixture cannot resolve requested symbol'}}
  for(const {program,diagnostic,...capture} of fixture.invalid) {
    const rows=invalidRows(messagesFromCSV(await readCapture(capture)))
    const instants=rows.map(r=>r.bar.time)
    const bars=instants.map(time=>knownBars.get(time))
    assert.ok(bars.every(Boolean))
    const run=await executeChart(page,sourceOf(program),bars,market,false,[],[...feeds,invalidFeed],[],
      'static',{},[],{logs:true,reads:true})
    const actual=invalidRows(pineMessages(run.logs,/^LTFINVALID\|/))
    const rejectedSource=sourceOf(diagnostic.program)
    const checked=await executeChart(page,rejectedSource,bars,market,false,[],[invalidFeed])
    const unavailable={...invalidFeed,error:{status:503,message:'Fixture source is unavailable'}}
    const failed=await executeChart(page,rejectedSource.replace('ignore_invalid_symbol=false','ignore_invalid_symbol=true'),
      bars,market,false,[],[unavailable])
    assert.equal(failed.status,'diagnostic')
    assert.equal(failed.message,unavailable.error.message)
    invalid.push({...capture,source_sha256:program.source_sha256,status:run.status,message:run.message,reads:run.reads,
      logs:actual.length,instants,checks:compareLoggedValues(rows,actual,Object.keys(rows[0].values)),
      diagnostic:{source_sha256:diagnostic.program.source_sha256,reference:diagnostic.message,
        status:checked.status,prepared:checked.prepared,message:checked.message,
        matched:checked.status==='diagnostic'&&checked.prepared&&checked.message===diagnostic.message}})
  }
  const checks=[...captures,...invalid].flatMap(c=>[
    ...Object.values(c.checks),...Object.values(c.tuples??{}).flatMap(t=>Object.values(t)),
  ])
  const sum=key=>checks.reduce((total,c)=>total+c[key],0)
  return {fixture:'testdata/'+gapsName,fixture_sha256:gapsHash,source:fixture.source,chart,
    tapeFixture:fixture.tapeFixture,tapeFixture_sha256:fixture.tapeFixture_sha256,mismatchedInput,captures,invalid,
    comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences')}
}

function gapsSucceeded(report) {
  return report.differences===0 && report.captures.every(c=>
    c.status==='model' && (c.version<5 || c.logs===c.bars && c.inputs.differences===1 && c.tuples['2'].volume.excluded===1)) &&
    report.invalid.every(c=>c.status==='model' && c.logs===c.instants.length && c.diagnostic.matched)
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeIntrabars(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,missing:report.missing,differences:report.differences,
      captures:report.captures.map(c=>[c.version,c.bars,c.status,c.message??null,c.logs??null,c.inputs??null,
        Object.values(c.checks).reduce((n,k)=>n+k.differences,0),Object.fromEntries(Object.entries(c.tuples??{})
          .map(([tf,checks])=>[tf,Object.values(checks).reduce((n,k)=>n+k.differences,0)]))]),diagnostic:report.diagnostic}))
    if(!succeeded(report))process.exitCode=1
  })
}

module.exports={replayNativeIntrabars,succeeded,replayNativeIntrabarGaps,gapsSucceeded}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
