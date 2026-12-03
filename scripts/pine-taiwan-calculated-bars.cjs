// Usage: node --experimental-strip-types scripts/pine-taiwan-calculated-bars.cjs <preview> <site-inputs> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {siteFeed}=require('./pine-taiwan-replay.cjs')

const fixtureName='pine-tv-taiwan-calculated-bars-20261124.json'
const startupFixtureName='pine-tv-taiwan-weekly-monthly-20261124.json'
const candleFields=['time','closeTime','open','high','low','close','volume']
const tupleFields=['openAt','closeAt','idx','price','prior','mean','memory']
const sha=value=>createHash('sha256').update(value).digest('hex')
const dataKey=({symbol,timeframe})=>[symbol,timeframe].join('/')

function number(cell) {
  if (cell===''||/^NaN?$/i.test(cell))return null
  const value=Number(cell)
  assert.ok(Number.isFinite(value),cell)
  return value
}
function named(fields,values) {
  assert.equal(fields.length,values.length)
  return Object.fromEntries(fields.map((field,i)=>[field,values[i]]))
}
function array(text) {
  if(text==='')return []
  assert.ok(/^\[[^\]]*\]$/.test(text),text)
  const cells=text.slice(1,-1).trim()
  return cells?cells.split(/\s*,\s*/).map(number):[]
}
function parseValues(spec,groups) {
  if(spec.kind==='raw')return {}
  if(spec.kind==='paired')return named(spec.columns,groups.map(group=>group.startsWith('[')?array(group):number(group)))
  if(spec.kind==='matrix'){
    assert.equal(groups.length,spec.columns.length)
    return Object.fromEntries(groups.flatMap((group,i)=>{
      const name=spec.columns[i]
      return group.startsWith('[')?[[name,array(group)]]:
        tupleFields.map((field,k)=>[name+'_'+field,number(group.split(',')[k])])
    }))
  }
  if(spec.kind==='security_lower_tf'){
    assert.equal(groups.length,1)
    return named(spec.columns,groups[0].match(/\[[^\]]*\]/g).map(array))
  }
  if(spec.kind==='startup'){
    const values=groups.flatMap(group=>group.split(',').map(number))
    return named(spec.columns,values)
  }
  assert.equal(groups.length,1)
  return named(spec.columns,groups[0].split(',').map(number))
}
function parseRows(messages,spec) {
  const result=new Map()
  for(const message of messages){
    const [tag,bar,...groups]=message.split('|')
    if(tag!==spec.tag)continue
    const cols=bar.split(/[,;]/)
    assert.equal(cols.length,spec.kind==='startup'?7:11,message)
    const candle=named(candleFields,cols.slice(0,7).map(number))
    assert.ok(candle.time>0 && candle.closeTime>candle.time && !result.has(candle.time),message)
    if(spec.kind!=='startup')candle.forming=cols[9]==='false'
    const main=spec.kind==='startup'?{}:named(['idx','last','confirmed','realtime'],
      [number(cols[7]),number(cols[8]),Number(cols[9]==='true'),Number(cols[10]==='true')])
    result.set(candle.time,{candle,main,values:parseValues(spec,groups)})
  }
  return result
}
async function readProgram(spec) {
  const source=(await readFile(path.join(replayInputs,spec.file),'utf8')).replaceAll('\r\n','\n').trimEnd()
  assert.equal(sha(source),spec.sha256,spec.file)
  return source
}
async function evidence(spec) {
  const data=gunzipSync(await readFile(path.join(replayInputs,spec.file)))
  assert.equal(sha(data),spec.csv_sha256,spec.file)
  const logs=messagesFromCSV(data.toString('utf8'))
  const metadata=logs.find(line=>line.startsWith(spec.kind==='startup'?'TWMMETA6|':'TWCBMETA|'))
  const [,symbol,frame,timezone,session,currency,tick]=metadata.split('|')
  assert.deepEqual([symbol,frame.length===1?'1'+frame:frame,timezone,session,currency,Number(tick)],
    [spec.symbol,spec.timeframe,spec.timezone,spec.session,spec.currency,spec.mintick])
  const rows=parseRows(logs,spec)
  assert.equal(rows.size,spec.bars,spec.file)
  assert.equal(rows.keys().next().value,spec.first,spec.file)
  assert.equal(Array.from(rows.keys()).at(-1),spec.last,spec.file)
  const source=await readProgram(spec.program)
  return {spec,rows,source}
}
function info(spec) {
  const {symbol,timezone,currency,mintick}=spec
  const [prefix,ticker]=symbol.split(':')
  return {tickerid:symbol,ticker,prefix,session:'0900-1325:23456',timezone,currency,mintick,type:'stock',pointvalue:1}
}
function feedsOf(items) {
  return items.flatMap(feed=>[feed,{...feed,timeframe:feed.timeframe.slice(1)}])
}
function record(checks,name,time,want,got) {
  const check=checks[name]??={compared:0,missing:0,differences:0,firstValid:null}
  check.compared++
  if(want===null)check.missing++
  else check.firstValid??=time
  if(sameNumericValue(got,want))return
  check.differences++
  check.firstDifference??={time,expected:want,actual:got??null,present:got!==undefined}
}
function compare(checks,name,time,want,got) {
  if(!Array.isArray(want)){record(checks,name,time,want,got);return}
  if(!Array.isArray(got))got=undefined
  record(checks,name+'.length',time,want.length,got?.length)
  for(const [i,value] of want.entries())record(checks,name+'[]',time,value,got?.[i])
}
function sameCandle(a,b) {
  return b && candleFields.every(name=>Object.is(a[name],Number.isNaN(b[name])?null:b[name]))
}
function totals(checks) {
  const fields=Object.values(checks)
  return Object.fromEntries(['compared','missing','differences'].map(key=>[key,fields.reduce((sum,item)=>sum+item[key],0)]))
}

