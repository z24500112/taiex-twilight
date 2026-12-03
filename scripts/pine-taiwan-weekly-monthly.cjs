// Usage: node --experimental-strip-types scripts/pine-taiwan-weekly-monthly.cjs <preview> <site-inputs> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {gunzipSync}=require('node:zlib')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('../web/tests/browser/pine-logs.cjs')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {siteFeed}=require('./pine-taiwan-replay.cjs')

const fixtureName='pine-tv-taiwan-weekly-monthly-20261124.json'
const candleFields=['time','closeTime','open','high','low','close','volume']
const prices=candleFields.slice(2)
const sha=data=>createHash('sha256').update(data).digest('hex')
const nativeRef=({version,symbol,timeframe})=>[version,symbol,timeframe].join('/')

function number(cell) {
  if (cell==='' || /^NaN?$/i.test(cell)) return null
  const value=Number(cell)
  assert.ok(Number.isFinite(value),cell)
  return value
}

function csvGroup(text, fields) {
  const cells=text.split(',')
  assert.equal(cells.length,fields.length)
  return Object.fromEntries(fields.map((name,i)=>[name,number(cells[i])]))
}

function groupsOf(fixture) {
  return fixture.symbols.flatMap(([prefix,symbol])=>fixture.cases.map(([mode])=>({prefix,symbol,mode})))
}

function decodeLogs(messages,version,fixture) {
  const byTime=new Map(), groups=groupsOf(fixture)
  for (const message of messages) {
    const [tag,bar,...columns]=message.split('|')
    if(tag!=='TWM'+version)continue
    const candle=csvGroup(bar,candleFields)
    assert.ok(candle.time>0 && candle.closeTime>candle.time && !byTime.has(candle.time),bar)
    assert.equal(columns.length,groups.length)
    const values={}
    for (const [i,{prefix,mode}] of groups.entries()) {
      const group=csvGroup(columns[i],fixture.valueFields)
      for(const [name,value] of Object.entries(group)) values[prefix+'_'+mode+'_'+name]=value
    }
    byTime.set(candle.time,{candle,values})
  }
  return byTime
}

function decodeChartCSV(raw,capture,weekClocks) {
  const [header,...lines]=raw.trim().split(/\r?\n/).map(l=>l.split(','))
  const byTime=new Map(), withoutClock=[]
  assert.deepEqual(header.slice(0,5),['time',...prices.slice(0,4)])
  assert.ok(header.includes('Volume'))
  const columns=capture.columns.map(name=>{
    assert.equal(header.indexOf(name),header.lastIndexOf(name))
    assert.ok(header.includes(name),name)
    return header.indexOf(name)
  })
  for (const line of lines) {
    assert.equal(line.length,header.length)
    const time=Number(line[0])*1000, observation=weekClocks.get(time)
    if(!observation){withoutClock.push(time);continue}
    const candle={time,closeTime:observation.candle.closeTime}
    for(const field of prices) candle[field]=number(line[header.indexOf(field==='volume'?'Volume':field)])
    assert.deepEqual(candle,observation.candle,'Different native weekly inputs at '+time)
    const values=Object.fromEntries(capture.columns.map((name,i)=>[name.replace(/^TWM\d+_/,''),
      number(line[columns[i]])]))
    byTime.set(time,{candle,values})
  }
  assert.equal(lines.length,capture.bars)
  return {byTime,withoutClock}
}

async function readProgram(spec) {
  const source=(await readFile(path.join(replayInputs,spec.file),'utf8')).replaceAll('\r\n','\n').trimEnd()
  assert.equal(sha(source),spec.sha256,spec.file)
  return source
}

async function checkedCSV(capture) {
  const bytes=gunzipSync(await readFile(path.join(replayInputs,capture.file)))
  assert.equal(sha(bytes),capture.csv_sha256,capture.file)
  return bytes.toString('utf8')
}

function checkedLogs(messages,capture,fixture) {
  const meta=messages.filter(line=>line.startsWith('TWMMETA'))
  const timeframe=capture.version===5?capture.timeframe.slice(1):capture.timeframe
  assert.deepEqual(meta,[['TWMMETA'+capture.version,capture.symbol,timeframe,capture.timezone,capture.session,
    capture.currency,capture.mintick].join('|')])
  const byTime=decodeLogs(messages,capture.version,fixture)
  assert.equal(byTime.size,capture.bars,capture.file)
  assert.equal(byTime.keys().next().value,capture.first,capture.file)
  assert.equal(Array.from(byTime.keys()).at(-1),capture.last,capture.file)
  return byTime
}

