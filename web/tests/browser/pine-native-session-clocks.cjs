const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV}=require('./pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {readCompanyEventReferences,row,sourceOf}=require('./pine-native-company-events.cjs')

const fixtureFile='pine-tv-session-clocks-20261123.json'
const fixtureHash='37008e544e2fea1905615e12aa18c6d511be3fa4c78a0026e86b86a77c5e56d2'
const minuteWarmupFile='pine-tv-tsmc-intraday-eps-20261123-5m.csv'
const minuteWarmupHash='29e2b2fbebb7d423a221aec007740841df678574678cb211253abbfe3b9ddcdf'
const hour=3600000, day=24*hour
const sha=value=>createHash('sha256').update(value).digest('hex')

function chartCalendar({first,last,holidays}) {
  const dates=[]
  for(let time=Date.parse(first);time<=Date.parse(last);time+=day){
    const date=new Date(time).toISOString().slice(0,10), weekday=new Date(time).getUTCDay()
    dates.push({date,open:weekday>0 && weekday<6 && !holidays.includes(date)})
  }
  return dates
}

function readRows(raw,capture,chart,columns,observedCryptoBars) {
  if(capture.format==='chart-csv'){
    const [header,...lines]=raw.trimEnd().split(/\r?\n/).map(line=>line.split(','))
    assert.equal(header.slice(0,6).join(','),'time,open,high,low,close,Volume')
    const indexes=columns.map(name=>{
      const i=header.indexOf(name)
      assert.ok(i>5 && i===header.lastIndexOf(name),name)
      return i
    })
    // The last exported BTC candle was still changing during the downloads.
    return lines.slice(0,-1).map(cells=>{
      assert.equal(cells.length,header.length)
      const time=Number(cells[0])*1000
      const candle=observedCryptoBars.get(time)
      assert.ok(candle,'Missing native BTC bar used for the closing time')
      const result=row([String(time),String(candle.closeTime),...cells.slice(1,6),...indexes.map(i=>cells[i])],columns)
      if(capture.version===4)assert.equal(result.values.clockChartClose,candle.closeTime)
      return result
    })
  }
  const messages=messagesFromCSV(raw), {version,timeframe}=capture
  const meta=messages.filter(line=>line.startsWith('CLOCKMETA'))
  assert.deepEqual(meta,[[`CLOCKMETA${version}`,chart.symbol,timeframe,chart.timezone,chart.currency,chart.session,chart.mintick].join('|')])
  return messages.filter(line=>line.startsWith(`CLOCK${version}|`)).map(line=>
    row(line.split('|').slice(1).map(cell=>cell==='na'?'':cell),columns))
}

async function readWarmups(first) {
  const [company,minute]=await Promise.all([readCompanyEventReferences(),readFile(path.join(replayInputs,minuteWarmupFile))])
  assert.equal(sha(minute),minuteWarmupHash)
  const priorHour=company.refs.find(r=>r.version===6&&r.timeframe==='60').rows.findLast(r=>r.bar.time<first)?.bar
  const lines=messagesFromCSV(minute.toString('utf8'))
  const priorMinute=lines.findLast(line=>line.startsWith('EPS|') && Number(line.split('|',2)[1])<first)
  assert.ok(priorHour && priorMinute)
  const bar=row(priorMinute.split('|').slice(1,8),[]).bar
  assert.equal(priorHour.closeTime,bar.closeTime)
  return {'5':bar,'60':priorHour}
}

function compare(rows,columns,plots,offset) {
  return Object.fromEntries(columns.map(name=>{
    const result={compared:rows.length,missing:0,differences:0,firstValid:null}
    for(const [i,{bar,values}] of rows.entries()){
      const point=plots?.[name]?.[i+offset]
      const actual=point && point.time===bar.time?point.value:undefined
      const expected=values[name]
      if(expected===null)result.missing++
      else result.firstValid??=bar.time
      if(actual!==expected){
        result.differences++
        result.firstDifference??={time:bar.time,expected,actual:actual??null,present:actual!==undefined}
      }
    }
    return [name,result]
  }))
}

async function replayNativeSessionClocks(page) {
  const fixtureText=(await readFile(path.join(replayInputs,fixtureFile),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(fixtureText),fixtureHash)
  const fixture=JSON.parse(fixtureText), captures=[]
  const warmups=await readWarmups(fixture.captures[0].first)
  const calendars={2026:chartCalendar(fixture.calendar)}
  const observedCryptoBars=new Map()
  for(const capture of fixture.captures){
    const {version,chart:chartKey,timeframe,file,sha256}=capture
    const raw=await readFile(path.join(replayInputs,file))
    assert.equal(sha(raw),sha256,file)
    const chart=fixture.charts[chartKey], program=fixture.programs[version]
    const rows=readRows(raw.toString('utf8'),capture,chart,program.columns,observedCryptoBars)
    if(chartKey==='binance' && version===5)for(const {bar} of rows)observedCryptoBars.set(bar.time,bar)
    assert.equal(rows.length,capture.bars)
    assert.equal(rows[0].bar.time,capture.first)
    assert.equal(rows.at(-1).bar.time,capture.last)
    assert.ok(rows.every((r,i)=>!i||r.bar.time>=rows[i-1].bar.closeTime),file)
    const [prefix,ticker]=chart.symbol.split(':')
    const market={symbol:chart.symbol,timeframe,session:chart.session,symbolInfo:{...chart,tickerid:chart.symbol,
      prefix,ticker,session:chart.exchangeHours,pointvalue:1}}
    const prefixBars=version===6?[warmups[timeframe]]:[]
    const bars=[...prefixBars,...rows.map(r=>r.bar)]
    const run=await executeChart(page,sourceOf(program),bars,market,false,program.columns,[],[],
      'static',{},[],{reads:true,calendars})
    captures.push({...capture,source_sha256:program.source_sha256,addedWarmup:prefixBars.map(b=>b.time),
      status:run.status,message:run.message,reads:run.reads,checks:compare(rows,program.columns,run.plots,prefixBars.length)})
  }
  const checks=captures.flatMap(c=>Object.values(c.checks)), sum=key=>checks.reduce((total,c)=>total+c[key],0)
  return {fixture:'testdata/'+fixtureFile,fixture_sha256:fixtureHash,source:fixture.source,calendar:fixture.calendar,
    captures,comparisons:sum('compared'),missing:sum('missing'),differences:sum('differences')}
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativeSessionClocks(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    console.log(JSON.stringify({comparisons:report.comparisons,missing:report.missing,differences:report.differences,
      captures:report.captures.map(c=>[c.version,c.chart,c.timeframe,c.status,c.message??null,
        Object.entries(c.checks).filter(([,r])=>r.differences).map(([name,r])=>[name,r.differences])])}))
    if(report.differences)process.exitCode=1
  })
}

module.exports={replayNativeSessionClocks}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
