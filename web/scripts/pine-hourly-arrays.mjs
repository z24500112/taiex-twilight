import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'
import {cover,day} from './pine-adjusted-weeks.mjs'

const periodRecords = process.argv.includes('--period-records')
const family = periodRecords ? 'period-records' : 'hourly-arrays'
const fixture = {file:'pine-tv-taiwan-'+family+'-20261203.json',sha256:periodRecords
  ? '7da51d4b5cf92d084eaeef6e17e99e55c78226420a8632dcdf0961ffaab9c5da'
  : '7c9beeeaededecbff3c0e6645d8c720e3adcc6ad7cb0aac829fabcd6e1efe0b8'}
const workspace = {file:'pine-site-taiwan-'+family+'-20261203-workspace.json.gz',sha256:periodRecords
  ? 'c22d286a4650302a5a54744381f27aaa0cc5d769d71adbc9def9674162158841'
  : '7982b5cf56779115b8fafa342223fcbccefad11ddb0fc8595532cce3038c36ac'}
const logPrefix = periodRecords?'DU':'HA'
const sourceFrames = periodRecords?['60','1D','1W']:['60']
const packaged = new URL('../testdata/',import.meta.url)
const directory = existsSync(new URL(fixture.file,packaged)) ? packaged : new URL('../../testdata/',import.meta.url)
const sha = bytes=>createHash('sha256').update(bytes).digest('hex')
function checked(ref) {
  const bytes=readFileSync(new URL(ref.file,directory))
  assert.equal(sha(bytes),ref.sha256,ref.file)
  return bytes
}
const json = ref=>JSON.parse(ref.file.endsWith('.gz')?gunzipSync(checked(ref)):checked(ref))
const spec=json(fixture), site=json(workspace), archive=json(spec.exports)
assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.session,spec.timezone,spec.chartAdjustment],
  [6,'2021-01-01','2026-12-02','regular','Asia/Taipei','dividend adjustment off'])
assert.deepEqual([site.fixture_sha256,site.editorSha256,site.inputs,site.verificationStart,site.through],
  [fixture.sha256,spec.source.editorSha256,spec.siteInputs,spec.verificationStart,spec.through])
assert.equal(sha(String(checked(spec.source)).replaceAll('\r\n','\n').trimEnd()),site.editorSha256)
checked(spec.siteInputs)
const fields=['time','timeClose','open','high','low','close','volume','previousClose','sma3']
const frames=['1D','1W','1M','1','5','10','15','30','60']
const within = b=>day(b[0])>=spec.verificationStart && day(b[1])<=spec.through
const num = token=>{
  if(token==='NaN')return null
  assert.ok(token?.trim() && Number.isFinite(Number(token)),String(token))
  return Number(token)
}
function rows(lines,capture) {
  const out=new Map(),metadata=[]
  for(const line of lines) {
    const [tag,symbol,frame,prices,...arrays]=line.split('|')
    assert.deepEqual([symbol,frame],[capture.symbol,capture.frame])
    if(tag===logPrefix+'M6'){
      assert.deepEqual(line.split('|').slice(3,6),[spec.timezone,spec.session,capture.peer])
      metadata.push(line)
      continue
    }
    assert.equal(tag,logPrefix+'6')
    assert.equal(arrays.length,sourceFrames.length)
    const children=arrays.join('|')
    const bar=prices.split(',').map(num),time=bar[0]
    assert.ok(bar.length===7 && Number.isSafeInteger(time) && bar[1]>time && within(bar),line)
    const row={bar,prices,children}
    if (out.has(time))assert.deepEqual(row,out.get(time),'Multiple results in one export at '+time)
    out.set(time,row)
  }
  assert.ok(metadata.length && out.size)
  return {rows:out,metadata}
}
const native=new Map(),repeat=new Map(),replayed=new Map(),siteBars=new Map()
for(const c of spec.captures){
  const id=c.symbol+'/'+c.frame, text=archive[c.sha256]
  assert.equal(sha(text),c.sha256,c.name)
  const records=messagesFromCSV(text), parsed=rows(records,c)
  assert.deepEqual([records.length,parsed.metadata.length],[c.records,c.metadata],c.name)
  const group=c.repeat?repeat:native
  assert.ok(!group.has(id),id)
  group.set(id,parsed)
  if(!c.repeat){
    replayed.set(id,rows(site.cases[id],c).rows)
    siteBars.set(id,new Map(site.prices[id].map(b=>[b[0],b])))
    assert.equal(siteBars.get(id).size,site.prices[id].length)
  }
}
for(const symbol of new Set(spec.captures.map(c=>c.symbol))){
  assert.deepEqual(spec.captures.filter(c=>c.symbol===symbol).map(c=>c.frame),
    [...frames,...(periodRecords?['1W','1M','1D']:['1D'])])
}
assert.equal(native.size,27)
assert.equal(repeat.size,periodRecords?9:3)
assert.deepEqual([...new Set(spec.captures.map(c=>c.sha256))].sort(),Object.keys(archive).sort())

