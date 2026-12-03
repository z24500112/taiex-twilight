import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {isDeepStrictEqual as equal} from 'node:util'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'
import {cover, day} from './pine-adjusted-weeks.mjs'
import {localTradeTime, tradeLedger} from './pine-trade-ledger.mjs'
import {siteTrade} from './pine-oca-fills.mjs'

const fixture = {file:'pine-tv-taiwan-cross-market-fills-20261203.json',sha256:'739bd0294f4a80892bcd3c62e4f1abbd67ecb1d261b22069ec1605016ea2f4a7'}
const workspace = {file:'pine-site-taiwan-cross-market-fills-20261203-workspace.json.gz',sha256:'6e155e6beb0a0ad6dd76c46d0014748415152c7b0ef37ea638d9affd63e4c8fa'}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const packaged = new URL('../testdata/',import.meta.url)
const inputDirectory = existsSync(new URL(fixture.file,packaged)) ? packaged : new URL('../../testdata/',import.meta.url)
const read = file => readFileSync(new URL(file,inputDirectory))
function checked(ref) {
  const raw = read(ref.file)
  assert.equal(sha(raw),ref.sha256,ref.file)
  return raw
}
const json = ref => JSON.parse(ref.file.endsWith('.gz') ? gunzipSync(checked(ref)) : checked(ref))
const spec = json(fixture), site = json(workspace), archive = json(spec.exports)
assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.timezone,spec.session,spec.chartAdjustment],
  [6,'2021-01-01','2026-12-02','Asia/Taipei','regular','dividend adjustment off'])
assert.deepEqual([site.fixture_sha256,site.inputs,site.verificationStart,site.through],
  [fixture.sha256,spec.siteInputs,spec.verificationStart,spec.through])
checked(spec.siteInputs)
for (const ref of Object.values(spec.sources)) {
  assert.equal(sha(checked(ref).toString().replaceAll('\r\n','\n').trimEnd()),ref.priorEditorSha256)
}
const priceRef = json(spec.preciseHosts), priceCsv = json(priceRef.exports)
for (const key of ['verificationStart','through','timezone','session','chartAdjustment']) assert.equal(priceRef[key],spec[key])
const scope = bar => day(bar[0]) < spec.verificationStart ? 'before2021' :
  day(bar[0]) > spec.through ? 'afterAnalysisDate' : day(bar[1]) > spec.through ? 'closesAfterAnalysisDate' : null