async function replay(page,{spec,source,rows},chart,feeds,calendars,selection) {
  const {symbol,timeframe,session}=spec
  const market={symbol,timeframe,session,symbolInfo:info(spec)}
  const run=await executeChart(page,source,chart,market,false,[],feeds,[],'live',{},[],{logs:true,calendars})
  const checks={}, ignored={candle:0,window:0}, result={status:run.status,message:run.message,checks,ignored,logged:0}
  if(run.status!=='model')return result
  let typical
  try{
    const logs=pineMessages(run.logs,new RegExp('^'+spec.tag+'\\|'))
    typical=parseRows(logs,spec)
  }catch(error){return {...result,status:'unreadable',message:error.message.slice(0,350)}}
  result.logged=typical.size
  const matches=new Map(chart.map(bar=>[bar.time,bar]))
  for(const [time,expected] of rows){
    if(selection&&!sameCandle(expected.candle,matches.get(time))){ignored.candle++;continue}
    if(selection&&!selection(expected)){ignored.window++;continue}
    const got=typical.get(time)
    for(const [key,val] of Object.entries(expected.main))compare(checks,'main.'+key,time,val,got?.main[key])
    for(const [key,val] of Object.entries(expected.values))compare(checks,key,time,val,got?.values[key])
  }
  return result
}

function siteSelection(spec,native,site) {
  if(spec.kind!=='security' || spec.timeframe!=='1W' || spec.targetFrame!=='1M' || !spec.count ||
     spec.count>site.get(dataKey(spec)).length)return
  const key=dataKey({symbol:spec.target,timeframe:spec.targetFrame})
  const reference=native.get(key), selected=site.get(key)
  if(reference.at(-1).time!==selected.at(-1)?.time)return
  const byTime=new Map(selected.map((bar,index)=>[bar.time,{bar,index}]))
  const startIndex=new Map(reference.map((bar,index)=>[bar.time,index]))
  const siteChart=site.get(dataKey(spec)).slice(-spec.count)
  const chartIndex=new Map(siteChart.map((bar,index)=>[bar.time,index]))
  return ({candle,main,values})=>{
    if(chartIndex.get(candle.time)!==main.idx)return false
    if(values.openAt===null)return true
    const end=startIndex.get(values.openAt)
    const start=end-values.idx
    if(!Number.isInteger(start)||start<0)return false
    const siteStart=byTime.get(reference[start].time)?.index
    if(siteStart===undefined)return false
    // Compare the entire requested series that contributed to the saved
    // counter and SMA. Exclude a revision to any of those same observations.
    return reference.slice(start,end+1).every((bar,i)=>sameCandle(bar,selected[siteStart+i]))
  }
}

