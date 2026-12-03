// Usage: node --experimental-strip-types scripts/pine-taiwan-period-intrabars.cjs <preview> <report> <minute API test log> [daily API test log] [baseline report]
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart, replayInputs, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('../web/tests/browser/pine-logs.cjs')
const {captureFiles, marketOf, record, totals} = require('./pine-taiwan-earnings.cjs')
const {feedFiles, symbolWithMode} = require('./pine-taiwan-share-actions.cjs')
const {siteArchive, dailyRefreshFromAPI, parseLogs: parseMinuteLogs} = require('./pine-taiwan-lower-timeframes.cjs')

const fixtureName = 'pine-tv-taiwan-period-intrabars-20261125.json'
const minutesName = 'pine-tv-taiwan-lower-timeframes-20261124.json'
const pattern = /^TWP[DCG]~/
const fields = ['time','closeTime','open','high','low','close','volume']
const normalized = value => Number.isNaN(value) ? null : value
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
const read = name=>readFile(path.join(replayInputs,name))
const format = (symbol,frame)=>symbol+'-'+frame
const equals = (a,b,columns=fields)=>!!a&&!!b&&columns.every(field=>sameNumericValue(normalized(a[field]),normalized(b[field])))

function quote(row) {
  const cells = row.split(',').map(cell=>cell==='NaN'?null:Number(cell))
  assert.equal(cells.length,fields.length)
  assert.ok(cells.every(value=>value===null||Number.isFinite(value)))
  return Object.fromEntries(fields.map((field,i)=>[field,cells[i]]))
}

function parse(messages) {
  const parents = new Map(), groups = new Map()
  for (const row of messages) {
    const [tag,...parts] = row.split('~')
    if (tag==='TWPD') {
      const [symbol,frame,timezone,session,candle,state] = parts
      const bar = quote(candle)
      assert.ok(state==='forming'||state==='closed')
      assert.ok(!parents.has(bar.time))
      parents.set(bar.time,{symbol,frame,timezone,session,bar:{...bar,forming:state==='forming'}})
      continue
    }
    const [stamp,symbol,frame,number,data] = parts, time = Number(stamp), n = Number(number)
    const id = `${time}/${format(symbol,frame)}`
    const group = groups.get(id)??{time,symbol,frame,values:[]}
    if (tag==='TWPG') {
      assert.equal(group.values.length,n,id)
      assert.equal(group.count,undefined)
      group.count = n
    } else {
      assert.equal(tag,'TWPC')
      assert.equal(group.values.length,n,id)
      group.values.push(...data.split(';').map(quote))
    }
    groups.set(id,group)
  }
  for (const [id,group] of groups) {
    assert.equal(group.values.length,group.count,id)
    assert.ok(parents.has(group.time),id)
    assert.ok(group.values.every((value,i)=>!i||value.time>group.values[i-1].time),id)
  }
  return {parents,groups}
}

function verifyQuotes(checks,label,expected,actual) {
  for (const field of fields) record(checks,label+'.'+field,expected.time,expected[field],normalized(actual?.[field]))
}

function nativeSources(sample) {
  const pool = new Map()
  for (const group of sample.groups.values()) {
    const key = format(group.symbol,group.frame)
    if (!pool.has(key)) pool.set(key,{symbol:group.symbol,frame:group.frame,bars:new Map()})
    const {bars} = pool.get(key)
    for (const bar of group.values) {
      assert.ok(!bars.has(bar.time),key+'/'+bar.time)
      bars.set(bar.time,bar)
    }
  }
  return pool
}

async function independentMinuteCharts(minuteFixture, lanes) {
  const entries = await Promise.all([...lanes.values()].map(async ({symbol,frame})=>{
    const spec = minuteFixture.captures.find(row=>row.symbol===symbol&&row.frame===frame&&row.version===6)
    assert.ok(spec,format(symbol,frame))
    const {raw} = await captureFiles({...spec,program:minuteFixture.sources[6]})
    const parsed = parseMinuteLogs(messagesFromCSV(raw.toString('utf8')))
    return [format(symbol,frame),new Map([...parsed.chart].map(([time,row])=>[time,row.raw]))]
  }))
  return new Map(entries)
}

