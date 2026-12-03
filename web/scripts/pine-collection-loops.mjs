import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {isDeepStrictEqual as equal} from 'node:util'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

export const fixture='pine-tv-taiwan-collection-loops-20261203.json'
export const fixtureHash='11d8596da9a8cd08d1be57cbdca1d0690276c2a3f631b83b1b2b16238de2bfd9'
export const priceFields=['time','closeTime','open','high','low','close','volume']
const basic=['grownCount','grownSum','shortenedCount','shortenedSum','rowCount','rowSum','matrixFirst','keyOrder','quoteSum','mapClose','emptyLast','result']
const fields={CLV:basic,CLS:[...basic,'grownSize','shortenedSize'],
  CLA:['initial','earlyCount','earlySum','aliasSize','aliasCount','aliasSum','setSum','keptSum','keptValue','helperCount','helperSum','result'],
  CLR:['countAfter','lengthsAfter','totalAfter','countBefore','lengthsBefore','totalBefore','countPop','popped','totalPop','loopVisits','firstSum','result'],
  CLX:['result']}
const frames=['1D','1W','1M','1','5','10','15','30','60']
export const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const identifier=s=>s.replace(/^TWSE_DLY:/,'TWSE:')

export function nativeLoopRows(csv,spec,capture) {
  if(digest(csv)!==capture.csv_sha256)throw Error('TradingView CSV hash mismatch')
  const names=fields[capture.tag], rows=[]
  for(const line of messagesFromCSV(csv)){
    const [tag,chart,frame,...cells]=line.split('|')
    if(tag!==capture.tag || chart!==spec.chart || frame!==capture.timeframe || cells.length!==priceFields.length+names.length)
      throw Error('Unexpected Pine Logs columns')
    const prices=cells.slice(0,priceFields.length).map(Number),time=prices[0]
    const day=new Date(time+8*3600000).toISOString().slice(0,10)
    if(!prices.every(Number.isFinite) || day<spec.verificationStart || day>spec.through ||
      !Number.isSafeInteger(time) || time>=prices[1] || time<=(rows.at(-1)?.prices[0]??0))throw Error('Unexpected chart dates or price data')
    rows.push({line,prices,values:cells.slice(priceFields.length)})
  }
  if(rows.length!==capture.rows || rows[0].prices[0]!==capture.first || rows.at(-1).prices[0]!==capture.last)
    throw Error('Unexpected native history')
  return rows
}

export function comparableTimes(rows,siteBars){
  const supplied=new Map(siteBars.map(bar=>[bar[0],bar]))
  const accepted=[],unavailable=[],different=[],unconfirmed=[]
  for(const {prices} of rows){
    const time=prices[0],bar=supplied.get(time)
    if(!bar)unavailable.push(time)
    else if(bar[7])unconfirmed.push(time)
    else if(prices.some((value,i)=>value!==bar[i]))different.push(time)
    else accepted.push(time)
  }
  return {accepted,unavailable,different,unconfirmed}
}

export function compareLoopOutput(rows,tag,timeframe,output,times){
  const included=new Set(times), logged=new Map(), plots=new Map(output.plots)
  const names=fields[tag], resultIndex=names.indexOf('result')
  for(const line of output.logs){
    const [prefix,symbol,frame,...cells]=line.split('|'),time=Number(cells[0])
    if(prefix!==tag || identifier(symbol)!=='TWSE:2330' || frame!==timeframe || logged.has(time) ||
      cells.length!==priceFields.length+names.length)throw Error('Unexpected site log')
    logged.set(time,cells)
  }
  if(plots.size!==output.plots.length)throw Error('Duplicate chart point')
  const checks={},differentTimes=[],comparableLines=[]
  let differences=0,compared=0,missing=0
  function field(name,time,expected,actual){
    const s=checks[name]??={compared:0,missing:0,firstValid:null,differences:0}
    s.compared++;compared++
    if(expected==='NaN'){s.missing++;missing++}
    else s.firstValid??=time
    if(expected!==actual){
      differences++;s.differences++
      s.firstDifference??={time,expected,actual:actual??null}
      if(differentTimes.at(-1)!==time)differentTimes.push(time)
    }
  }
  for(const {line,prices,values} of rows){
    const time=prices[0]
    if(!included.has(time))continue
    comparableLines.push(line.replace('|TWSE_DLY:2330|','|TWSE:2330|'))
    const cells=logged.get(time)
    for(const [i,name] of priceFields.entries())field(name,time,prices[i],cells?Number(cells[i]):undefined)
    for(const [i,name] of names.entries())field(name,time,values[i],cells?.[priceFields.length+i])
    field('plot(Loop total)',time,Number(values[resultIndex]),plots.get(time))
  }
  return {status:output.status,logged:logged.size,compared,missing,differences,checks,differentTimes,
    nativeLines_sha256:digest(JSON.stringify(comparableLines))}
}

