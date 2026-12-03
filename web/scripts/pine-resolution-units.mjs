import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const fields=['time','closeTime','open','high','low','close','volume']
export const resolutionDigest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

// The CSV contains the script's original strings. Keep the price inputs
// separate from the symbol, timeframes, multiplier and booleans being tested.
function frame(parts){
  if(parts.length===1&&parts[0]==='~')return null
  assert.equal(parts.length,12)
  const [symbol,period,main,multiplier,flags,...values]=parts
  assert.match(flags,/^[01]{8}$/)
  const bar=Object.fromEntries(fields.map((field,i)=>[field,Number(values[i])]))
  assert.ok(fields.every(field=>Number.isFinite(bar[field]))&&bar.closeTime>bar.time&&bar.volume>=0)
  return {symbol,period,main,multiplier:Number(multiplier),flags,bar}
}

export function resolutionReference(csv,ref){
  const lines=messagesFromCSV(csv.toString('utf8')),hosts=[],frames=new Map(),byHost=new Map()
  let host
  const entries=lines.map((line,index)=>{
    const [tag,input,stamp,...rest]=line.split('|')
    assert.equal(input,String(ref.batch))
    if(tag==='TFH'){
      const header=frame(rest)
      assert.equal(Number(stamp),hosts.length)
      assert.equal(header.symbol,ref.symbol)
      assert.equal(header.period,ref.timeframe)
      host={header,ordinal:Number(stamp),children:[],requests:[]}
      hosts.push(host)
      byHost.set(header.bar.time,host)
      return {tag,host,index}
    }
    assert.equal(Number(stamp),host.header.bar.time)
    if(tag==='TFL'){
      assert.equal(ref.source,'lower')
      host.length=Number(rest[0])
      return {tag,host,index}
    }
    assert.equal(tag,ref.source==='lower'?'TFC':'TFR')
    const tf=tag==='TFR'?rest[0]:input,quote=frame(rest.slice(1))
    const entry={tag,host,index,tf,quote,ordinal:tag==='TFC'?Number(rest[0]):undefined}
    if(tag==='TFC'){
      assert.equal(entry.ordinal,host.children.length)
      assert.ok(quote)
      host.children.push(entry)
    }else host.requests.push(entry)
    if(!frames.has(tf))frames.set(tf,new Map())
    if(quote){
      assert.equal(quote.symbol,ref.peer)
      const timeline=frames.get(tf),prior=timeline.get(quote.bar.time)
      if(prior)assert.deepEqual(prior,quote.bar)
      timeline.set(quote.bar.time,quote.bar)
    }
    return entry
  })
  assert.equal(hosts.length,6)
  assert.equal(lines.length,ref.messages)
  assert.deepEqual([hosts[0].header.bar.time,hosts.at(-1).header.bar.time],[ref.first,ref.last])
  if(ref.source==='lower'){
    if(!frames.has(ref.batch))frames.set(ref.batch,new Map())
    for(const h of hosts)assert.equal(h.children.length,Math.max(0,h.length))
  }
  return {lines,entries,hosts,byHost,frames}
}

export function logDifference(reference,actual){
  const changes=[]
  for(let i=0;i<Math.max(reference.length,actual.length);i++)
    if(reference[i]!==actual[i])changes.push([i,actual[i]??null])
  return {count:actual.length,reference:resolutionDigest(reference),replay:resolutionDigest(actual),changes}
}

// Compare aligned entries by host opening time and by requested period or
// child ordinal so one missing intrabar cannot shift all later comparisons.
export function logKey(line){
  const p=line.split('|')
  switch(p[0]){
    case 'TFH': return 'H/'+p[8]
    case 'TFR': return 'R/'+p[2]+'/'+p[3]
    case 'TFL': return 'L/'+p[2]
    case 'TFC': return 'C/'+p[2]+'/'+p[3]
    default: throw Error('Unexpected log '+p[0])
  }
}

