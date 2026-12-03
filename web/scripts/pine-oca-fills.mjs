import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual as equal} from 'node:util'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'
import {cover,day} from './pine-adjusted-weeks.mjs'
import {localTradeTime,tradeLedger} from './pine-trade-ledger.mjs'

const fixture={file:'pine-tv-taiwan-oca-fills-20261203.json',sha256:'6811665bc033c48217678e8929f27a5583e290f9fe2fda091b8295a387f9938f'}
// The strategy prints eight decimal places. Use a separately captured, more
// precise native OHLCV series before accepting any broker comparison.
const hostFixture={file:'pine-tv-taiwan-color-channels-20261203.json',sha256:'c66302bd784bbedc74411a66d19e26950535364279519cf031581d72b026cf54'}
const before={file:'pine-site-taiwan-oca-fills-20261203-workspace-before.json.gz',sha256:'556ec91a313ca05e9bfc8e12ff3c36fb84834825d5fc58c4d1a16c5b21a2a887'}
const after={file:'pine-site-taiwan-oca-fills-20261203-workspace.json.gz',sha256:'140f16f735df7ce82b76a7f1425c08bc881d7b6dd74acbdacac7239506d87331'}
const frames=['1D','1W','1M','1','5','10','15','30','60']
const modes=['reduce','cancel','none']
const sha=b=>createHash('sha256').update(b).digest('hex')
const numeric=s=>s.split(',').map(x=>x==='NaN'?null:Number(x))
const stat=()=>({compared:0,beforeDifferences:0,differences:0})
function compare(count,expected,old,actual){
  count.compared++
  if(!equal(expected,old))count.beforeDifferences++
  if(!equal(expected,actual))count.differences++
}
function bars(lines,tag,c,from,through){
  let previous=-Infinity
  return lines.map(line=>{
    const p=line.split('|'),host=numeric(p[3]),[time,end]=host
    assert.deepEqual(p.slice(0,3),[tag,c.symbol,c.frame])
    assert.ok(host.length===7&&time>previous&&end>time&&day(time)>=from&&day(time)<=through)
    previous=time
    if(tag==='PC6')return {time,host,confirmed:p[4]==='true'}
    assert.equal(p.length,8)
    const [anchor,step,phase,mode,priced,confirmed,tick]=p[4].split(',')
    assert.ok(Number.isInteger(+step)&&+step>=0&&+phase===+step%8&&modes[+mode]&&+tick>0)
    return {time,host,confirmed:confirmed==='true',tick:+tick,step:+step,phase:+phase,mode:modes[+mode],
      priced:priced==='true',anchor:+anchor,line,parts:p}
  })
}
function nativeHostReason(bar,precise,stock,through){
  if(!stock)return 'missingSiteBar'
  if(!bar.confirmed||day(bar.host[1])>through||stock[7]==='forming')return 'unconfirmed'
  if(!precise)return 'missingPreciseNativeHost'
  if(!precise.confirmed||precise.host.some((v,i)=>{
    const actual=bar.host[i]
    if(i<2||i===6||actual===null||v===null)return actual!==v
    return Math.abs(actual-v)>0.5e-8+Number.EPSILON*Math.abs(v)
  }))return 'differentNativeCaptures'
  return stock[7]==='missing'||!equal(stock.slice(0,7),precise.host)?'differentInputs':'comparable'
}
function displayedNumber(text){
  const n=Number(text.replaceAll(',',''))
  assert.ok(text.trim()&&Number.isFinite(n),text)
  return n===0?0:n
}
function displayedDate(text,resolution){
  assert.match(text,/^\d{4}\/\d\d\/\d\d \d\d:\d\d$/)
  return text.replaceAll('/','-').slice(0,resolution==='day'?10:16)
}
export function siteTrade(row,resolution){
  assert.ok(row.length===12&&['多','空'].includes(row[0]))
  const date=text=>displayedDate(text,resolution)
  return {side:row[0]==='多'?'long':'short',entryDate:date(row[1]),entryPrice:displayedNumber(row[2]),
    exitDate:row[3]==='持倉中'?undefined:date(row[3]),exitPrice:row[3]==='持倉中'?undefined:displayedNumber(row[4]),
    qty:displayedNumber(row[5]),pnl:row[6]==='—'?undefined:displayedNumber(row[6]),commission:displayedNumber(row[7]),
    maxRunup:displayedNumber(row[8]),maxDrawdown:-displayedNumber(row[9]),entryId:row[10],exitId:row[11]}
}
function closedByDate(trades){
  const index=new Map()
  for(const trade of trades)if(trade.exitDate){
    if(!index.has(trade.exitDate))index.set(trade.exitDate,[])
    index.get(trade.exitDate).push(trade)
  }
  return index
}
const tradeFields=['side','entryDate','entryId','entryPrice','exitDate','exitId','exitPrice','qty','pnl','commission','maxRunup','maxDrawdown']
const fieldValue=(trade,name)=>trade?.[name]===0?0:trade?.[name]??null
function measure(c,native,precise,stock,old,now,csv,spec){
  const resolution=/^\d+$/.test(c.frame)?'minute':'day'
  const start=resolution==='minute'?spec.minuteWindowStart:spec.verificationStart
  const site=stock.filter(b=>day(b[0])>=start&&day(b[0])<=spec.through)
  const prior=bars(old.logs,'OG6',c,start,spec.through),fixed=bars(now.logs,'OG6',c,start,spec.through)
  const times=site.map(b=>b[0]),indexes=new Map(times.map((v,i)=>[v,i]))
  assert.deepEqual(prior.map(b=>b.time),times)
  assert.deepEqual(fixed.map(b=>b.time),times)
  const nativeTimes=new Set(native.map(b=>b.time))
  const nativeTrades=tradeLedger(csv,'TWD',resolution)
  assert.equal(nativeTrades.length,c.entries)
  const tradeLists=[nativeTrades,old.rows.map(r=>siteTrade(r,resolution)),now.rows.map(r=>siteTrade(r,resolution))]
  const ledgers=tradeLists.map(closedByDate)
  const hostCoverage={},windowCoverage={},ledgerCoverage={},groups={},outputs=stat(),tradeBars=stat(),fields={},changed=[],remaining=[]
  const eligibleDates=new Set(),delayedLimitB={},byOutput=Object.fromEntries(['host','control','position','openTrades','closedTrades'].map(n=>[n,stat()]))
  let lastReset,firstBadInWindow,ledgerRows=0,previous
  for(const [i,v] of native.entries()){
    const j=indexes.get(v.time),a=prior[j],b=fixed[j]
    const reason=nativeHostReason(v,precise.get(v.time),site[j],spec.through)
    cover(hostCoverage,reason,v.time,previous)
    // At phase zero Pine logs the incoming position before the immediate
    // close. The next bar starts a new book and observes that close.
    const anchor=lastReset
    let invalid=firstBadInWindow
    if(reason!=='comparable')invalid=reason
    else if(j===undefined||anchor!==undefined&&j-indexes.get(native[anchor].time)!==i-anchor)invalid='differentBarSequence'
    else if(v.step!==a.step||v.step!==b.step)invalid='differentCalendarHistory'
    if(anchor===undefined&&!invalid)invalid='missingPriorReset'
    if(v.phase===0){
      lastReset=i
      firstBadInWindow=reason!=='comparable'?reason:a.step!==v.step||b.step!==v.step?'differentCalendarHistory':undefined
      // Consecutive resets can still show aggregates from an older cycle
      // in the diagnostic. A phase-one base is needed for that output.
      if(anchor!==undefined&&!invalid&&i-anchor<2)invalid='missingCycleBaseline'
    }else firstBadInWindow=invalid
    cover(windowCoverage,invalid??'comparable',v.time,previous)
    previous=v.time
    if(invalid)continue
    const key=v.mode+'/'+(v.priced?'limit':'market')
    compare(outputs,v.line,a.line,b.line)
    compare(groups[key]??=stat(),v.line,a.line,b.line)
    for(const [k,name] of Object.keys(byOutput).entries())compare(byOutput[name],v.parts[k+3],a.parts[k+3],b.parts[k+3])
    if(v.line!==a.line&&changed.length<6)changed.push({time:v.time,phase:v.phase,mode:v.mode,
      native:v.parts.slice(5),before:a.parts.slice(5),after:b.parts.slice(5)})
    if(v.line!==b.line&&remaining.length<6)remaining.push({time:v.time,expected:v.line,actual:b.line})
    if(v.priced&&[3,4,5].includes(v.phase)&&v.parts[7].split(';').some(leg=>{
      const cells=leg.split(',')
      return cells[1]==='B'&&Number(cells[3])===v.time
    })){
      const group=v.mode+'/phase'+v.phase
      delayedLimitB[group]=(delayedLimitB[group]??0)+1
    }
    const date=localTradeTime(v.time,resolution)
    const lists=ledgers.map(ledger=>ledger.get(date)??[])
    cover(ledgerCoverage,'comparable',v.time,native[i-1]?.time)
    eligibleDates.add(date)
    const canonical=lists.map(list=>list.map(t=>tradeFields.map(f=>fieldValue(t,f))))
    compare(tradeBars,...canonical)
    ledgerRows+=lists[0].length
    compare(fields.count??=stat(),...lists.map(list=>list.length))
    for(let ix=0;ix<Math.max(...lists.map(list=>list.length));ix++){
      for(const f of tradeFields){
        compare(fields[f]??=stat(),...lists.map(rows=>fieldValue(rows[ix],f)))
      }
    }
  }
  let priorSite
  for(const time of times){
    if(!nativeTimes.has(time))cover(hostCoverage,'missingNativeBar',time,priorSite)
    priorSite=time
  }
  const tradesOutside=tradeLists.map(list=>({open:list.filter(t=>!t.exitDate).length,
    closedOutsideWindow:list.filter(t=>t.exitDate&&!eligibleDates.has(t.exitDate)).length}))
  return {nativeBars:native.length,siteBars:site.length,hostCoverage,windowCoverage,outputs,byOutput,groups,changed,remaining,
    delayedLimitB,ledgerCoverage,tradeBars,ledgerRows,fields,tradesOutside}
}