async function replay(page,sample,fixture,bars,feeds,calendars,marketInfo) {
  const market = marketOf({...fixture,timeframe:sample.spec.timeframe})
  if (marketInfo) market.symbolInfo = marketInfo
  const result = await executeChart(page,sample.source,bars,market,false,[],feeds,[],'live',{},[],{
    calendars,logs:true,replayStartAt:Date.parse(fixture.captured+'T01:20:00+08:00'),
  })
  if (result.status!=='model') return {status:result.status,message:result.message}
  return {status:'model',...parse(pineMessages(result.logs,pattern))}
}

function compare(sample,result,acceptParent = () => true,siteGroups) {
  if (result.status!=='model') return result
  const parentChecks={}, childChecks={}, inputDifferences=[]
  let parents=0, counts=0, elements=0
  for (const [time,expected] of sample.parents) {
    const actual = result.parents.get(time)
    if (!acceptParent(time)) continue
    parents++
    for (const name of ['symbol','frame','timezone','session']) record(parentChecks,name,time,expected[name],actual?.[name])
    verifyQuotes(parentChecks,'parent',expected.bar,actual?.bar)
    record(parentChecks,'forming',time,expected.bar.forming,actual?.bar.forming)
  }
  for (const [key,expected] of sample.groups) {
    if (!acceptParent(expected.time)) continue
    const {symbol,frame,time} = expected, label = format(symbol,frame)
    const actual = result.groups.get(key)
    const inputs = siteGroups?.get(key)??expected.values
    const matchingTimes = inputs.length===expected.count&&inputs.every((bar,i)=>equals(bar,expected.values[i],['time','closeTime']))
    if (matchingTimes) {
      counts++
      record(childChecks,label+'.count',time,expected.count,actual?.count)
    }
    let matched=0
    for (const [i,bar] of expected.values.entries()) {
      if (!equals(inputs[i],bar)) continue
      matched++
      elements++
      verifyQuotes(childChecks,label,bar,actual?.values[i])
    }
    if (matched!==expected.count||!matchingTimes) {
      const i = expected.values.findIndex((bar,index)=>!equals(inputs[index],bar))
      inputDifferences.push({key,nativeCount:expected.count,siteCount:inputs.length,matched,
        ...(i>=0&&{first:{index:i,native:expected.values[i],site:inputs[i]??null}})})
    }
  }
  return {status:result.status,parents,counts,elements,inputDifferences,
    parent:totals(Object.values(parentChecks)),children:totals(Object.values(childChecks)),parentChecks,childChecks}
}

