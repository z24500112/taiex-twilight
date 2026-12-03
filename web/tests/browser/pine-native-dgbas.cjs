const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {compareChartSeries,executeChart,parseChartExport,replayInputs}=require('./pine-test-browser.cjs')
const {monthSnapshot}=require('./pine-native-bls.cjs')
const {economicBrowserFeed}=require('./pine-native-policy-rates.cjs')

const fixtureName='pine-tv-tw-monthly-iab-20261124.json'
const fixtureHash='ab09a5705040febdce488de47e83617a477e76ccb76751ac7b7afd283754b56f'
const sourceName='internal/httpapi/pine_economic_tw_monthly.json'
const sourceHash='9077d36ad66853100d0fdd4fa90500b94b1e22b0982dc0a9afd85997d53bc39d'
const units={CPI:'index',IRYY:'percent',UR:'percent'}
const fields=Object.keys(units)
const sha=value=>createHash('sha256').update(value).digest('hex')
const minute=60_000

function monthEnd(period){
  assert.match(period,/^\d{4}-(?:0[1-9]|1[0-2])$/)
  const [year,month]=period.split('-').map(Number)
  return Date.UTC(year,month,0)
}

function readRelease(issue,attachments){
  assert.match(issue.release,/^https:\/\/www\.stat\.gov\.tw\/News_Content\.aspx\?n=(2668|2706)&s=\d+$/)
  assert.match(issue.book,/^https:\/\/www\.stat\.gov\.tw\/News_Content\.aspx\?n=(3095|4000)&s=\d+$/)
  assert.deepEqual(Object.keys(issue.attachments).sort(),attachments)
  for(const item of Object.values(issue.attachments)) {
    assert.match(item.url,/^https:\/\/ws\.dgbas\.gov\.tw\/.+\.ods$/i)
    assert.match(item.sha256,/^[a-f0-9]{64}$/)
  }
  assert.match(issue.published,/^\d{4}-\d{2}-\d{2}$/)
  const clock=issue.clock
  if(clock){
    assert.match(clock.url,/^https:\/\/ws\.dgbas\.gov\.tw\/.+\.pdf$/i)
    assert.match(clock.sha256,/^[a-f0-9]{64}$/)
    assert.match(clock.time,/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  }
  const availableAt=Date.parse(issue.published+'T'+(clock?clock.time+':00':'23:59:59.999')+'+08:00')
  assert.ok(monthEnd(issue.period)<availableAt)
  return availableAt
}

// DGBAS computes growth from the two all-items indices in the same release.
// The input table uses hundredths. Round the percentage to hundredths with
// integer arithmetic, including negative rates and exact halfway values.
function yearOverYear(level,prior){
  assert.ok(Number.isInteger(prior)&&prior>0)
  const change=(level-prior)*10_000
  return Math.sign(change)*Math.floor((2*Math.abs(change)+prior)/(2*prior))||0
}

function deriveRevisions(archive){
  const revisions=Object.fromEntries(fields.map(field=>[field,[]]))
  const latest=Object.fromEntries(fields.map(field=>[field,new Map()]))
  const dateOnly=[]
  let publications=0
  for(const [kind,issues] of [['prices',archive.prices],['labor',archive.labor]]){
    const prices=kind==='prices'
    const selectedFields=prices?['CPI','IRYY']:['UR']
    assert.equal(issues.length,112)
    assert.equal(issues[0].period,archive.firstMonth)
    assert.equal(issues.at(-1).period,archive.lastMonth)
    let previous=0
    for(const issue of issues){
      const availableAt=readRelease(issue,prices?['analysis','index']:['rate'])
      assert.ok(availableAt>previous)
      previous=availableAt
      publications++
      if(!issue.clock)dateOnly.push({kind,period:issue.period,published:issue.published})
      const rows=prices?Object.entries(issue.levels).filter(([month])=>month>=archive.firstMonth)
        .map(([month,level])=>[month,level,yearOverYear(level,issue.levels[(Number(month.slice(0,4))-1)+month.slice(4)])]):
        Object.entries(issue.rates)
      assert.ok(rows.length>0&&rows.at(-1)[0]===issue.period)
      assert.equal(rows.at(-1)[prices?2:1],prices?issue.firstYearOverYear:issue.firstRate)
      if(prices)assert.equal(issue.baseYear,issue.period<'2018-01'?2011:issue.period<'2023-01'?2016:2021)
      for(const [month,...values] of rows){
        const time=monthEnd(month)
        assert.ok(month>=archive.firstMonth&&month<=issue.period&&time<availableAt)
        selectedFields.forEach((field,i)=>{
          const amount=values[i]
          assert.ok(Number.isInteger(amount))
          if(latest[field].get(month)===amount)return
          latest[field].set(month,amount)
          revisions[field].push({time,value:amount/archive.unitScale,availableAt})
        })
      }
    }
  }
  for(const field of fields)assert.equal(latest[field].size,112)
  for(const field of ['CPI','IRYY'])assert.deepEqual(Object.fromEntries(latest[field]),archive.publishedPriceSeries[field])
  return {revisions,dateOnly,publications}
}

async function loadEvidence(observations){
  const raw=await readFile(path.join(replayInputs,fixtureName),'utf8')
  const manifest=raw.replaceAll('\r\n','\n')
  assert.equal(sha(manifest),fixtureHash)
  const fixture=JSON.parse(manifest)
  const data=fixture.dataset
  const archiveBytes=await readFile(path.join(replayInputs,data.file))
  const text=gunzipSync(archiveBytes)
  assert.equal(sha(archiveBytes),data.sha256)
  assert.equal(sha(text),data.json_sha256)
  const archive=JSON.parse(text)
  assert.equal(archive.unitScale,100)
  const {revisions,publications,dateOnly}=deriveRevisions(archive)
  const actual=await readFile(path.resolve(replayInputs,'..',sourceName),'utf8')
  assert.equal(sha(actual.replaceAll('\r\n','\n')),sourceHash)
  assert.deepEqual(revisions,JSON.parse(actual))
  const site={}, native={}
  const series=fields.map(field=>{
    const symbol='ECONOMICS:TW'+field
    const points=monthSnapshot(revisions[field],Date.parse(fixture.asOf+'T23:59:59.999+08:00'))
    const requested=observations.find(observation=>observation.symbol===symbol)
    assert.deepEqual(points.map(p=>p.time),requested.bars.map(p=>p.time))
    site[field]=points
    native[field]=requested.bars
    const differences=points.flatMap(({time,value,availableAt},i)=>{
      const tv=requested.bars[i].value
      if(value===tv)return []
      const earlierAvailability=revisions[field].filter(p=>p.time===time&&p.value===tv).map(p=>p.availableAt)
      return [{time,official:value,native:tv,availableAt,earlierAvailability}]
    })
    return {field,symbol,revisions:revisions[field].length,observations:points.length,matched:points.length-differences.length,differences}
  })
  return {fixture,site,native,proof:{fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    source:sourceName,source_sha256:sourceHash,dataset:data,publications,dateOnly,series}}
}

function requests(series){
  return fields.map(field=>({kind:'economic',ticker:'TW',field,dataset:{unit:units[field],items:series[field]}}))
}

function projectedOfficialRows(rows,native,site){
  const firstClose=rows[0].bar.time+rows[0].values[0]*minute
  const current=fields.map(field=>{
    const start=native[field].findIndex(point=>point.time>=firstClose)
    assert.ok(start>0)
    return start-1
  })
  // Use the observed sparse pulses to identify each change of observation.
  // Check the dense native value at every bar before applying the site value.
  return rows.slice(1).map(row=>{
    const values=row.values.slice(0,2)
    for(const [index,field] of fields.entries()){
      const [dense,pulse]=row.values.slice(2+index*2,4+index*2)
      if(pulse!==null)current[index]++
      const source=native[field][current[index]]
      assert.equal(dense,source.value)
      if(pulse!==null)assert.equal(pulse,source.value)
      const {value}=site[field][current[index]]
      values.push(value,pulse===null?null:value)
    }
    return {...row,values}
  })
}

function chartChecks(run,titles,rows,offset){
  return Object.fromEntries(titles.map((title,i)=>[title,
    compareChartSeries(run.plots?.[title]?.slice(offset),rows,i,(actual,expected)=>actual===expected)]))
}

async function replayFormingBar(page,source,market,titles,bars,last,replayAt,native,site){
  const closeTime=last.bar.time+last.values[0]*minute
  assert.ok(last.bar.time<replayAt&&replayAt<closeTime)
  const update={bars:[...bars,{...last.bar,closeTime,forming:true}],replayAt}
  const replays=[]
  for(const events of [native,site]){
    assert.ok(events.every(event=>event.dataset.items.every(point=>(point.availableAt??point.time)<=replayAt)))
    const run=await executeChart(page,source,bars,market,false,titles,[],events,'live',{},[update],
      {frames:true,replayStartAt:replayAt-1})
    assert.equal(run.status,'model',run.message)
    assert.ok(run.prepared&&run.rendered)
    assert.equal(run.frames.length,2)
    replays.push(chartChecks(run,titles,[last],-1))
  }
  const [sameInputs,siteVsNative]=replays
  assert.ok(Object.values(sameInputs).every(v=>v.differences===0))
  return {replayAt,sameInputs,siteVsNative}
}

async function replayCapture(page,entry,markets,evidence){
  const {sourceLines,titles,...ref}=entry
  const source=sourceLines.join('\n')
  assert.equal(sha(source),ref.source_sha256)
  assert.equal(sourceLines[0],'//@version='+ref.version)
  const zipped=await readFile(path.join(replayInputs,ref.file))
  const raw=gunzipSync(zipped)
  assert.equal(sha(zipped),ref.sha256)
  assert.equal(sha(raw),ref.csv_sha256)
  const recorded=parseChartExport(raw,titles,{allowExtra:true})
  assert.equal(recorded.length,ref.rows)
  assert.equal(recorded[0].bar.time,ref.firstBar)
  assert.equal(recorded.at(-1).bar.time,ref.lastBar)
  assert.equal(recorded.at(-1).values[1],Number(ref.lastBarRealtime))
  const rows=recorded.slice(0,recorded.length-Number(ref.lastBarRealtime))
  const exportTime=Date.parse(ref.exportedAt)
  const bars=rows.map(({bar,values})=>{
    assert.deepEqual(values.slice(0,2),[ref.barMinutes,0])
    const closeTime=bar.time+values[0]*minute
    assert.ok(closeTime<=exportTime)
    return {...bar,closeTime}
  })
  const market={symbol:ref.symbol,timeframe:ref.timeframe,session:ref.session,
    symbolInfo:{...markets[ref.market],tickerid:ref.symbol}}
  const native=requests(evidence.native), site=requests(evidence.site)
  const execute=(events)=>executeChart(page,source,bars,market,false,titles,[],events,'static',{},[],{reads:true})
  const same=await execute(native), official=await execute(site)
  for(const run of [same,official]){
    assert.equal(run.status,'model',run.message)
    assert.ok(run.prepared&&run.rendered)
    assert.deepEqual(run.reads,fields.map(()=>['events','economic','TW']))
  }
  const measured=rows.slice(1)
  const sameInputs=chartChecks(same,titles,measured,1)
  const siteVsNative=chartChecks(official,titles,measured,1)
  const siteInputs=chartChecks(official,titles,projectedOfficialRows(rows,evidence.native,evidence.site),1)
  assert.ok(Object.values(sameInputs).every(c=>c.differences===0))
  assert.ok(Object.values(siteInputs).every(c=>c.differences===0))
  const forming=ref.lastBarRealtime?
    await replayFormingBar(page,source,market,titles,bars,recorded.at(-1),exportTime,native,site):null
  return {...ref,warmup:1,inputBars:bars.length,comparedBars:measured.length,
    status:same.status,prepared:same.prepared,rendered:same.rendered,
    reads:official.reads,sameInputs,siteVsNative,siteInputs,forming}
}

function totals(captures,key){
  const checks=captures.flatMap(c=>Object.values(c[key]))
  return {compared:checks.reduce((n,c)=>n+c.compared,0),differences:checks.reduce((n,c)=>n+c.differences,0)}
}

async function replayDgbasMonthly(page,markets,observations){
  const evidence=await loadEvidence(observations)
  const {feeds,reads}=await economicBrowserFeed(Object.fromEntries(fields.map(field=>['ECONOMICS:TW'+field,evidence.site[field]])))
  const rawDaily=fields.map(field=>{
    const candles=feeds.find(feed=>feed.symbol==='ECONOMICS:TW'+field&&feed.timeframe==='1D').bars
    const native=evidence.native[field]
    assert.deepEqual(candles.map(({time,closeTime})=>({time,closeTime})),native.map(({time,closeTime})=>({time,closeTime})))
    return {field,times:native.length,closeDifferences:candles.filter((bar,i)=>bar.close!==native[i].value).length}
  })
  const captures=[]
  for(const entry of evidence.fixture.captures)captures.push(await replayCapture(page,entry,markets,evidence))
  const forming=captures.flatMap(c=>c.forming?[c.forming]:[])
  return {...evidence.proof,rawDaily,priceFeedReads:reads,captures,
    sameInputs:totals(captures,'sameInputs'),siteVsNative:totals(captures,'siteVsNative'),siteInputs:totals(captures,'siteInputs'),
    forming:{sameInputs:totals(forming,'sameInputs'),siteVsNative:totals(forming,'siteVsNative')}}
}

module.exports={replayDgbasMonthly}
