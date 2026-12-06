const assert = require('node:assert/strict')
const {readFile, writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')
const {sameBar, byTime} = require('./pine-taiwan-financial-precision.cjs')
const {captureFiles} = require('../../../scripts/pine-taiwan-earnings.cjs')
const {parseLogs} = require('../../../scripts/pine-taiwan-lower-timeframes.cjs')
const library = require('../../../scripts/pine-taiwan-libraries.cjs')

const fixture = 'pine-tv-taiwan-signed-volume-20261128.json'
const key = (symbol,timeframe) => symbol+'/'+timeframe
const number = text => text === 'NaN' ? null : Number(text)
const fields = ['time','closeTime','open','high','low','close','volume']
const dayFields = ['up','dn','net','od','hd','ld','cd','ow','hw','lw','cw']

async function csv(ref) {
  const raw=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(raw),ref.csv_sha256,ref.id)
  return raw
}

function candle(values) {
  assert.ok(values.length===7 && values.every(Number.isFinite))
  assert.ok(values[0]<values[1] && values[2]>=values[4] && values[2]<=values[3] &&
    values[5]>=values[4] && values[5]<=values[3] && values[6]>=0)
  return Object.fromEntries(fields.map((field,i)=>[field,values[i]]))
}

// Read each native child exactly once. Offsets, parent boundaries, cumulative
// counts and the independently logged previous close detect missing chunks.
async function minuteArchive(ref) {
  const messages=messagesFromCSV((await csv(ref)).toString('utf8'))
  const minutes=[],days=new Map()
  let parent, chunks=0
  for(const message of messages){
    const [tag,symbol,...parts]=message.split('|')
    assert.equal(symbol,ref.symbol)
    if(tag==='VDP'){
      if(parent)assert.equal(parent.start+parent.count,minutes.length)
      const [timeframe,ordinal,...columns]=parts
      assert.equal(timeframe,ref.timeframe)
      assert.equal(Number(ordinal),days.size)
      const nums=columns.map(number),bar=candle(nums.slice(0,7))
      assert.equal(nums.length,9+dayFields.length)
      const [count,total]=nums.slice(7,9)
      assert.equal(minutes.length+count,total)
      parent={bar,start:minutes.length,count,values:Object.fromEntries(dayFields.map((f,i)=>[f,nums[9+i]]))}
      assert.ok(!days.has(bar.time))
      days.set(bar.time,parent)
    }else{
      assert.equal(tag,'VDM')
      assert.equal(Number(parts[0]),parent.bar.time)
      assert.equal(Number(parts[1]),minutes.length-parent.start)
      assert.equal(parts.length,3)
      const packedRows=parts[2].split(';')
      assert.ok(packedRows.length<=32 && parent.start+parent.count>=minutes.length+packedRows.length)
      for(const packed of packedRows){
        const values=packed.split(',').map(number),bar=candle(values.slice(0,7))
        assert.equal(values.length,8)
        assert.ok(bar.time>=parent.bar.time && bar.closeTime<=parent.bar.closeTime)
        assert.ok(!minutes.length||minutes.at(-1).closeTime<=bar.time)
        assert.equal(values[7],minutes.at(-1)?.close??null)
        minutes.push(bar)
      }
      chunks++
    }
  }
  assert.equal(parent.start+parent.count,minutes.length)
  assert.deepEqual([messages.length,chunks,minutes.length,days.size,minutes[0].time,minutes.at(-1).time],
    [ref.messages,ref.chunks,ref.minutes,ref.days,ref.first,ref.last])
  return {minutes,days}
}

async function observations(ref,titles) {
  const rows=parseChartExport(await csv(ref),titles,{allowExtra:true,includeVolume:false,studyBlock:true})
  assert.equal(rows.length,ref.exported)
  const active=rows.slice(-ref.activeRows)
  assert.ok(rows.slice(0,-ref.activeRows).every(r=>r.values.every(v=>v===null)))
  for(const [i,row] of active.entries()){
    const [ordinal,time,closeTime,volume]=row.values
    assert.equal(ordinal,ref.firstOrdinal+i)
    assert.equal(time,row.bar.time)
    Object.assign(row.bar,{closeTime,volume,forming:closeTime>Date.parse(ref.downloaded_at)})
  }
  assert.deepEqual([active[0].bar.time,active.at(-1).bar.time,active.at(-1).values[0]],[ref.first,ref.last,ref.lastOrdinal])
  return active
}

