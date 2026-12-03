const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,sameNumericValue} = require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser} = require('./pine-test-browser.cjs')
const {readCompanyEventReferences,companyMarket,row,sourceOf} = require('./pine-native-company-events.cjs')

const minuteName='pine-tv-tsmc-intraday-eps-20261123.json'
const minuteHash='bc06753086ade3efa5b9b2216441bf9e8a45301c9e7a288ae90850d304956e45'
const earningsPath='internal/httpapi/pine_tsmc_earnings_releases.json'
const earningsHash='254e1494ab857f9b02c3757139c3a3d50d2f0b425f7ca1dbdcdaa6d6ab48c9ec'
const timingName='pine-tv-tsmc-earnings-clock-20261124.json'
const timingHash='7c71a6adc605cb8e720942a7f317361b4c968b658b24709f205c9e2f7c4c7391'
const observationsPath='internal/httpapi/pine_tsmc_earnings_observations.json'
const observationsHash='a6dcdd31fb8b61d7fc1f2f9b68233cd7abae94f77d3584a11a5e373263b13edd'
const suffixes=['on_on','off_on','on_off','off_off']
const gapVariants=['on_on','on_off']
const sha=data=>createHash('sha256').update(data).digest('hex')
const taipeiDate=time=>new Date(time+8*3_600_000).toISOString().slice(0,10)