export function ocaFillsReport(read){
  const bytes=ref=>{
    const b=read(ref.file,ref.sha256)
    assert.ok(b,ref.file)
    assert.equal(sha(b),ref.sha256,ref.file)
    return b
  }
  const json=ref=>JSON.parse(ref.file.endsWith('.gz')?gunzipSync(bytes(ref)):bytes(ref))
  const spec=json(fixture),hostSpec=json(hostFixture),old=json(before),now=json(after),prices=json(spec.prices)
  const captured=json(spec.exports),hostArchive=json(hostSpec.exports)
  assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.timezone,spec.session,spec.barReplay],
    [6,'2021-01-01','2026-12-02','Asia/Taipei','regular',false])
  for(const key of ['verificationStart','through','timezone','session','chartAdjustment','minuteWindowStart','siteInputs'])
    assert.deepEqual(hostSpec[key],spec[key])
  const source=bytes(spec.source)
  assert.ok(source.toString().startsWith('//@version=6\n'))
  assert.equal([...source].reduce((v,x)=>Math.imul(v^x,16777619)>>>0,2166136261).toString(16),spec.source.editorFNV)
  bytes(spec.siteInputs)
  bytes(hostSpec.sources.channels)
  assert.deepEqual(prices.inputs,spec.siteInputs)
  for(const shot of [old,now]){
    assert.deepEqual([shot.fixture,shot.fixture_sha256,shot.prices,shot.through],[fixture.file,fixture.sha256,spec.prices,spec.through])
  }
  assert.equal(old.build.renderer_sha256,now.build.renderer_sha256)
  assert.notEqual(old.build.runtime_sha256,now.build.runtime_sha256)
  const cases={},repeats=[],seen=new Set()
  for(const code of ['2330','3321']){
    const cohort=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+code)
    assert.deepEqual(cohort.map(c=>c.frame),[...frames,'1D'])
    for(const [i,c] of cohort.entries()){
      const logs=captured[c.log.sha256],trades=captured[c.trades.sha256]
      assert.equal(sha(logs),c.log.sha256)
      assert.equal(sha(trades),c.trades.sha256)
      seen.add(c.log.sha256);seen.add(c.trades.sha256)
      if(i===frames.length){
        repeats.push({symbol:c.symbol,logs:cohort[0].log.sha256===c.log.sha256,trades:cohort[0].trades.sha256===c.trades.sha256})
        continue
      }
      const key=code+'/'+c.frame, from=/^\d+$/.test(c.frame)?spec.minuteWindowStart:spec.verificationStart
      const native=bars(messagesFromCSV(logs),'OG6',c,from,spec.through)
      assert.deepEqual([native.length,native[0].time,native.at(-1).time],[c.rows,c.first,c.last])
      const h=hostSpec.captures.find(x=>x.symbol===c.symbol&&x.timeframe===c.frame&&x.source==='channels')
      const csv=hostArchive[h.csv_sha256]
      assert.equal(sha(csv),h.csv_sha256)
      const all=bars(messagesFromCSV(csv),'PC6',c,from,spec.through)
      assert.deepEqual([all.length,all[0].time,all.at(-1).time],[h.rows,h.first,h.last])
      cases[key]=measure(c,native,new Map(all.map(b=>[b.time,b])),prices.charts[key].bars,old.cases[key],now.cases[key],trades,spec)
    }
  }
  assert.deepEqual(Object.keys(captured).sort(),[...seen].sort())
  for(const shot of [old,now])assert.deepEqual(Object.keys(shot.cases).sort(),Object.keys(cases).sort())
  const totals={nativeBars:0,comparable:0,beforeDifferences:0,differences:0,trades:0,tradeBarsBefore:0,tradeBarsAfter:0}
  for(const c of Object.values(cases)){
    totals.nativeBars+=c.nativeBars
    totals.comparable+=c.outputs.compared
    totals.beforeDifferences+=c.outputs.beforeDifferences
    totals.differences+=c.outputs.differences
    totals.trades+=c.ledgerRows
    totals.tradeBarsBefore+=c.tradeBars.beforeDifferences
    totals.tradeBarsAfter+=c.tradeBars.differences
  }
  return {fixture,hostFixture,before,after,source:spec.source,prices:spec.prices,inputs:spec.siteInputs,
    verificationStart:spec.verificationStart,through:spec.through,...now.build,previous_runtime_sha256:old.build.runtime_sha256,
    exports:spec.captures.length*2,repeats,cases,totals}
}
export function verifiedOcaFills(report,read,hash,rendererHash){
  if(!report||hash&&report.runtime_sha256!==hash||rendererHash&&report.renderer_sha256!==rendererHash)return
  try{
    const result=ocaFillsReport(read)
    if(equal(report,result)&&result.repeats.every(r=>r.logs&&r.trades)&&result.totals.comparable>0&&
      result.totals.trades>0&&!result.totals.differences&&!result.totals.tradeBarsAfter)return result
  }catch{return}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const packaged=new URL('../testdata/',import.meta.url)
  const dir=existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url)
  const report=ocaFillsReport(name=>readFileSync(new URL(name,dir)))
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n')
  console.log(report.totals)
}