function sameInputs(nativeBar,siteBar,columns) {
  return columns.every(i=>nativeBar[i]!==null && nativeBar[i]===siteBar[i])
}
const clock=[0,1], priceColumns=[0,1,2,3,4,5,6]
function firstAtOrAfter(series,time,column=0) {
  let lo=0,hi=series.length
  while(lo<hi){
    const mid=(lo+hi)>>>1
    if(series[mid][column]<time)lo=mid+1
    else hi=mid
  }
  return lo
}
// Determine eligibility solely from the two independently recorded peer charts.
// Overlapping observations on both sides bracket gaps such as exchange suspensions.
function sourceWindow(n,s,start,end) {
  if(![n,s].every(bars=>bars.length && bars[0][0]<=start && bars.at(-1)[1]>=end))
    return {reason:periodRecords?'outsideIndependentSourceCoverage':'outsideIndependentHourlyCoverage'}
  // A week opening in March and ending in April belongs to the April monthly
  // array. Compare epoch milliseconds in (parent open, parent close].
  const column=periodRecords?1:0, offset=periodRecords?1:0
  const ni=firstAtOrAfter(n,start+offset,column),si=firstAtOrAfter(s,start+offset,column)
  const a=n.slice(ni,firstAtOrAfter(n,end+offset,column)),b=s.slice(si,firstAtOrAfter(s,end+offset,column))
  if(a.length!==b.length || !a.every((bar,i)=>sameInputs(bar,b[i],clock)))
    return {reason:periodRecords?'differentSourceSchedule':'differentHourlySchedule'}
  if(b.some(bar=>bar[7]==='forming' || bar[1]>end))
    return {reason:periodRecords?'unconfirmedSourceInput':'unconfirmedHourlyInput'}
  return {a,b,ni,si}
}
function preceding(n,s,ni,si,offsets){
  for(const offset of offsets){
    const a=n[ni-offset],b=s[si-offset]
    if(!a || !b || !within(a) || !within(b))return 'missingWarmup'
    if(b[7]==='forming' || !sameInputs(a,b,clock))return 'differentWarmupClock'
    if(!sameInputs(a,b,[5]))return 'differentWarmupClose'
  }
  return null
}
function decoded(body){
  if(typeof body!=='string' || ['na','outside'].includes(body))return {kind:body??'absent',values:[]}
  const [length,...entries]=body.split(';')
  assert.match(length,/^\d+$/)
  assert.equal(Number(length),entries.length)
  const values=entries.map(s=>{
    const tokens=s.split(',')
    assert.equal(tokens.length,fields.length)
    tokens.forEach(num)
    return tokens
  })
  return {kind:'array',values}
}
function metric(){return {compared:0,differences:0,ranges:{}}}
function observe(m,t,previous,why,expected,actual) {
  const key=why??(expected===actual?'matched':'difference')
  cover(m.ranges,key,t,previous)
  if(why)return
  m.compared++
  if(expected!==actual){
    m.differences++
    m.firstDifference??={time:t,expected,actual:actual??null}
  }
}
function repeatComparison(a,b) {
  const history={},changes=[]
  let prev
  for(const t of [...new Set([...a.rows.keys(),...b.rows.keys()])].sort((x,y)=>x-y)){
    const first=a.rows.get(t),again=b.rows.get(t)
    const same=first && again && first.prices===again.prices && first.children===again.children
    cover(history,same?'same':'changed',t,prev)
    if(!same)changes.push({time:t,first:first??null,repeat:again??null})
    prev=t
  }
  return {history,changes,initialMetadata:a.metadata.length,repeatMetadata:b.metadata.length,
    initialLast:a.metadata.at(-1),repeatedLast:b.metadata.at(-1)}
}
const repeats=Object.fromEntries([...repeat].map(([id,b])=>[id,repeatComparison(native.get(id),b)]))
const frameMinutes = frame=>({'1D':1440,'1W':10080,'1M':43200})[frame]??Number(frame)
const minuteStart = Date.parse(spec.intradayStart+'T00:00:00+08:00')
function compare(c,sourceFrame,laneIndex) {
  const id=c.symbol+'/'+c.frame, source=c.peer+'/'+sourceFrame
  const independent=[...native.get(source).rows.values()].map(r=>r.bar).sort((a,b)=>a[0]-b[0])
  const stored=site.prices[source],host=siteBars.get(id),local=replayed.get(id),remote=native.get(id).rows
  for(const series of [independent,stored])assert.ok(series.every((b,i)=>!i ||
    b[0]>series[i-1][0] && b[1]>series[i-1][1]),source)
  const conflicting=new Set(repeats[id]?.changes.map(r=>r.time)??[])
  const result={siteFirst:site.prices[id][0][0],siteLast:site.prices[id].at(-1)[0],
    nativeBars:remote.size,siteLogged:local.size,source:c.peer,hostLog:metric(),arrayShape:metric(),invalidTimeframe:metric(),
    fullArray:metric(),matchedNonempty:0,matchedEmpty:0,fields:Object.fromEntries(fields.map(name=>[name,metric()]))}
  if(periodRecords && sourceFrame==='1W' && c.frame==='1M')
    result.crossMonth={includedPriorMonth:0,excludedUnclosedWeek:0,firstIncluded:null,firstExcluded:null}
  let previous
  for(const t of [...new Set([...remote.keys(),...local.keys()])].sort((a,b)=>a-b)){
    const r=remote.get(t),s=local.get(t),b=host.get(t)
    const why=!r?'missingNativeHost':!b?'missingSiteHost':b[7]?'incompleteSiteHost':
      !sameInputs(r.bar,b,priceColumns)?'differentHostInputs':conflicting.has(t)?'differentNativeRepeat':null
    observe(result.hostLog,t,previous,why,r?.prices,s?.prices)
    if(!r || sourceFrame==='60' && r.bar[1]<minuteStart){previous=t;continue}
    const expectedBody=r.children.split('|')[laneIndex], actualBody=s?.children.split('|')[laneIndex]
    const expected=decoded(expectedBody), actual=decoded(actualBody)
    if(frameMinutes(c.frame)<frameMinutes(sourceFrame)){
      observe(result.invalidTimeframe,t,previous,why,expectedBody,actualBody)
      previous=t
      continue
    }
    const w=sourceWindow(independent,stored,t,r.bar[1]), skip=why||w.reason
    const shape=a=>a.kind==='array'?a.values.length:a.kind
    observe(result.arrayShape,t,previous,skip,shape(expected),shape(actual))
    let fullReason=skip
    if(!skip){
      // The exported requested context and the standalone native peer chart can
      // be checked independently. Divergent context inputs cannot certify a field.
      const nativeSchedule=expected.kind==='array' && expected.values.length===w.a.length &&
        expected.values.every((values,i)=>sameInputs(w.a[i],values.map(num),clock))
      if(periodRecords)assert.ok(nativeSchedule,id+' '+sourceFrame+' native child clock '+t)
      if(!nativeSchedule)fullReason='nativeContextsDisagreeOnClock'
      for(let i=0;i<w.a.length;i++){
        const parent=w.a[i],childTime=parent[0],expectedValues=expected.values[i],actualValues=actual.values[i]
        const priorSourceTime=independent[w.ni+i-1]?.[0]
        for(const [j,field] of fields.entries()){
          let reason=nativeSchedule?null:'nativeContextsDisagreeOnClock'
          if(!reason && j>=2 && j<=6){
            if(!sameInputs(parent,w.b[i],[j]))reason=w.b[i][j]===null?
              (periodRecords?'missingSiteSourceField':'missingSiteHourlyField'):
              (periodRecords?'differentSourceField':'differentHourlyField')
            else if(parent[j]!==num(expectedValues[j]))reason='nativeContextsDisagreeOnField'
          }
          if(!reason && j>=7)reason=preceding(independent,stored,w.ni+i,w.si+i,j===7?[1]:[0,1,2])
          fullReason??=reason
          observe(result.fields[field],childTime,priorSourceTime,reason,expectedValues?.[j],actualValues?.[j])
        }
      }
    }
    observe(result.fullArray,t,previous,fullReason,expectedBody,actualBody)
    if(!fullReason && expectedBody===actualBody){
      if(expected.values.length)result.matchedNonempty++
      else result.matchedEmpty++
      if(result.crossMonth){
        if(w.a.length && w.a[0][0]<t){
          result.crossMonth.includedPriorMonth++
          result.crossMonth.firstIncluded??={host:t,source:w.a[0].slice(0,2)}
        }
        const next=independent[w.ni+w.a.length], nextLocal=stored[w.si+w.b.length]
        if(next && nextLocal && sameInputs(next,nextLocal,clock) && next[0]<r.bar[1] && next[1]>r.bar[1]){
          result.crossMonth.excludedUnclosedWeek++
          result.crossMonth.firstExcluded??={host:t,source:next.slice(0,2)}
        }
      }
    }
    previous=t
  }
  return result
}
const cases={}
for(const capture of spec.captures.filter(c=>!c.repeat)){
  for(const [index,tf] of sourceFrames.entries()){
    const id=capture.symbol+'/'+capture.frame+(periodRecords?'/'+tf:'')
    const chart=compare(capture,tf,index)
    if(periodRecords && index>0)delete chart.hostLog
    cases[id]=chart
  }
}
const totals={}
for(const chart of Object.values(cases)){
  for(const [name,m] of Object.entries({...chart.fields,...(chart.hostLog && {hostLog:chart.hostLog}),arrayShape:chart.arrayShape,
    invalidTimeframe:chart.invalidTimeframe,fullArray:chart.fullArray})){
    const total=totals[name]??={compared:0,differences:0}
    total.compared+=m.compared; total.differences+=m.differences
  }
}
const report={fixture,workspace,...site.build,verificationStart:spec.verificationStart,through:spec.through,
  captures:spec.captures.length,chartRuns:native.size,totals,
  matchedNonempty:Object.values(cases).reduce((n,c)=>n+c.matchedNonempty,0),
  matchedEmpty:Object.values(cases).reduce((n,c)=>n+c.matchedEmpty,0),repeats,cases}
const bytes=JSON.stringify(report,null,2)+'\n',target=new URL('../reports/pine-taiwan-'+family+'.json',directory)
if(process.argv.includes('--write'))writeFileSync(target,bytes)
else assert.equal(sha(readFileSync(target)),sha(bytes),'Hourly-array comparison report')
console.log(JSON.stringify({totals,matchedNonempty:report.matchedNonempty,matchedEmpty:report.matchedEmpty}))
assert.ok(Object.values(totals).every(x=>x.differences===0),'A same-input result differs. Inspect the preserved outputs.')
assert.ok(report.matchedNonempty>0 && report.matchedEmpty>0 && totals.invalidTimeframe.compared>0,
  'Expected independently comparable nonempty arrays, empty arrays and invalid-timeframe results')