async function loadEvidence() {
  const raw=await readFile(path.join(replayInputs,fixtureName),'utf8'), fixture=JSON.parse(raw)
  const source=new Map()
  for(const [version,spec] of Object.entries(fixture.sources)) source.set(Number(version),await readProgram(spec))
  const captures=new Map(), chartExports=new Map()
  for (const capture of fixture.captures) {
    const rawCapture=await checkedCSV(capture)
    if(capture.format==='chart-csv') {
      chartExports.set(capture,rawCapture)
      continue
    }
    const byTime=checkedLogs(messagesFromCSV(rawCapture),capture,fixture)
    captures.set(nativeRef(capture),{byTime,withoutClock:[]})
  }
  for(const [capture,csv] of chartExports) {
    const modern= captures.get(nativeRef({...capture,version:6}))
    captures.set(nativeRef(capture),decodeChartCSV(csv,capture,modern.byTime))
  }
  const warmups=new Map(), startup=[]
  for (const capture of fixture.warmup) {
    await readProgram(capture.program)
    const rows=checkedLogs(messagesFromCSV(await checkedCSV(capture)),capture,fixture)
    const full=captures.get(nativeRef(capture)).byTime
    for(const [time,row] of rows)if(full.has(time))assert.deepEqual(row,full.get(time))
    warmups.set(capture.symbol,rows)
  }
  for (const capture of fixture.startup) {
    await readProgram(capture.program)
    const messages=messagesFromCSV(await checkedCSV(capture))
    assert.deepEqual(messages.filter(line=>line.startsWith('TWSTART6|')),['TWSTART6|'+capture.first+'|0'])
    const rows=checkedLogs(messages,capture,fixture)
    const values=Array.from(rows.values()).flatMap(row=>Object.values(row.values))
    startup.push({...capture,observed:values.length,missing:values.filter(x=>x===null).length,validation:'native-only'})
  }
  return {fixture,fixture_sha256:sha(raw),captures,source,warmups,startup}
}

function candles(rows) {
  return Array.from(rows.values(),row=>row.candle)
}

function monthOf(time) {
  const date=new Date(time+8*3600_000)
  return date.getUTCFullYear()*12+date.getUTCMonth()
}

function marketOf(capture) {
  const {symbol,timeframe,session,timezone,currency,mintick}=capture
  const [prefix,ticker]=symbol.split(':')
  return {symbol,timeframe,session,symbolInfo:{tickerid:symbol,ticker,prefix,session:'0900-1325:23456',
    timezone,currency,mintick,type:'stock',pointvalue:1}}
}

function sameCandle(native,site) {
  return site && candleFields.every(name=>native[name]===(Number.isNaN(site[name])?null:site[name]))
}

function matchingMonthlyInputs(native,site) {
  const siteMonths=new Map(site.map(bar=>[monthOf(bar.time),bar]))
  return new Set(native.filter(bar=>sameCandle(bar,siteMonths.get(monthOf(bar.time)))).map(bar=>monthOf(bar.time)))
}

function fullMonthlyContext(row,months) {
  // A three-bar SMA and [1] both need earlier settled monthly inputs.
  const first=monthOf(row.candle.time)-3, last=monthOf(row.candle.closeTime)
  for(let month=first;month<=last;month++)if(!months.has(month))return false
  return true
}

function record(checks,key,time,expected,actual) {
  const item=checks[key]??={compared:0,missing:0,differences:0,firstValid:null}
  item.compared++
  if(expected===null)item.missing++
  else item.firstValid??=time
  if(sameNumericValue(actual,expected))return
  item.differences++
  item.firstDifference??={time,expected,actual:actual??null,present:actual!==undefined}
}

function decodedResult(run,capture,fixture) {
  if (capture.format==='pine-logs')
    return decodeLogs(pineMessages(run.logs,new RegExp('^TWM'+capture.version+'\\|')),capture.version,fixture)
  const byTime=new Map()
  for(const title of capture.columns) {
    const name=title.replace(/^TWM\d+_/,'')
    for (const point of run.plots?.[title]??[]) {
      if(!byTime.has(point.time))byTime.set(point.time,{values:{}})
      byTime.get(point.time).values[name]=point.value
    }
  }
  return byTime
}

async function execute(page,capture,fixture,source,bars,market,feeds,calendars,expected,monthlyMatches) {
  const requestedFeeds=capture.version<5?feeds:feeds.map(feed=>({...feed,timeframe:'M'}))
  const run=await executeChart(page,source,bars,market,false,capture.columns??[],requestedFeeds,[],'static',{},[],
    {logs:true,reads:true,calendars})
  const monthly=Object.fromEntries(fixture.symbols.map(([,symbol])=>[symbol,0]))
  const actual=decodedResult(run,capture,fixture), checks={}, ignored={input:0,chartContext:0,monthly}
  const result={status:run.status,message:run.message,checks,ignored,reads:run.reads,chartBars:bars.length,outputs:actual.size}
  if(run.status!=='model')return result
  for(const [i,bar] of bars.entries()) {
    const reference=expected.get(bar.time)
    if(!reference)continue
    if(i===0){ignored.chartContext++;continue}
    if(!sameCandle(reference.candle,bar)){ignored.input++;continue}
    const available=new Set(fixture.symbols.filter(([prefix,symbol])=>{
      const has=!monthlyMatches || fullMonthlyContext(reference,monthlyMatches[prefix])
      if(!has)ignored.monthly[symbol]++
      return has
    }).map(([prefix])=>prefix))
    for(const [name,value] of Object.entries(reference.values)) {
      if(available.has(name.split('_')[0]))record(checks,name,bar.time,value,actual.get(bar.time)?.values[name])
    }
  }
  return result
}