async function data() {
  const raw=await input(fixture),spec=JSON.parse(raw)
  assert.equal(spec.version,6)
  assert.equal(spec.session,'regular')
  assert.equal(spec.adjustForDividends,false)
  const sources={},captures=new Map(),archives=new Map(),feeds=new Map(),nativeMarkets=new Map()
  for(const [name,ref] of Object.entries(spec.sources))sources[name]=(await verified(ref)).toString('utf8')
  const calendar=JSON.parse(await verified(spec.calendar)),minutes={}
  for(const [code,{endpoint,inputs}] of Object.entries(spec.minuteSources)){
    const unpacked=gunzipSync(await verified(endpoint)),response=JSON.parse(unpacked)
    assert.equal(sha(unpacked),endpoint.response_sha256)
    assert.equal(response.input_sha256,sha(await verified(inputs)))
    assert.equal(response.cutoff,spec.through)
    minutes[code]=response.minutes
  }
  for(const c of spec.captures){
    const observed=await observations(c,spec.titles)
    captures.set(c.id,observed)
    if(c.requested===c.symbol && !c.repeatOf)nativeMarkets.set(key(c.symbol,c.timeframe),observed.map(r=>r.bar))
    if(c.repeatOf){
      const prior=spec.captures.find(ref=>ref.id===c.repeatOf)
      assert.deepEqual([c.source,c.symbol,c.requested,c.timeframe],[prior.source,prior.symbol,prior.requested,prior.timeframe])
      assert.equal(c.csv_sha256===prior.csv_sha256,c.byteIdentical)
    }
  }
  for(const ref of spec.logCaptures.filter(r=>r.source==='archive')){
    const history=await minuteArchive(ref)
    archives.set(ref.symbol,history)
    nativeMarkets.set(key(ref.symbol,'1'),history.minutes)
    const check=spec.logCaptures.find(c=>c.source==='logcheck'&&c.symbol===ref.symbol)
    const messages=messagesFromCSV((await csv(check)).toString('utf8'))
    assert.equal(messages.length,check.messages)
    const lastDays=[...history.days.keys()].slice(-messages.length)
    for(const [i,entry] of messages.entries()){
      const [tag,symbol,time,shares,count,total]=entry.split('|')
      assert.equal(tag,'VDTEST')
      assert.equal(symbol,ref.symbol)
      assert.equal(Number(time),lastDays[i])
      const day=history.days.get(Number(time)),bars=history.minutes.slice(day.start,day.start+day.count)
      assert.deepEqual([day.bar.volume,bars.length,bars.reduce((n,b)=>n+b.volume,0)],[shares,count,total].map(Number))
    }
    const frames=[...new Set(spec.captures.filter(c=>c.symbol===ref.symbol).map(c=>c.timeframe))]
    const site=await siteMarkets(spec,spec.sites[ref.symbol.split(':')[1]],null,
      frames.map(timeframe=>({symbol:ref.symbol,timeframe})),{calendar,minutes,allowForming:true})
    for(const market of site)feeds.set(key(market.symbol,market.timeframe),market)
  }
  for(const ref of spec.captures.filter(c=>c.timeframe==='1')){
    const chart=byTime(nativeMarkets.get(key(ref.symbol,'1')))
    // The archive was exported in a different run. Require each overlapping
    // primary minute to match before using its longer history for replay.
    assert.ok(captures.get(ref.id).every(r=>sameBar(r.bar,chart.get(r.bar.time))),ref.id)
  }
  const compat=await readFile(join(__dirname,'../../../internal/httpapi/pine_libraries/RelativeValue-3-compat.pine'),'utf8')
  const libs=[{author:'TradingView',name:'RelativeValue',version:3,source:compat},
    {...spec.library,source:(await verified(spec.library)).toString('utf8')}]
  return {raw,spec,sources,captures,archives,feeds,nativeMarkets,libs,calendars:Object.groupBy(calendar,r=>r.date.slice(0,4))}
}