function sameQuote(native,site){
  return site&&!site.forming&&!site.missing&&fields.every(field=>native[field]===site[field])
}

export function siteAlignment(ref,raw,hostBars,feeds){
  const hosts=hostBars.slice(-raw.hosts.length)
  const available=new Map(feeds.map(feed=>[feed.timeframe,feed.bars.slice(-ref.depth)]))
  const aligned=[],reasons={},missingInputs=[]
  function take(entry,reason){
    if(!reason)aligned.push(entry.index)
    else{
      reasons[reason]=(reasons[reason]??0)+1
      missingInputs.push([entry.index,reason])
    }
  }
  const lower=new Map()
  for(const e of raw.entries){
    const host=e.host.header.bar,local=hosts[e.host.ordinal]
    if(!sameQuote(host,local)){take(e,'host');continue}
    if(e.tag==='TFH'){take(e);continue}
    if(e.tag==='TFR'){
      const bars=available.get(e.tf)
      // On a closed chart bar, gaps_off and lookahead_off select the
      // latest completed requested bar. Check the feed before reading logs.
      const selected=bars.findLast(b=>b.closeTime<=host.closeTime)
      if(!e.quote){take(e,'unavailable-reference');continue}
      take(e,!selected||selected.time!==e.quote.bar.time?'requested-time':
        !sameQuote(e.quote.bar,selected)?'requested-quote':null)
      continue
    }
    if(!lower.has(host.time)){
      const bars=available.get(ref.batch)
      lower.set(host.time,bars.filter(b=>b.time>=host.time&&b.time<host.closeTime))
    }
    const localChildren=lower.get(host.time)
    if(e.tag==='TFL'){
      const equal=e.host.length>0&&e.host.length===localChildren.length&&
        e.host.children.every((child,i)=>sameQuote(child.quote.bar,localChildren[i]))
      take(e,equal?null:e.host.length<=0?'empty-or-invalid-array':'intrabar-sequence')
    }else{
      const selected=localChildren[e.ordinal]
      take(e,!selected||selected.time!==e.quote.bar.time?'intrabar-time':
        !sameQuote(e.quote.bar,selected)?'intrabar-quote':null)
    }
  }
  return {aligned,reasons,missingInputs}
}

const fixture='pine-tv-taiwan-resolution-units-20261129.json'
const manifestHash='4482505fca0b4a3a4fb5c92cc2d7e481df87f31f476e7da1793f75c1a8cbf287'
const before={file:'pine-site-taiwan-resolution-units-20261129-before.json.gz',sha256:'f9477dfe493966cf12f72b2ce6e140014a126be85406cffd6685ad4c4ef601ec'}
const venue={file:'pine-official-twse-2317-resolution-units-20250411.json.gz',sha256:'115141578a185cbec89e0af2ab5f013007cdcfb54fa418ab9dabd6af4f28ddbd'}
const hashBytes=bytes=>createHash('sha256').update(bytes).digest('hex')