async function main() {
  const [dist,siteInputs,output]=process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const [{createPineFeed},bytes,oldBytes]=await Promise.all([
    import('../web/src/pine-feed.ts'),readFile(path.join(replayInputs,fixtureName)),readFile(path.join(replayInputs,startupFixtureName)),
  ])
  const fixture=JSON.parse(bytes), old=JSON.parse(oldBytes)
  const startupColumns=old.symbols.flatMap(([symbol])=>old.cases.flatMap(([name])=>old.valueFields.map(field=>symbol+'_'+name+'_'+field)))
  const matrixZero={...fixture.matrixZero,id:'v6-matrix-zero',stage:'runtime',version:6}
  const [probes,feedInputs,startup,diagnostics]=await Promise.all([
    Promise.all(fixture.captures.map(evidence)),Promise.all(fixture.feeds.map(evidence)),
    Promise.all(old.startup.map(row=>evidence({...row,id:'prior-startup-'+row.count,kind:'startup',tag:'TWM6',columns:startupColumns}))),
    Promise.all([...fixture.diagnostics,matrixZero].map(async spec=>({spec,source:await readProgram(spec.program)}))),
  ])
  const raw=new Map(feedInputs.map(({spec,rows})=>[dataKey(spec),Array.from(rows.values(),r=>r.candle)]))
  const rawFeeds=feedsOf(feedInputs.map(({spec})=>({symbol:spec.symbol,timeframe:spec.timeframe,bars:raw.get(dataKey(spec)),symbolInfo:info(spec)})))
  const siteHashes={}, active=new Map(), site=new Map(), sitePriceFeeds=[], calendars={}
  try {
    for(const symbol of new Set(fixture.feeds.map(f=>f.symbol))) {
      const result=await siteFeed(siteInputs,{symbol},siteHashes,createPineFeed)
      Object.assign(calendars,result.calendars)
      active.set(symbol,result.feed)
    }
    for(const spec of fixture.feeds) {
      const feed=active.get(spec.symbol)
      const bars=await feed.loadRange({symbol:spec.symbol,timeframe:spec.timeframe},{})
      site.set(dataKey(spec),bars)
      sitePriceFeeds.push({symbol:spec.symbol,timeframe:spec.timeframe,bars,symbolInfo:await feed.lookupSymbolInfo(spec.symbol)})
    }
    const siteFeeds=feedsOf(sitePriceFeeds)
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[], errors=[]
      for(const sample of [...probes,...startup]){
        const {spec,rows}=sample, key=dataKey(spec), chart=raw.get(key)
        const input=new Map(chart.map(bar=>[bar.time,bar]))
        for(const {candle} of rows.values())assert.ok(sameCandle(candle,input.get(candle.time)),spec.id+' primary input changed at '+candle.time)
        const native=await replay(page,sample,chart,rawFeeds,calendars)
        const selection=siteSelection(spec,raw,site)
        const recorded=selection?await replay(page,sample,site.get(key),siteFeeds,calendars,selection):undefined
        const details=({status,message,checks})=>({status,message,...totals(checks),
          fields:Object.fromEntries(Object.entries(checks).filter(([,check])=>check.differences).map(([name,check])=>[name,check.firstDifference]))})
        console.log(JSON.stringify({id:spec.id,native:details(native),site:recorded&&details(recorded)}))
        cases.push({id:spec.id,source:spec.program,reference:spec.file,native,site:recorded})
      }
      for(const {spec,source} of diagnostics){
        const chart=raw.get(dataKey(spec)), market={symbol:spec.symbol,timeframe:spec.timeframe,session:'regular',symbolInfo:info(fixture.feeds[0])}
        const run=await executeChart(page,source,chart,market,false,[],rawFeeds,[],'live',{},[],{calendars})
        const phase=run.status==='model'?'accepted':run.status==='diagnostic'?
          (!run.prepared||run.message?.startsWith('Failed to transpile Pine Script version ') ? 'compile':'runtime'):run.status
        const matched=phase===spec.stage&&(spec.message===undefined||!!run.message?.includes(spec.message))
        errors.push({...spec,run,phase,matched})
        console.log(JSON.stringify({id:spec.id,stage:spec.stage,phase,matched,message:run.message}))
      }
      const summary={}
      for(const lane of ['native','site']){
        const checks=cases.filter(row=>row[lane]).map(row=>totals(row[lane].checks))
        summary[lane]=Object.fromEntries(['compared','missing','differences'].map(key=>[key,checks.reduce((sum,row)=>sum+row[key],0)]))
      }
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256:sha(bytes),startupFixture:startupFixtureName,
        startup_fixture_sha256:sha(oldBytes),siteHashes,cases,errors,summary}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(row=>row.native.status!=='model'||!totals(row.native.checks).compared||row.site&&row.site.status!=='model') ||
        Object.values(summary).some(l=>l.differences) || errors.some(r=>!r.matched))process.exitCode=1
    })
  }finally{
    for(const feed of active.values())feed.destroy()
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