async function readMinuteReferences() {
  const raw=(await readFile(path.join(replayInputs,minuteName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),minuteHash)
  const fixture=JSON.parse(raw)
  const refs=await Promise.all(fixture.captures.map(async capture=>{
    const bytes=await readFile(path.join(replayInputs,capture.file))
    assert.equal(sha(bytes),capture.sha256,capture.file)
    const messages=messagesFromCSV(bytes.toString('utf8'))
    assert.deepEqual(messages.filter(line=>line.startsWith('EPSMETA|')),
      [['EPSMETA',fixture.symbol,capture.timeframe,fixture.timezone,fixture.currency,fixture.session,fixture.mintick].join('|')])
    const rows=messages.filter(line=>line.startsWith('EPS|')).map(line=>row(line.split('|').slice(1),fixture.columns))
    assert.equal(rows.length,capture.bars)
    return {...capture,version:fixture.version,rows}
  }))
  return {fixture,refs}
}

async function readNativeTiming() {
  const raw=(await readFile(path.join(replayInputs,timingName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),timingHash)
  const fixture=JSON.parse(raw)
  const captures=await Promise.all(fixture.captures.map(async capture=>{
    sourceOf(capture)
    const bytes=await readFile(path.join(replayInputs,capture.file))
    assert.equal(sha(bytes),capture.sha256,capture.file)
    const records=messagesFromCSV(bytes.toString('utf8')).map(line=>line.split('|'))
    assert.equal(records.length,capture.rows)
    const {symbol,timeframe,timezone}=capture.chart
    const continuous=capture.id==='continuous'
    const meta=continuous?['EPSCONTMETA',symbol,timeframe,timezone,fixture.issuer]:['EPSTWMETA',symbol,timeframe,timezone]
    assert.deepEqual(records.at(-1),meta)
    const bounds=records.filter(([type])=>type===(continuous?'EPSBOUND':'EPSTWBOUND'))
    assert.deepEqual(bounds.map(cells=>Number(cells[1])).sort((a,b)=>a-b),capture.timeframes)
    const first=new Map(bounds.map(cells=>[cells[1],cells[3]]))
    const pulses=records.filter(cells=>cells[0]===(continuous?'EPSCONT':'EPSTW')&&cells[3]!==first.get(cells[1]))
    return {id:capture.id,file:capture.file,sha256:capture.sha256,source_sha256:capture.source_sha256,rows:capture.rows,pulses}
  }))
  const observationRaw=(await readFile(path.resolve(replayInputs,'..',observationsPath),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(observationRaw),observationsHash)
  const observations=JSON.parse(observationRaw)
  assert.equal(observations.fixture,'testdata/'+timingName)
  assert.equal(observations.issuer,fixture.issuer)
  return {samples:observations.samples,captures,
    evidence:{fixture:observations.fixture,fixture_sha256:timingHash,observations:observationsPath,observations_sha256:observationsHash,
      captures:captures.map(({pulses,...capture})=>({...capture,pulses:pulses.length}))}}
}

async function readSiteEarnings({samples,captures}) {
  const raw=(await readFile(path.resolve(replayInputs,'..',earningsPath),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),earningsHash)
  const [continuous,exchange]=captures
  const releases=JSON.parse(raw)
  assert.equal(samples.length,releases.length)
  return releases.map(release=>{
    const time=Date.parse(release.accepted_at)
    const historicalOpenTime=Date.parse(release.announcement_date+'T09:00:00+08:00')
    assert.ok(Number.isFinite(release.actual) && time>=historicalOpenTime && time<historicalOpenTime+24*60*60*1000)
    const observation=samples.find(s=>taipeiDate(s.open_time)===release.announcement_date)
    assert.equal(observation?.actual,release.actual)
    // Use the narrowest verified window. A lower-timeframe initialization
    // sample can repeat the previous quarter and is filtered at its boundary.
    const windows=continuous.pulses.filter(cells=>taipeiDate(Number(cells[3]))===release.announcement_date)
    assert.ok(windows.length>0&&windows.every(cells=>Number(cells.at(-1))===release.actual&&Number(cells.at(-2))===release.actual))
    const finest=windows.reduce((a,b)=>Number(a[1])<Number(b[1])?a:b)
    const start=Number(finest[3]),end=Number(finest[4])
    const minute=exchange.pulses.find(cells=>cells[1]==='1'&&Number(cells[3])===start&&Number(cells[5])===release.actual&&cells[5]===cells[6])
    assert.equal(observation.open_time,start)
    assert.equal(observation.close_time,minute?Number(minute[4]):end)
    assert.ok(observation.close_time<=end)
    return {time,value:release.actual,availableAt:time,historicalOpenTime,historicalIntradayTime:start}
  })
}

function comparePlots(rows,plots,prefix) {
  return Object.fromEntries(suffixes.map(suffix=>{
    const name=prefix+suffix
    const comparePulses=gapVariants.includes(suffix)
    const result={compared:rows.length,missing:0,differences:0,firstValid:null,differingBars:[]}
    const expectedPulses=[],actualPulses=[]
    for(const [i,{bar,values}] of rows.entries()){
      const expected=values[name]
      const plot=plots?.[name]?.[i]
      const actual=plot?.time===bar.time?plot.value:undefined
      if(expected===null)result.missing++
      else {
        result.firstValid??=bar.time
        if(comparePulses)expectedPulses.push({time:bar.time,value:expected})
      }
      if(!sameNumericValue(actual,expected)){
        result.differences++
        result.differingBars.push({time:bar.time,expected,actual:actual??null,present:actual!==undefined})
      }
      if(comparePulses && Number.isFinite(actual))actualPulses.push({time:bar.time,value:actual})
    }
    if(comparePulses){
      result.pulseAmountsMatch=JSON.stringify(expectedPulses.map(p=>p.value))===JSON.stringify(actualPulses.map(p=>p.value))
      result.pulseTimes={expected:expectedPulses,actual:actualPulses}
    }
    return [suffix,result]
  }))
}

async function checkRealtimeAvailability(page,items) {
  const release=items.find(point=>point.historicalIntradayTime===Date.parse('2026-04-16T09:00:00+08:00'))
  assert.ok(release)
  const availableAt=release.availableAt
  const before=availableAt-1
  const width=5*60_000
  const start=Math.floor(availableAt/width)*width
  const bar=(time,forming,volume)=>({time,closeTime:time+width,open:100,high:100,low:100,close:100,volume,forming})
  const market={symbol:'BINANCE:BTCUSDT',timeframe:'5',session:'regular',symbolInfo:{
    tickerid:'BINANCE:BTCUSDT',ticker:'BTCUSDT',prefix:'BINANCE',timezone:'Etc/UTC',session:'24x7',
    currency:'USDT',mintick:0.01,type:'crypto',
  }}
  const ticker='TWSE_DLY:2330'
  const source=[
    '//@version=6','indicator("Earnings availability")',
    'plot(request.earnings("'+ticker+'", earnings.actual, barmerge.gaps_on, barmerge.lookahead_on), "on")',
    'plot(request.earnings("'+ticker+'", earnings.actual, barmerge.gaps_on, barmerge.lookahead_off), "off")',
    'plot(barstate.isrealtime ? 1 : 0, "realtime")',
  ].join('\n')
  const warmup=bar(start-width,false,1)
  const ticks=[before,availableAt].map((replayAt,i)=>({bars:[warmup,bar(start,true,i+2)],replayAt}))
  const run=await executeChart(page,source,[warmup,bar(start,true,1)],market,false,['on','off','realtime'],[],
    [{kind:'earnings',ticker,field:'actual',dataset:{unit:'TWD/share',items}}],
    'live',{},ticks,{frames:true,replayStartAt:before-1})
  assert.equal(run.status,'model',run.message)
  assert.equal(run.frames.length,3)
  const values=run.frames.slice(1).map(frame=>frame.map(series=>series.find(point=>point.time===start)?.value))
  assert.deepEqual(values,[[null,null,1],[release.value,release.value,1]])
  return {availableAt,before,values}
}

async function replayNativeActualEarnings(page) {
  const [company,minute,timing]=await Promise.all([readCompanyEventReferences(),readMinuteReferences(),readNativeTiming()])
  const items=await readSiteEarnings(timing)
  const inputs=[...company.refs.map(ref=>({...ref,prefix:'tsm_actual_',program:company.fixture.sources[ref.version],
    chart:company.fixture.chart,fields:company.fixture.fields.filter(f=>ref.version>4||f.field!=='standardized')})),
    ...minute.refs.map(ref=>({...ref,prefix:'actual_',program:minute.fixture,chart:minute.fixture,
      fields:['actual','estimate','standardized'].map(field=>({kind:'earnings',ticker:minute.fixture.symbol,field}))}))]
  const captures=[]
  for(const {rows,prefix,chart,fields,program,version,timeframe,file,sha256} of inputs){
    assert.ok(rows.length && rows.every(({bar},i)=>!i||bar.time>=rows[i-1].bar.closeTime),file)
    const bars=rows.map(r=>r.bar)
    const datasets=fields.map(({kind,ticker,field})=>({kind,ticker,field,dataset:{unit:kind==='splits'?'ratio':'TWD/share',
      items:kind==='earnings'&&field==='actual'?items:[]}}))
    const run=await executeChart(page,sourceOf(program),bars,companyMarket(chart,timeframe),false,
      suffixes.map(suffix=>prefix+suffix),[],datasets,'static',{},[],{reads:true})
    captures.push({version,timeframe,file,sha256,source_sha256:program.source_sha256,bars:bars.length,
      first:bars[0].time,last:bars.at(-1).time,status:run.status,message:run.message,reads:run.reads,
      checks:comparePlots(rows,run.plots,prefix)})
  }
  const checks=captures.flatMap(c=>Object.values(c.checks))
  const sum=key=>checks.reduce((n,c)=>n+c[key],0)
  return {company_fixture:'testdata/pine-tv-company-events-20261123.json',minute_fixture:'testdata/'+minuteName,
    minute_fixture_sha256:minuteHash,earnings_source:earningsPath,earnings_source_sha256:earningsHash,
    releases:items.length,timing:timing.evidence,availability:await checkRealtimeAvailability(page,items),
    captures,comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences')}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeActualEarnings(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,missing:report.missing,differences:report.differences,
      captures:report.captures.map(c=>[c.version,c.timeframe,c.bars,c.status,c.message??null,
        Object.fromEntries(Object.entries(c.checks).map(([name,check])=>[name,[check.differences,check.pulseAmountsMatch??null]]))])}))
    if(report.differences)process.exitCode=1
  })
}

module.exports={replayNativeActualEarnings,readNativeTiming,readSiteEarnings}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