const vector = s => s.split(',').map(v => {
  if (v === 'NaN') return null
  assert.ok(v.trim() && Number.isFinite(Number(v)),v)
  return Number(v)
})
const timeOf = s => Number(s.split('|')[1].split(',')[0])
const body = line => vector(line.split('|')[1])
const starts = (lines,tag) => lines.filter(s => s.startsWith(tag+'|'))
function csv(ref,store = archive) {
  const text = store[ref.sha256]
  assert.equal(sha(text),ref.sha256,ref.name)
  return text
}
function logs(ref) {
  const rows = messagesFromCSV(csv(ref))
  assert.equal(rows.length,ref.records)
  return rows
}
function priorLogs(c) {
  const bytes = gunzipSync(read(c.file))
  assert.equal(sha(bytes),c.csv_sha256,c.file)
  return messagesFromCSV(bytes.toString())
}
function variantsByTime(lines,tag) {
  const index = new Map()
  for (const line of starts(lines,tag)) {
    const key = timeOf(line)
    assert.ok(Number.isSafeInteger(key))
    if (!index.has(key)) index.set(key,new Set())
    index.get(key).add(line)
  }
  return index
}
function indexRows(lines,tag) {
  return new Map([...variantsByTime(lines,tag)].map(([time,variants]) =>
    [time,variants.size===1 ? variants.values().next().value : null]))
}
function table(rows) {
  const index = new Map(rows.map((row,i) => [row[0],i]))
  assert.ok(index.size === rows.length && rows.every((r,i) => !i || r[0] > rows[i-1][0]))
  return {rows, at: t => rows[index.get(t)], previous: t => rows[index.get(t)-1]}
}
const hourlyPeer = 'TWSE_DLY:00662', monthlyPeer = 'TPEX:6488'
const siteSources = new Map(Object.entries(site.prices).map(([key,rows]) => [key,table(rows)]))
const nativeSources = new Map()
for (const c of priceRef.captures.filter(c => c.source === 'channels')) {
  const data = messagesFromCSV(csv({sha256:c.csv_sha256},priceCsv))
  const rows = data.map(line => {
    const [tag,ticker,tf,prices,state] = line.split('|')
    assert.deepEqual([tag,ticker,tf],['PC6',c.symbol,c.timeframe])
    return [...vector(prices),state === 'true' ? null : 'forming']
  })
  const id = c.symbol+'/'+c.timeframe
  if (nativeSources.has(id)) assert.deepEqual(rows,nativeSources.get(id).rows)
  else nativeSources.set(id,table(rows))
}
for (const [key,symbol,tag] of [['halts',hourlyPeer,'TWHP'],['warmup',monthlyPeer,'TWM6']]) {
  const ref = json(spec.sources[key].nativeManifest)
  for (const c of ref.captures.filter(c => c.symbol === symbol && c.version === 6 && siteSources.has(symbol+'/'+c.timeframe))) {
    const captured = priorLogs(c)
    const rows = starts(captured,tag).map(body)
    assert.ok(rows.every(b => b.length === 7))
    nativeSources.set(symbol+'/'+c.timeframe,table(rows))
  }
}
function marketReason(native,local) {
  if (!native) return 'missingIndependentNativeBar'
  if (!local) return 'missingSiteBar'
  if (native[7] || local[7]) return 'unconfirmedOrMissingInput'
  if (!equal(native.slice(0,7),local.slice(0,7))) return 'differentHostInputs'
  return null
}
function checkHost(printed,precise,local,decimals) {
  const why = scope(printed) || marketReason(precise,local)
  if (why) return why
  return printed.some((x,i) => {
    const y = precise[i]
    if (i<2 || x===null || y===null) return x!==y
    return Math.abs(x-y) > 0.5 * 10**-decimals + Number.EPSILON * Math.abs(y)
  }) ? 'changedBetweenNativeCaptures' : null
}
function lowerBound(rows,t) {
  let lo=0,hi=rows.length
  while (lo<hi) {
    const mid=(lo+hi)>>>1
    if (rows[mid][0]<t) lo=mid+1
    else hi=mid
  }
  return lo
}
// Locate the source window from the host clock alone. The result under
// test, including a gaps_on na, must never determine its own eligibility.
function sourceReason(id,start,end,fields) {
  const native = nativeSources.get(id)?.rows, local = siteSources.get(id)?.rows
  if (!native?.length || !local?.length) return 'missingSourceSeries'
  function window(rows) {
    const left = lowerBound(rows,start+1)-1-3, right = lowerBound(rows,end)
    if (left<0 || !right || rows.at(-1)[1]<end || day(rows[left][0])<spec.verificationStart) return null
    return rows.slice(left,right)
  }
  const n = window(native), s = window(local)
  if (!n || !s) return 'sourceHistoryOrEndUnavailable'
  if (n.length!==s.length) return 'differentSourceSchedule'
  for (let i=0;i<n.length;i++) {
    if (scope(n[i]) || scope(s[i]) || n[i][7] || s[i][7]) return 'sourceUnconfirmedOrOutsideWindow'
    if (n[i][0]!==s[i][0] || n[i][1]!==s[i][1]) return 'differentSourceSchedule'
    if (fields.some(f => n[i][f]===null || n[i][f]!==s[i][f])) return 'differentSourcePrices'
  }
  return null
}
function result() {return {compared:0,differences:0,ranges:{}}}
function observe(group,time,prev,reason,expected,actual) {
  if (reason) {cover(group.ranges,reason,time,prev); return}
  group.compared++
  const match = equal(expected,actual)
  cover(group.ranges,match?'matched':'difference',time,prev)
  if (!match) {
    group.differences++
    group.firstDifference ??= {time,expected,actual:actual??null}
  }
}
const tags={halts:'TWHP',warmup:'TWM6',strategy:'TWTS'}
function repeatEvidence(first,repeat) {
  const report = {}
  for (const [key,tag] of Object.entries(tags)) {
    const left=variantsByTime(logs(first.logs[key]),tag), right=variantsByTime(logs(repeat.logs[key]),tag)
    const counts={}, changes=[]
    for (const t of new Set([...left.keys(),...right.keys()])) {
      const a=[...(left.get(t)??[])], b=[...(right.get(t)??[])]
      const window=scope(body(a[0]??b[0]))??'inPeriod'
      const c=counts[window]??={same:0,changed:0,initialOnly:0,repeatOnly:0}
      const same=a.length===1 && b.length===1 && a[0]===b[0]
      c[!a.length?'repeatOnly':!b.length?'initialOnly':same?'same':'changed']++
      if (a.length && b.length && !same) {
        const initial=a.map(s=>s.split('|')), repeated=b.map(s=>s.split('|'))
        const hosts=new Set([...initial,...repeated].map(parts=>parts[1]))
        const fields=[]
        for (const [group,part] of initial[0].slice(2).entries()) {
          for (const index of part.split(',').keys()) {
            const values=rows=>[...new Set(rows.map(parts=>parts[group+2].split(',')[index]))]
            const before=values(initial), after=values(repeated)
            if (new Set([...before,...after]).size>1) fields.push({group,index,first:before,repeat:after})
          }
        }
        changes.push({date:day(t),time:t,initialVariants:a.length,repeatVariants:b.length,hostUnchanged:hosts.size===1,fields})
      }
    }
    report[key]={initialRecords:first.logs[key].records,repeatRecords:repeat.logs[key].records,
      identicalBytes:first.logs[key].sha256===repeat.logs[key].sha256,uniqueBarOutputs:counts,changes}
  }
  report.ledgerIdentical=first.trades.sha256===repeat.trades.sha256
  return report
}
function requests(c,captures,other,record,precise,local) {
  const out={}
  for (const [key,tag] of [['halts','TWHP'],['warmup','TWM6']]) {
    const n=indexRows(captures[key],tag), s=indexRows(record[key].logs,tag)
    const repeat=other && indexRows(logs(other.logs[key]),tag)
    const remoteLower=indexRows(captures[key],'TWHL'), siteLower=indexRows(record[key].logs,'TWHL')
    const repeatedLower=other && key==='halts' && indexRows(logs(other.logs.halts),'TWHL')
    let previous
    for (const [t,line] of n) {
      const main=precise.at(t), stock=local.at(t), prior=precise.previous(t), sitePrior=local.previous(t)
      let reason=!line || repeat?.has(t) && repeat.get(t)!==line ? 'conflictingNativeRuns' :
        checkHost(body(line),main,stock,key==='warmup'?6:10)
      const host=main??(line&&body(line))
      const i=lowerBound(local.rows,t), last=local.rows.length-1
      const sampled=key==='warmup' ? i>=last-328 && i<=last-317 : i>=last-1599
      if (!reason && !sampled) reason='differentLastBarSamplingWindow'
      const priorReason=!prior || !sitePrior || prior[0]!==sitePrior[0] || prior[1]!==sitePrior[1] ? 'differentPreviousHostClock' : null
      const values=line?.split('|'), actual=s.get(t)?.split('|')
      for (const [symbol,tf] of key==='warmup'?[['TWSE_DLY:2330','1M'],[monthlyPeer,'1M']]:
        [[hourlyPeer,'1D'],[hourlyPeer,'1W'],[hourlyPeer,'1M']]) {
        const prefix=key+'/'+symbol+'/'+tf, src=symbol+'/'+tf
        const why=reason||priorReason||sourceReason(src,prior[0],host[1],key==='warmup'?[2,5]:[5])
        const selection=out[prefix]??={coverage:{},gapsAndLookahead:{}}
        cover(selection.coverage,why||'comparable',t,previous)
        const nth=key==='warmup' ? Number(symbol===monthlyPeer) : ['1D','1W','1M'].indexOf(tf)
        const group=(fields,slot) => {
          if (!fields) return undefined
          if (key==='warmup') return fields[2+4*nth+slot]
          return fields[2].split(',').slice((nth*4+slot)*4,(nth*4+slot+1)*4).join(',')
        }
        const modes=key==='warmup'?['off/on','on/on','off/off','on/off']:['on/on','on/off','off/on','off/off']
        for (const [j,mode] of modes.entries()) {
          const measure=selection.gapsAndLookahead[mode]??={compared:0,differences:0,allMissing:0,firstValid:[]}
          if (why) continue
          measure.compared++
          const expected=group(values,j), observed=group(actual,j)
          const cells=expected.split(',')
          assert.equal(cells.length,key==='warmup'?6:4)
          if(cells.every(v=>v==='NaN')) measure.allMissing++
          for (const [field,value] of cells.entries()) {
            if(value!=='NaN') measure.firstValid[field]??=t
          }
          if (expected!==observed) {
            measure.differences++
            measure.firstDifference??={time:t,expected,actual:observed??null}
            cover(measure.differentDates??={},'differences',t,previous)
          }
        }
      }
      if (key==='halts' && remoteLower.has(t)) {
        const invalid=Number(c.frame)>0 && Number(c.frame)<60
        const why=reason || (!remoteLower.get(t) || repeatedLower?.has(t) && repeatedLower.get(t)!==remoteLower.get(t) ? 'conflictingNativeRuns':null) ||
          (!invalid && sourceReason(hourlyPeer+'/60',t,host[1],[2,3,4,5,6]))
        observe(out[invalid?'invalidLowerTimeframe':'lowerArrays']??=result(),t,previous,why,remoteLower.get(t),siteLower.get(t))
      }
      previous=t
    }
  }
  return out
}
const fields=['side','entryDate','entryId','entryPrice','exitDate','exitId','exitPrice','qty','pnl','commission','maxRunup','maxDrawdown']
function strategy(c,native,repeat,record,precise,local) {
  const reference=indexRows(native.strategy,'TWTS'), actual=indexRows(record.strategy.logs,'TWTS')
  const second=repeat && indexRows(logs(repeat.logs.strategy),'TWTS')
  const tick=Number(starts(native.halts,'TWHMETA')[0].split('|')[6])
  const tickReason=tick!==site.markets[c.symbol].mintick?'differentPriceGrid':null
  const resolution=/^\d+$/.test(c.frame)?'minute':'day'
  const nativeTrades=tradeLedger(csv(c.trades),'TWD',resolution)
  const siteTrades=record.strategy.trades.map(row=>siteTrade(row,resolution))
  assert.equal(nativeTrades.length,c.trades.entries)
  const timeline=[...new Set([...reference.keys(),...actual.keys(),...precise.rows.map(r=>r[0]),...local.rows.map(r=>r[0])])].sort((a,b)=>a-b)
  const first=Math.min(...reference.keys(),...actual.keys()), out={states:result(),priceGrid:result(),closedTrades:result(),matchedClosedTradeCount:0}
  const tradesByDate = list => {
    const map=new Map()
    for (const trade of list.filter(t=>t.exitDate)) {
      const group=map.get(trade.exitDate)??[]
      group.push(fields.map(f=>trade[f]===0 ? 0 : trade[f]))
      map.set(trade.exitDate,group)
    }
    return map
  }
  const [book,siteBook]=[nativeTrades,siteTrades].map(tradesByDate)
  const ledgerDates = new Set([...book.keys(),...siteBook.keys()])
  const repeatedTradesDiffer=repeat && repeat.trades.sha256!==c.trades.sha256
  let blocked, previousOutput, previousTrade
  for (const t of timeline) {
    if (t<first) continue
    const n=reference.get(t), s=actual.get(t), preciseBar=precise.at(t), localBar=local.at(t)
    const reason=n ? checkHost(body(n),preciseBar,localBar,10) :
      (preciseBar && scope(preciseBar)) || marketReason(preciseBar,localBar)
    blocked ??= reason
    const conflicting=reference.has(t) && (!n || second?.has(t) && second.get(t)!==n) ? 'conflictingNativeRuns' : null
    blocked ??= conflicting
    if (reference.has(t) || actual.has(t)) {
      const nv=n?.split('|')[2].split(','), sv=s?.split('|')[2].split(',')
      const noNative=!reference.has(t)?'missingNativeStrategyBar':null
      blocked ??= noNative
      observe(out.priceGrid,t,previousOutput,reason||noNative||conflicting,nv?.slice(1,4),sv?.slice(1,4))
      observe(out.states,t,previousOutput,reason||noNative||blocked||tickReason,nv,sv)
      previousOutput=t
    }
    const date=localTradeTime(t,resolution)
    if (ledgerDates.delete(date)) {
      const why=blocked||tickReason||(repeatedTradesDiffer?'conflictingNativeLedgers':null)
      const expected=book.get(date)??[], observed=siteBook.get(date)??[]
      observe(out.closedTrades,t,previousTrade,why,expected,observed)
      if (!why && equal(expected,observed)) out.matchedClosedTradeCount+=expected.length
      previousTrade=t
    }
  }
  out.unresolvedExitDates=[...ledgerDates]
  out.nativeOpenTrades=nativeTrades.filter(t=>!t.exitDate).length
  out.siteOpenTrades=siteTrades.filter(t=>!t.exitDate).length
  return out
}
const cases={},repeats={}
const captureIds=new Set(),exportIds=new Set()
for (const c of spec.captures) {
  const id=[c.symbol,c.frame,c.repeat].join('/')
  assert.ok(!captureIds.has(id),id)
  captureIds.add(id)
  for (const ref of [...Object.values(c.logs),c.trades]) {
    assert.ok(!exportIds.has(ref.name),ref.name)
    exportIds.add(ref.name)
    csv(ref)
  }
}
assert.equal(exportIds.size,80)
assert.deepEqual(Object.keys(archive).sort(),[...new Set(spec.captures.flatMap(c=>[...Object.values(c.logs),c.trades].map(ref=>ref.sha256)))].sort())
for (const c of spec.captures.filter(c=>!c.repeat)) {
  const id=c.symbol+'/'+c.frame, shot=site.cases[id], precise=nativeSources.get(id), local=siteSources.get(id)
  const repeat=spec.captures.find(x=>x.repeat && x.symbol===c.symbol && x.frame===c.frame)
  if (repeat) repeats[id]=repeatEvidence(c,repeat)
  const native=Object.fromEntries(Object.keys(tags).map(k=>[k,logs(c.logs[k])]))
  for (const [key,tag] of [['halts','TWHMETA'],['warmup','TWMMETA6'],['strategy','TWTSMETA']]){
    const metadata=starts(native[key],tag)
    if(key!=='strategy') assert.ok(metadata.length,id)
    for(const line of metadata) assert.deepEqual(line.split('|').slice(1,6),[c.symbol,c.frame,spec.timezone,spec.session,spec.currency])
  }
  const ranges={}
  for (const [key,tag] of Object.entries(tags)) {
    const seen=new Map()
    for (const line of starts(native[key],tag)) {
      const b=body(line), window=scope(b)??'inPeriod'
      seen.set(b[0],window)
    }
    const windows={}
    let prior
    for (const [t,window] of [...seen].sort(([a],[b])=>a-b)) {cover(windows,window,t,prior);prior=t}
    ranges[key]=windows
  }
  cases[id]={siteFirst:local.rows[0]?.[0],siteLast:local.rows.at(-1)?.[0],nativeWindows:ranges,
    requests:requests(c,native,repeat,shot,precise,local),strategy:strategy(c,native,repeat,shot,precise,local)}
}
assert.equal(Object.keys(cases).length,18)
assert.deepEqual(Object.keys(cases).sort(),Object.keys(site.cases).sort())
const totals={}
for(const chart of Object.values(cases)){
  const measures=[...Object.entries(chart.requests).flatMap(([k,v])=>v.gapsAndLookahead ?
      Object.values(v.gapsAndLookahead).map(m=>[k.split('/')[0],m]):[[k,v]]),
    ...['priceGrid','states','closedTrades'].map(k=>[k,chart.strategy[k]])]
  for(const [kind,m] of measures){
    const total=totals[kind]??={compared:0,differences:0}
    total.compared+=m.compared; total.differences+=m.differences
  }
}
const report={fixture,workspace,...site.build,from:spec.verificationStart,through:spec.through,timezone:spec.timezone,
  captures:exportIds.size,chartRuns:Object.values(site.cases).reduce((n,v)=>n+Object.keys(v).length,0),totals,
  matchedClosedTrades:Object.values(cases).reduce((n,v)=>n+v.strategy.matchedClosedTradeCount,0),repeats,cases}
const serialized=JSON.stringify(report,null,2)+'\n'
const destination=new URL('../reports/pine-taiwan-cross-market-fills.json',inputDirectory)
if(process.argv.includes('--write')) writeFileSync(destination,serialized)
else assert.equal(sha(readFileSync(destination)),sha(serialized),'stock page versus native report')
console.log(JSON.stringify(totals))
assert.ok(Object.values(totals).every(m=>m.differences===0),'A comparable output differs; inspect the dated report.')