function nativeCSV(ref,read){
  const csv=gunzipSync(read({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(hashBytes(csv),ref.csv_sha256,ref.id)
  return csv
}

function replayLines(reference,lane){
  assert.equal(lane.status,'model')
  assert.ok(Number.isSafeInteger(lane.count)&&lane.count>=0&&lane.count<=16384)
  const lines=reference.slice(0,lane.count)
  for(const [i,value] of lane.changes){
    assert.ok(Number.isSafeInteger(i)&&i>=0&&i<Math.max(reference.length,lane.count))
    if(i<lane.count){assert.equal(typeof value,'string');lines[i]=value}
  }
  const {count,replay,changes}=logDifference(reference,lines)
  assert.equal(count,lane.count)
  assert.equal(lane.reference,resolutionDigest(reference))
  assert.equal(replay,lane.replay)
  assert.deepEqual(changes,lane.changes)
  return lines
}

// The independent 300-week export includes each requested daily candle.
// Compare the full year, including days present in just one of the feeds.
function dailyConstituents(csv,year){
  const [heading,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/)
  const columns=new Map(heading.split(',').map((key,i)=>[key,i])),days=new Map()
  for(const row of rows){
    const cells=row.split(',')
    for(let i=0;i<Number(cells[columns.get('WI days')]);i++){
      const bar=Object.fromEntries(['time','open','high','low','close','volume'].map(field=>{
        const value=cells[columns.get('WI '+i+' '+field)]
        assert.ok(value&&Number.isFinite(Number(value)))
        return [field,Number(value)]
      }))
      const date=new Date(bar.time).toISOString().slice(0,10)
      if(date.startsWith(year)){assert.ok(!days.has(date));days.set(date,bar)}
    }
  }
  return days
}

function checkHistoricalInputs(read,market){
  const archive=JSON.parse(gunzipSync(read(venue))), weekly=JSON.parse(read(archive.componentWeeklyFixture))
  const capture=id=>weekly.captures.find(c=>c.id===id)
  read(weekly.sources.weekly)
  const days=dailyConstituents(nativeCSV(capture('weekly-2317-1W'),read),'2025')
  assert.deepEqual(days,dailyConstituents(nativeCSV(capture('weekly-2317-1W-repeat'),read),'2025'))
  assert.equal(days.size,242)
  const symbol=archive.symbol,date=archive.tradingDate
  const stock=JSON.parse(gunzipSync(read(market.sites[symbol]))).instruments.find(s=>s.symbol===symbol)
  const siteDays=stock.bars.filter(b=>b.date.startsWith('2025'))
  const differences=[],extra=[]
  for(const b of siteDays){
    const current=[b.open,b.high,b.low,b.close,b.non_block_volume],native=days.get(b.date)
    if(!native){extra.push([b.date,...current,b.volume]);continue}
    for(const [i,field] of ['open','high','low','close','volume'].entries())
      if(native[field]!==current[i])differences.push([b.date,field,native[field],current[i]])
  }
  assert.equal(new Set(siteDays.map(b=>b.date)).size,days.size+1)
  assert.deepEqual(extra,[['2025-07-30',0,0,0,0,0,0]])
  assert.deepEqual(differences,[[date,'volume',297330610,297330611]])

  const reports=Object.values(archive.reports)
  assert.ok(reports.length===5&&reports.every(r=>r.stat==='OK'))
  const shares=value=>Number(String(value).replaceAll(',',''))
  const monthly=reports.find(r=>r.fields[0]==='日期'&&r.title.includes(symbol))
  const gross=shares(monthly.data.find(r=>r[0]==='114/04/11')[1])
  const table=reports.find(r=>r.selectType==='S')
  const single=table.data.filter(r=>r[0]===symbol).reduce((n,r)=>n+shares(r[4]),0)
  const baskets=reports.find(r=>r.selectType==='M').data.slice(0,-1)
  assert.equal(baskets.length,2)
  let basket=0
  for(const [,params,,size,total] of baskets){
    const query=new URLSearchParams({...params,response:'json'})
    const detail=archive.reports['https://www.twse.com.tw/rwd/zh/block/BFIAUU?'+query].data
    const members=detail.slice(0,-1)
    assert.equal(members.length,Number(size))
    assert.equal(members.reduce((n,r)=>n+shares(r[3]),0),shares(total))
    basket+=members.filter(r=>r[0]===symbol).reduce((n,r)=>n+shares(r[3]),0)
  }
  assert.deepEqual([gross,single,basket],[297865611,535000,0])
  assert.equal(gross-single-basket,differences[0][3])
}

export function assertResolutionEvidence(report,hash,rendererHash,readTrusted){
  assert.ok(report?.fixture===fixture&&report.fixture_sha256===manifestHash)
  for(const [actual,expected] of [[report.runtime_sha256,hash],[report.renderer_sha256,rendererHash]]){
    assert.match(actual,/^[a-f0-9]{64}$/)
    if(expected)assert.equal(actual,expected)
  }
  const read=ref=>{
    const bytes=readTrusted(ref.file,ref.sha256)
    assert.ok(bytes,ref.file)
    return bytes
  }
  const spec=JSON.parse(read({file:fixture,sha256:manifestHash}))
  const market=JSON.parse(read(spec.marketFixture)),prior=JSON.parse(gunzipSync(read(before)))
  for(const ref of [...Object.values(spec.sources),market.calendar,spec.tape,...Object.values(market.sites)])read(ref)
  for(const {endpoint,inputs} of Object.values(market.minuteSources)){
    const bytes=gunzipSync(read(endpoint))
    assert.equal(hashBytes(bytes),endpoint.response_sha256)
    assert.equal(JSON.parse(bytes).input_sha256,hashBytes(read(inputs)))
  }
  checkHistoricalInputs(read,market)
  assert.equal(spec.version,6)
  assert.equal(spec.diagnostics[0].code,'RE10065')
  assert.ok(spec.captures.length===113&&report.cases.length===spec.captures.length)
  const resolutions=new Set(),matchedPeriods=new Set(),corrected=new Set(),masks=[]
  let count=0,alignedCount=0,fixedLows=0
  for(const [i,ref] of spec.captures.entries()){
    const result=report.cases[i],raw=resolutionReference(nativeCSV(ref,read),ref)
    assert.deepEqual([result.id,result.csv_sha256],[ref.id,ref.csv_sha256])
    const expectedRequests=raw.hosts.every(h=>h.length===-1)?[]:[...raw.frames.keys()].map(tf=>ref.peer+'/'+tf)
    for(const run of [result.native,result.site])assert.deepEqual(run.requests,expectedRequests)
    assert.deepEqual(replayLines(raw.lines,result.native),raw.lines)
    const local=replayLines(raw.lines,result.site)
    const byKey=new Map(local.map(line=>[logKey(line),line]))
    assert.equal(byKey.size,local.length)
    const excluded=new Map(result.missingInputs),eligible=new Set(result.aligned),reasons={}
    for(const e of raw.entries){
      assert.notEqual(excluded.has(e.index),eligible.has(e.index))
      if(e.tag==='TFR'&&e.quote)resolutions.add(e.tf)
      if(eligible.has(e.index)){
        assert.equal(byKey.get(logKey(raw.lines[e.index])),raw.lines[e.index])
        if(e.tag==='TFR'&&e.quote)matchedPeriods.add(e.tf)
      }else{
        const reason=excluded.get(e.index)
        reasons[reason]=(reasons[reason]??0)+1
      }
    }
    assert.deepEqual(result.alignedDifferences,[])
    assert.deepEqual(result.reasons,reasons)
    masks.push([ref.id,result.aligned,result.missingInputs])
    count+=raw.lines.length
    alignedCount+=result.aligned.length
    // Isolate the before/after candle low from the unresolved one share.
    const earlier=prior.cases[i]
    assert.equal(earlier.id,ref.id)
    const old=replayLines(raw.lines,earlier.site)
    for(const e of raw.entries){
      if(e.tag!=='TFR'||!e.quote||old[e.index]===local[e.index])continue
      const previous=old[e.index].split('|'),current=local[e.index].split('|')
      assert.equal(previous[13],'0')
      assert.equal(Number(current[13]),e.quote.bar.low)
      previous[13]=current[13]
      assert.deepEqual(previous,current)
      assert.equal(Number(current[15]),e.quote.bar.volume+1)
      fixedLows++
      corrected.add(e.tf)
    }
  }
  // Freeze the per-row input selection determined before executing Pine.
  assert.equal(resolutionDigest(masks),'eacd13e093d840256e10ef1d07f52d584e250ca8e3d1ea85f2ae09a9f0dc826f')
  assert.deepEqual([count,alignedCount,resolutions.size,matchedPeriods.size,corrected.size,fixedLows],
    [16643,10288,1875,1745,124,894])
  return true
}