export function uniqueLoopCaptures(spec) {
  if(spec.verificationStart!=='2021-01-01'||spec.through!=='2026-12-02'||!equal(Object.keys(spec.sources),Object.keys(fields)))
    throw Error('Unexpected collection-loop source or verification window')
  const captures=[]
  for(const tag of Object.keys(fields)){
    const cohort=spec.captures.filter(c=>c.tag===tag)
    if(!equal(cohort.map(c=>c.timeframe),[...frames,'1D']) || cohort[0].csv_sha256!==cohort.at(-1).csv_sha256)
      throw Error('Repeat daily capture or frame list differs')
    captures.push(...cohort.slice(0,-1))
  }
  return captures
}

export function loopCase(c,rows,bars,output){
  const scope=comparableTimes(rows,bars)
  const measured=(data,times)=>{
    const {differentTimes,...rest}=compareLoopOutput(rows,c.tag,c.timeframe,data,times)
    return {...rest,differentBars:differentTimes.length,differentBars_sha256:digest(JSON.stringify(differentTimes))}
  }
  return {tag:c.tag,timeframe:c.timeframe,csv_sha256:c.csv_sha256,rows:rows.length,
    scope:Object.fromEntries(Object.entries(scope).map(([key,times])=>[key,{count:times.length,sha256:digest(JSON.stringify(times))}])),
    native:measured(output.native,rows.map(r=>r.prices[0])),site:measured(output.site,scope.accepted)}
}

const before={file:'pine-site-taiwan-collection-loops-20261203-before.json.gz',sha256:'ff7834cc0c724b3f83555d854083ed5600b9f7fa98f52c37d94ff7f0cfc12b07'}
const measurements=new WeakMap()