async function execute(page,state,ref,lane) {
  const {spec,sources,captures,feeds,nativeMarkets,libs,calendars}=state
  const chart=feeds.get(key(ref.symbol,ref.timeframe))
  const {bars:siteBars,...market}=chart
  const native=lane==='native'
  const rows=captures.get(ref.id)
  const primary=native?ref.timeframe==='1'?nativeMarkets.get(key(ref.symbol,'1')):rows.map(r=>r.bar):siteBars
  const requests=[]
  for(const frame of new Set(['1',ref.timeframe])){
    const feed=feeds.get(key(ref.requested,frame))
    requests.push(native?{...feed,bars:ref.requested===ref.symbol&&frame===ref.timeframe?
      primary:nativeMarkets.get(key(ref.requested,frame))}:feed)
  }
  return executeChart(page,sources[ref.source],primary,market,false,spec.titles,requests,[],'static',{},[],
    {libraries:libs,calendars,reads:true,seriesTitles:true,fullDiagnostic:true,plotRange:[ref.first,ref.last],timeout:120_000})
}

function compare(run,titles,rows,selection) {
  if(run.status!=='model')return {status:run.status,message:run.message,reads:run.reads}
  assert.deepEqual(run.seriesTitles,titles)
  const columns={}
  for(const [i,title] of titles.entries()){
    const selected=selection?.get(title)??rows
    const byDate=byTime(run.plots[title]??[])
    const points=selected.map(row=>byDate.get(row.bar.time))
    const match=compareChartSeries(points,selected,i,(actual,expected)=>actual===expected)
    // A one-element entry means the replay omitted that timestamp. A second
    // element, even null, is the plotted value at the selected row's index.
    const changes=match.differences?points.flatMap((point,j)=>!point?[[j]]:
      point.value!==selected[j].values[i]?[[j,point.value]]:[]):undefined
    assert.equal(changes?.length??0,match.differences)
    columns[title]={...match,reference:sha(JSON.stringify(selected.map(r=>[r.bar.time,r.values[i]]))),
      replay:sha(JSON.stringify(points.map(p=>p?[p.time,p.value]:null))),...(changes&&{changes})}
  }
  return {status:'model',columns,compared:Object.values(columns).reduce((sum,c)=>sum+c.compared,0),
    differences:Object.values(columns).reduce((sum,c)=>sum+c.differences,0),reads:run.reads}
}

function lowerBound(bars,time){
  let start=0,end=bars.length
  while(start<end){
    const mid=(start+end)>>>1
    if(bars[mid].time<time)start=mid+1
    else end=mid
  }
  return start
}
function windowAt(bars,parent){
  const start=lowerBound(bars,parent.time)
  return {start,bars:bars.slice(start,lowerBound(bars,parent.closeTime))}
}
const confirmedEqual=(a,b)=>sameBar(a,b)&&!a.forming&&!b.forming
function minuteShape(bars){
  return [bars.length,bars[0]?.time??null,bars.at(-1)?.time??null,
    bars.length?bars.reduce((sum,b)=>sum+b.volume,0):null]
}

// A sequence of flat candles can carry a direction from before the window.
// Find a common decisive price move. Only its input matters here. All expected
// signed and cumulative volumes still come directly from the original CSV.
function sharesDirection(native,site,i,j){
  for(;i>=0&&j>=0&&confirmedEqual(native[i],site[j]);i--,j--){
    const current=native[i]
    if(current.open!==current.close)return true
    const a=native[i-1],b=site[j-1]
    if(a&&b&&a.time===b.time&&a.close===b.close&&current.close!==a.close)return true
  }
  return false
}