async function main() {
  const [dist,siteInputs,output]=process.argv.slice(2)
  assert.ok(dist && siteInputs && output,'Pass a preview, site snapshot directory and report destination')
  const {createPineFeed}=await import('../web/src/pine-feed.ts')
  const {fixture,fixture_sha256,captures,source,warmups,startup}=await loadEvidence()
  const pairs=fixture.symbols
  const monthlyNative=Object.fromEntries(pairs.map(([prefix,symbol])=>[prefix,candles(
    captures.get(nativeRef({version:6,symbol,timeframe:'1M'})).byTime)]))
  const closedThrough=Math.min(...Object.values(monthlyNative).map(bars=>bars.at(-1).closeTime))
  const siteHashes={}, sites=new Map(), nativeFeeds=[], siteFeeds=[], monthlyMatches={}
  try {
    for(const [prefix,symbol] of pairs) {
      const {feed,calendars}=await siteFeed(siteInputs,{symbol},siteHashes,createPineFeed)
      sites.set(symbol,{feed,calendars})
      const siteMonths=(await feed.loadRange({symbol,timeframe:'1M'},{})).filter(b=>b.closeTime<=closedThrough)
      const info=await feed.lookupSymbolInfo(symbol)
      const fixtureMeta=fixture.captures.find(c=>c.symbol===symbol && c.timeframe==='1M')
      siteFeeds.push({symbol,timeframe:'1M',bars:siteMonths,symbolInfo:info})
      nativeFeeds.push({symbol,timeframe:'1M',bars:monthlyNative[prefix].filter(b=>b.closeTime<=closedThrough),
        symbolInfo:marketOf(fixtureMeta).symbolInfo})
      monthlyMatches[prefix]=matchingMonthlyInputs(monthlyNative[prefix],siteMonths)
    }
    await withPineBrowser(dist,async(page,runtime_sha256)=>{
      const cases=[]
      for(const capture of fixture.captures.filter(c=>c.timeframe==='1W')) {
        const {byTime,withoutClock}=captures.get(nativeRef(capture))
        const expected=new Map(Array.from(byTime).filter(([,r])=>r.candle.closeTime<=closedThrough))
        const {symbol,timeframe,version}=capture
        const script=source.get(version), market=marketOf(capture), site=sites.get(symbol)
        const barsFromExport=candles(expected)
        const weekly=captures.get(nativeRef({version:6,symbol,timeframe})).byTime
        const earlier=new Map([...warmups.get(symbol),...weekly])
        const warmup=candles(earlier).filter(bar=>bar.time<barsFromExport[0].time).slice(-8)
        assert.ok(warmup.length>0)
        const native=await execute(page,capture,fixture,script,[...warmup,...barsFromExport],market,nativeFeeds,site.calendars,expected)
        const clipped=await execute(page,capture,fixture,script,barsFromExport,market,nativeFeeds,site.calendars,expected)
        const bars=(await site.feed.loadRange({symbol,timeframe},{})).filter(b=>b.closeTime<=closedThrough)
        const symbolInfo=await site.feed.lookupSymbolInfo(symbol)
        const recorded=await execute(page,capture,fixture,script,bars,{...market,symbolInfo},siteFeeds,site.calendars,expected,monthlyMatches)
        cases.push({...capture,sourceSha256:fixture.sources[version].sha256,withoutClock,warmup: warmup.map(bar=>bar.time),
          native,clipped,site:recorded})
        const differences=result=>Object.fromEntries(Object.entries(result.checks).filter(([,r])=>r.differences)
          .map(([key,entry])=>[key,entry.differences]))
        console.log(JSON.stringify({version,symbol,native:native.status,nativeDifferences:differences(native),
          clipped:clipped.status,clippedDifferences:differences(clipped),
          site:recorded.status,siteDifferences:differences(recorded),error:native.message??recorded.message}))
      }
      const summary={}
      for(const lane of ['native','clipped','site']) {
        const checks=cases.flatMap(item=>Object.values(item[lane].checks))
        summary[lane]={compared:checks.reduce((n,r)=>n+r.compared,0),
          differences:checks.reduce((n,r)=>n+r.differences,0),missing:checks.reduce((n,r)=>n+r.missing,0)}
      }
      const report={runtime_sha256,fixture:fixtureName,fixture_sha256,closedThrough,siteHashes,startup,
        monthlyMatchingInputs:Object.fromEntries(pairs.map(([name,symbol])=>[symbol,monthlyMatches[name].size])),
        cases,summary}
      await writeFile(output,JSON.stringify(report,null,2)+'\n')
      console.log(JSON.stringify(summary))
      if(cases.some(row=>['native','clipped','site'].some(name=>row[name].status!=='model' ||
        Object.keys(row[name].checks).length!==(row.columns?.length??groupsOf(fixture).length*fixture.valueFields.length) ||
        Object.values(row[name].checks).some(item=>!item.compared || item.differences))))process.exitCode=1
    })
  } finally {
    for(const {feed} of sites.values())feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