// Derive the counts from the raw native CSVs and both stored worker outputs.
// A report can describe a subset only when the paired OHLCV and timestamps
// independently identify precisely that same subset.
function measureLoops(spec,archive,after,prior){
  const captures=uniqueLoopCaptures(spec),cases=[],charts=[]
  if(!equal(after.siteBars,prior.siteBars)||!equal(after.site,spec.site)||!equal(prior.site,spec.site)||
    after.fixture_sha256!==fixtureHash||prior.fixture_sha256!==fixtureHash||
    prior.runtime_sha256!=='8b97e162b267488833126439f207fecbd845e1dc8bf0327e227dd3a51a8bc65a'||
    Object.keys(after.outputs).length!==captures.length||Object.keys(prior.outputs).length!==captures.length)throw Error('Invalid input provenance')
  const totals={nativeChecks:0,siteChecks:0,siteRows:0,nativeRows:0,unavailable:0,differentInputs:0,unconfirmed:0,
    priorNativeDifferences:0,priorSiteDifferences:0}
  for(const c of captures){
    const {tag,timeframe}=c,source=spec.sources[tag],key=tag+'-'+timeframe
    const rows=nativeLoopRows(archive[c.csv_sha256],spec,c)
    const bars=after.siteBars[timeframe].slice(-(source.calcBarsCount??spec.calcBarsCount))
    const actual=after.outputs[key],entry=loopCase(c,rows,bars,actual),old=loopCase(c,rows,bars,prior.outputs[key])
    if(entry.native.status!=='model'||entry.site.status!=='model'||entry.native.differences||entry.site.differences||
      entry.native.logged!==rows.length||actual.native.plots.length!==rows.length||!entry.scope.accepted.count)throw Error('Unmatched output')
    cases.push(entry)
    charts.push({tag,timeframe,csv_sha256:c.csv_sha256,source_sha256:source.sha256,rows:entry.site.logged,
      logs_sha256:digest(JSON.stringify(actual.site.logs.map(line=>line.replace('|TWSE_DLY:2330|','|TWSE:2330|')))),
      matchedRows:entry.scope.accepted.count,matched_sha256:entry.site.nativeLines_sha256})
    totals.nativeChecks+=entry.native.compared;totals.siteChecks+=entry.site.compared
    totals.nativeRows+=rows.length;totals.siteRows+=entry.scope.accepted.count
    totals.unavailable+=entry.scope.unavailable.count;totals.differentInputs+=entry.scope.different.count
    totals.unconfirmed+=entry.scope.unconfirmed.count
    totals.priorNativeDifferences+=old.native.differences;totals.priorSiteDifferences+=old.site.differences
  }
  const diagnostics=frames.map(f=>after.diagnostics[f])
  if(!equal(spec.diagnostic.timeframes,[...frames,'1D'])||!diagnostics.every((d,i)=>d.timeframe===frames[i]&&
    [d.native,d.site].every(run=>run.status==='diagnostic'&&run.logs.length===0&&matchesDiagnostic(spec.diagnostic,run.message))))
    throw Error('Native bounds diagnostic differs')
  return {runtime:after.runtime_sha256,cases,charts,diagnostics,totals}
}

const matchesDiagnostic=(native,text)=>typeof text==='string'&&[native.code,native.message,native.stack].every(s=>text.includes(s))

export function verifyCollectionLoops(report,view,read){
  if(!report||!view||![report,view].every(r=>r.fixture===fixture&&r.fixture_sha256===fixtureHash)||
    report.runtime_sha256!==view.runtime_sha256||!/^[a-f0-9]{64}$/.test(view.renderer_sha256)||
    report.outputs?.file!=='pine-site-taiwan-collection-loops-20261203-after.json.gz')return
  const get=ref=>{
    const data=read(ref.file,ref.sha256)
    if(!data)throw Error('Missing evidence '+ref.file)
    return data
  }
  try{
    const spec=JSON.parse(get({file:fixture,sha256:fixtureHash}))
    if(view.siteChart!=='TWSE:2330'||view.nativeChart!==spec.chart||![report,view].every(r=>equal(r.site,spec.site)&&
      r.verificationStart===spec.verificationStart&&r.through===spec.through))return
    for(const ref of [...Object.values(spec.sources),spec.diagnostic.source,spec.site])get(ref)
    const archive=get(spec.exports),packed=get(report.outputs),original=get(before)
    let result=measurements.get(read)
    if(result?.digest!==report.outputs.sha256){
      const unpack=b=>JSON.parse(gunzipSync(b))
      result={digest:report.outputs.sha256,...measureLoops(spec,unpack(archive),unpack(packed),unpack(original))}
      measurements.set(read,result)
    }
    if(result.runtime!==report.runtime_sha256||!equal(result.cases,report.cases)||!equal(result.charts,view.charts)||
      !equal(result.diagnostics,report.diagnostics)||view.diagnostics?.length!==frames.length||
      !view.diagnostics.every((v,i)=>v.timeframe===frames[i]&&v.source_sha256===spec.diagnostic.source.sha256&&matchesDiagnostic(spec.diagnostic,v.text)))return
    return {runtime:result.runtime,renderer:view.renderer_sha256,frames:frames.length,charts:result.charts.length,...result.totals}
  }catch{return}
}