const groups={
  chart:['Chart time','Chart end','Chart shares'],ordinal:['Chart index'],requested:['origin','endTime','qty'],
  minutes:['count','first','last','total'],signed:['up','dn','net','op','hi','lo','cl'],
  day:['od','hd','ld','cd'],week:['ow','hw','lw','cw'],clock:['Day reset','Week reset'],
}

function eligibleInputs(state,ref){
  const {spec,captures,nativeMarkets,feeds}=state, rows=captures.get(ref.id)
  const chart=feeds.get(key(ref.symbol,ref.timeframe)).bars
  const peerKey=key(ref.requested,ref.timeframe),native=nativeMarkets.get(peerKey),site=feeds.get(peerKey).bars
  const minuteKey=key(ref.requested,'1'),a=nativeMarkets.get(minuteKey),b=feeds.get(minuteKey).bars
  const byGroup=Object.fromEntries(Object.keys(groups).map(name=>[name,[]]))
  const excluded={},firstExcluded={}
  const index=name=>spec.titles.indexOf('VD '+name)
  assert.deepEqual(Object.values(groups).flat().map(s=>'VD '+s).sort(),[...spec.titles].sort())
  let previous,dayOK=false,weekOK=false
  for(const row of rows){
    const {bar,values}=row, time=bar.time, chartIndex=lowerBound(chart,time)
    const n=lowerBound(native,time),s=lowerBound(site,time)
    const start=Math.max(0,chart.length-(ref.lastOrdinal+1))
    const host=chartIndex>=start && confirmedEqual(bar,chart[chartIndex])
    const target=native[n],siteTarget=site[s]
    const peer=host && target?.time===time && confirmedEqual(target,siteTarget) &&
      values[index('origin')]===time && values[index('endTime')]===target.closeTime && values[index('qty')]===target.volume
    const between=peer&&n>0&&s>0 && native[n-1].time===site[s-1].time
    const child=peer&&windowAt(a,target),local=peer&&windowAt(b,target)
    const nativeShape=child&&minuteShape(child.bars)
    const shapeConfirmed=child&&nativeShape.every((v,i)=>v===values[index(groups.minutes[i])])
    const durationCovered=peer&&target.time>=a[0].time&&target.time>=b[0].time&&
      target.closeTime<=a.at(-1).closeTime&&target.closeTime<=b.at(-1).closeTime
    const sameMinutes=durationCovered&&shapeConfirmed&&child.bars.length===local.bars.length&&
      child.bars.every((v,i)=>confirmedEqual(v,local.bars[i]))
    // The previous intrabar also locates the main-period reset. A gap with
    // unequal source edges is left open even if the visible child bars match.
    const polarity=!!(sameMinutes&&child.bars.length&&a[child.start-1]?.time===b[local.start-1]?.time&&
      sharesDirection(a,b,child.start,local.start))
    const consecutive=between && previous?.native===n-1 && previous.site===s-1 && previous.host===chartIndex-1
    dayOK=polarity&&between&&(values[index('Day reset')]===1||consecutive&&dayOK)
    weekOK=polarity&&between&&(values[index('Week reset')]===1||consecutive&&weekOK)
    const qualifies={chart:host,ordinal:host&&chartIndex-start===values[index('Chart index')],requested:peer,
      clock:between,minutes:sameMinutes,signed:polarity,day:dayOK,week:weekOK}
    for(const [name,ok] of Object.entries(qualifies))if(ok)byGroup[name].push(row)
    let reason
    if(chartIndex<start)reason='primaryWindow'
    else if(!host)reason='primaryOHLCV'
    else if(!peer)reason='requestedOHLCVOrMerge'
    else if(!durationCovered)reason='minuteCoverage'
    else if(!shapeConfirmed)reason='independentArchiveWindow'
    else if(!sameMinutes)reason='minuteOHLCV'
    else if(!polarity)reason='precedingDirectionOrTime'
    else if(!between||!dayOK||!weekOK)reason='cumulativeHistory'
    else if(!qualifies.ordinal)reason='primaryOrdinal'
    if(reason){excluded[reason]=(excluded[reason]??0)+1;firstExcluded[reason]??=time}
    previous=peer?{native:n,site:s,host:chartIndex}:undefined
  }
  const selected=new Map()
  const columnGroups={}
  for(const [name,titles] of Object.entries(groups))for(const title of titles){
    selected.set('VD '+title,byGroup[name])
    columnGroups['VD '+title]=name
  }
  return {selected,inputs:{columnGroups,eligible:Object.fromEntries(Object.entries(byGroup).map(([k,v])=>[k,v.map(r=>r.bar.time)])),
    excluded,firstExcluded}}
}