async function main() {
  const [preview,out,receipt,dailyReceipt,before]=process.argv.slice(2)
  assert.ok(preview&&out&&receipt,'Pass a preview, report and minute API test log')
  const bytes=await read(fixtureName), fixture=JSON.parse(bytes), inputs={native:sha(bytes)}
  const minuteBytes=await read(minutesName), minuteFixture=JSON.parse(minuteBytes)
  inputs.independentMinuteCharts=sha(minuteBytes)
  const calendarBytes=await read('pine-site-calendar-multiples-20261124.json'),calendar=JSON.parse(calendarBytes)
  inputs.calendar=sha(calendarBytes)
  const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
  const dailyRefresh = dailyReceipt ? await dailyRefreshFromAPI(dailyReceipt,inputs) : []
  const site=await siteArchive(minuteFixture,receipt,inputs,calendar,{fullDaily:true,higherTimeframes:['1W','1M'],dailyRefresh})
  const minuteFeed = [...site.lookup].filter(([key])=>/-\d+$/.test(key))
  inputs.minute_feed = sha(JSON.stringify(minuteFeed))
  const window=fixture.window.map(day=>Date.parse(day+'T00:00:00+08:00'))
  const samples=await Promise.all(fixture.captures.map(async spec=>{
    const {raw,source}=await captureFiles({...spec,program:fixture.sources[spec.program]})
    const messages=messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length,spec.lines)
    const sample={spec,source,...parse(messages)}
    assert.deepEqual([...sample.parents.values()].map(row=>({time:row.bar.time,status:row.bar.forming?'forming':'closed'})),spec.parents)
    assert.equal(sample.groups.size,spec.groups)
    assert.equal([...sample.groups.values()].reduce((n,group)=>n+group.count,0),spec.elements)
    return sample
  }))
  const independent=await independentMinuteCharts(minuteFixture,nativeSources(samples[0]))
  await withPineBrowser(preview,async(page,runtime_sha256)=>{
    const cases=[]
    for (const sample of samples) {
      const pool=nativeSources(sample), sourceChecks={}
      const feeds=[...pool.values()].flatMap(({symbol,frame,bars})=>{
        const key=format(symbol,frame), reference=independent.get(key)
        for(const [time,bar] of bars)verifyQuotes(sourceChecks,key,bar,reference.get(time))
        const ticker=symbolWithMode(`TWSE:${symbol}`,'none')
        return feedFiles(new Map([[ticker,[...bars.values()]]]),{timeframe:frame},minuteFixture)
      })
      const chart=[...sample.parents.values()].map(entry=>entry.bar)
      const native=compare(sample,await replay(page,sample,fixture,chart,feeds,calendars))
      const host=site.lookup.get('2330-'+sample.spec.timeframe).filter(bar=>bar.time<window[1]&&bar.closeTime>=window[0])
      const matching=new Set(), parents=new Map(host.map(bar=>[bar.time,bar])), siteGroups=new Map(), chartDifferences=[]
      for (const bar of chart) {
        const actual=parents.get(bar.time)
        if (equals(bar,actual)&&bar.forming===actual.forming)matching.add(bar.time)
        else chartDifferences.push({time:bar.time,native:bar,site:actual??null})
      }
      for (const [key,group] of sample.groups) {
        const parentBar=parents.get(group.time)
        if (!parentBar) continue
        const quotes=site.lookup.get(format(group.symbol,group.frame))
        siteGroups.set(key,quotes.filter(bar=>bar.time>=window[0]&&bar.time<window[1]&&bar.closeTime>parentBar.time&&bar.closeTime<=parentBar.closeTime))
      }
      const fromSite=compare(sample,await replay(page,sample,fixture,host,site.feeds,calendars,site.info.get('2330')),time=>matching.has(time),siteGroups)
      cases.push({id:sample.spec.id,native,site:fromSite,chartDifferences,independent:totals(Object.values(sourceChecks)),sourceChecks})
      console.log(JSON.stringify({id:sample.spec.id,native:native.children??native,site:fromSite.children??fromSite,matching:matching.size,
        independent:cases.at(-1).independent,chartDifferences}))
    }
    const summary=Object.fromEntries(['native','site'].map(lane=>[lane,totals(cases.flatMap(row=>[row[lane].parent,row[lane].children].filter(Boolean)))]))
    const prior=before&&JSON.parse(await readFile(before,'utf8'))
    const baseline = prior && {runtime_sha256:prior.runtime_sha256,inputs:prior.inputs,summary:prior.summary,
      chartDifferences:prior.cases.map(({id,chartDifferences})=>({id,chartDifferences}))}
    await writeFile(out,JSON.stringify({runtime_sha256,inputs,cases,summary,...dailyReceipt&&{dailyRefresh},...baseline&&{baseline}},null,2)+'\n')
  })
}

main().catch(error=>{console.error(error);process.exitCode=1})