async function control(page,state,ref){
  const {archives,feeds,sources}=state,market=feeds.get(key(ref.symbol,'1D')),feed=feeds.get(key(ref.symbol,'1'))
  const original=messagesFromCSV((await csv(ref)).toString('utf8'))
  const native=archives.get(ref.symbol)
  const entry={id:ref.id,csv_sha256:ref.csv_sha256,source_sha256:state.spec.sources[ref.source].sha256,original}
  for(const lane of ['native','site']){
    const chart=lane==='native'?[...native.days.values()].map(day=>day.bar):market.bars
    const minutes=lane==='native'?native.minutes:feed.bars
    const outcome=await executeChart(page,sources[ref.source],chart,market,false,['Volume log check'],
      [{...feed,bars:minutes}],[],'static',{},[],{logs:true,reads:true})
    const messages=pineMessages(outcome.logs,/^VDTEST\|/)
    entry[lane]={status:outcome.status,reads:outcome.reads,messages,matched:outcome.status==='model'&&
      messages.length===original.length&&original.every((line,i)=>line===messages[i])}
  }
  return entry
}

// Compare the November 24 reference with both independently exported minute
// histories. Each replay keeps that earlier script, chart and input range.
// These are cross-run observations. The library run did not export its own
// constituent minutes, so agreement here cannot certify its input provenance.
async function earlierRuns(page,state){
  const lower=JSON.parse(await input('pine-tv-taiwan-lower-timeframes-20261124.json'))
  const listings=JSON.parse(await input('pine-tv-taiwan-library-20261124.json'))
  const first=lower.captures.find(c=>c.id==='2330-1-v6')
  const {raw}=await captureFiles({...first,program:lower.sources[first.version]})
  const archived=parseLogs(messagesFromCSV(raw.toString('utf8')))
  const old=[...archived.chart.values()].map(row=>row.raw)
  const symbol='TWSE_DLY:2330',feed=state.feeds.get(key(symbol,'1'))
  const recent=state.archives.get(symbol).minutes.filter(b=>b.time>=first.first&&b.time<=first.last)
  const barsByRun={nov24:old,nov28:recent}
  const summary={first:first.first,last:first.last,originalMinuteCSV:first.csv_sha256,
    minuteWindows:Object.fromEntries(Object.entries(barsByRun).map(([k,v])=>[k,{count:v.length,sha256:sha(JSON.stringify(v.map(b=>fields.map(f=>b[f]))))}])),cases:[]}
  for(const spec of listings.captures.filter(c=>c.family==='ta'&&c.symbol===symbol)){
    const program=listings.sources[spec.program]
    const {raw,source}=await captureFiles({...spec,program})
    const native=library.parse(messagesFromCSV(raw.toString('utf8')),spec.family)
    const parents=[...native.rows.values()].map(r=>r.bar)
    const observed=byTime(state.captures.get('direct-'+spec.timeframe).map(r=>({time:r.bar.time,...r})))
    const cross={bars:0,sameOHLCV:0,compared:0,differences:0,first:{}}
    const names=['up','down','delta','dailyOpen','dailyHigh','dailyLow','dailyClose','weeklyOpen','weeklyHigh','weeklyLow','weeklyClose']
    for(const [time,row] of native.rows){
      const current=observed.get(time)
      if(!current)continue
      cross.bars++
      if(!sameBar(row.bar,current.bar))continue
      cross.sameOHLCV++
      for(const [i,name] of names.entries()){
        const recent=current.values[state.spec.titles.indexOf('VD '+dayFields[i])]
        cross.compared++
        if(row.values[name]!==recent){cross.differences++;cross.first[name]??={time,nov24:row.values[name],nov28:recent}}
      }
    }
    const item={id:spec.id,csv_sha256:spec.csv_sha256,source_sha256:program.sha256,cross}
    for(const [name,minutes] of Object.entries(barsByRun)){
      item[name]=await library.replay(page,{spec,source,native},state.libs,parents,state.calendars,{feeds:[{...feed,bars:minutes}]})
    }
    summary.cases.push(item)
  }
  const time=Date.parse('2026-11-23T09:00:00+08:00'),row=state.captures.get('direct-60').find(r=>r.bar.time===time)
  const samples={...barsByRun,site:feed.bars}
  summary.firstHour={time,closeTime:row.bar.closeTime,
    nativeSigned:row.values.slice(7,10),minutes:Object.fromEntries(Object.entries(samples).map(([name,bars])=>{
      const w=windowAt(bars,row.bar).bars
      return [name,{count:w.length,volume:w.reduce((sum,b)=>sum+b.volume,0),rows:w.map(b=>fields.map(k=>b[k]))}]
    }))}
  return summary
}

function historySummary(state){
  return Object.fromEntries([...state.archives].map(([symbol,{days,minutes}])=>{
    const site=state.feeds.get(key(symbol,'1')).bars, nativeByTime=byTime(minutes)
    const common=site.filter(b=>sameBar(b,nativeByTime.get(b.time)))
    const last=[...days.values()].at(-1),children=minutes.slice(last.start,last.start+last.count)
    return [symbol,{days:days.size,nativeMinutes:minutes.length,first:minutes[0].time,last:minutes.at(-1).time,siteMinutes:site.length,
      sameMinutes:common.length,native_sha256:sha(JSON.stringify(minutes)),site_sha256:sha(JSON.stringify(site)),
      lastDay:{bar:last.bar,count:last.count,volume:children.reduce((n,b)=>n+b.volume,0),signed:last.values}}]
  }))
}

function entry(state,ref,native,site){
  const {selected,inputs}=eligibleInputs(state,ref),rows=state.captures.get(ref.id),titles=state.spec.titles
  return {id:ref.id,csv_sha256:ref.csv_sha256,source_sha256:state.spec.sources[ref.source].sha256,inputs,
    native:compare(native,titles,rows),site:compare(site,titles,rows),sameInputs:compare(site,titles,rows,selected)}
}

function totals(cases){
  return Object.fromEntries(['native','site','sameInputs'].map(lane=>{
    const all=cases.map(c=>c[lane]),models=all.filter(r=>r.status==='model')
    return [lane,{models:models.length,timeouts:all.filter(r=>r.status==='timeout').length,
      compared:models.reduce((sum,r)=>sum+r.compared,0),differences:models.reduce((sum,r)=>sum+r.differences,0)}]
  }))
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out,'Pass a preview directory and report path')
  const state=await data()
  const report={fixture,fixture_sha256:sha(state.raw),histories:historySummary(state),cases:[],controls:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of state.spec.captures){
      const native=await execute(page,state,ref,'native')
      const site=await execute(page,state,ref,'site')
      report.cases.push(entry(state,ref,native,site))
    }
    for(const ref of state.spec.logCaptures.filter(c=>c.source==='logcheck'))report.controls.push(await control(page,state,ref))
    report.earlier=await earlierRuns(page,state)
  })
  report.totals=totals(report.cases)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>c.native.status!=='model'||c.native.differences||c.sameInputs.status!=='model'||c.sameInputs.differences)||
    report.controls.some(c=>!c.native.matched))process.exitCode=1
}

module.exports={fixture,data,key,fields,dayFields,observations,compare,sharesDirection,lowerBound,execute,eligibleInputs,control,earlierRuns,historySummary,entry,totals}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
