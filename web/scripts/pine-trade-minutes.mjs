import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {pathToFileURL} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {cover,day} from './pine-adjusted-weeks.mjs'
import {replayClosedFeed} from './pine-closed-windows.mjs'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const stem='pine-tv-taiwan-trade-minutes-20261203'
const references={
  native:[stem+'.json','7c7840356ec3f41e6f756c9600b897087385d72c81fda48fd77d1cfb5cbd9cfd'],
  depth:['pine-tv-taiwan-minute-request-depth-20261203.json','701fa4b484e5e72b069ad1113b76640e44438275b7994d043dfeedf299fd5829'],
  closed:['pine-tv-taiwan-closed-windows-20261203.json','baed461cb1a248c1d921a34317bbd6790b84a67691abf567b45617e9cf49a8ae'],
  before:['pine-site-taiwan-trade-minutes-20261203-workspace-before.json.gz','b9939d354cec8a22baa72f07354a42c1ca761ecc4417921732cff92836d0c605'],
  workspace:['pine-site-taiwan-trade-minutes-20261203-workspace.json.gz','d7646978ee09184e10109f465c8b08fddfdd9754b715bccef101e862e90585d7'],
  closedWorkspace:['pine-site-taiwan-trade-minutes-20261203-closed-workspace.json.gz','4883d7c0d4f1bd13f8521ae74104211e06c47c1e0dee7dfca4759e3eb3deb7d3'],
}
const codes=['2330','3321'],frames=['1D','1W','1M','1','5','10','15','30','60']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const fnv=bytes=>[...bytes].reduce((h,b)=>Math.imul(h^b,16777619)>>>0,2166136261).toString(16)
const numeric=text=>text.split(',').map(x=>{
  if(x==='NaN')return null
  assert.ok(x!=='' && Number.isFinite(Number(x)))
  return Number(x)
})
const byTime=rows=>new Map(rows.map(row=>[row[0],row]))

function groups(lines,symbol,frame){
  const results=new Map()
  let current
  for(const line of lines){
    const parts=line.split('|')
    assert.equal(parts.length,9)
    const [tag,stock,period,host,state,child,size,offset,list]=parts
    assert.deepEqual([tag,stock,period],['TM6',symbol,frame])
    assert.ok(codes.includes(child))
    const open=Number(host.split(',',1)[0])
    if(!current || open!==current.bar[0]){
      assert.ok(!current || open>current.bar[0],symbol+'/'+frame+' host sequence')
      const [previous,previousEnd,last,confirmed]=state.split(',')
      current={host,state,bar:numeric(host),previous:numeric(previous+','+previousEnd),last:Number(last),
        confirmed:confirmed==='true',children:{}}
      assert.ok(current.bar.length===7 && ['false','true'].includes(confirmed))
      results.set(open,current)
    }
    assert.equal(current.host,host)
    assert.equal(current.state,state)
    const group=current.children[child]??={size:Number(size),bars:[],text:[]}
    assert.equal(Number(size),group.size)
    assert.equal(Number(offset),group.bars.length)
    const chunk=list?list.split(';'):[]
    assert.equal(chunk.length,Math.min(32,group.size-Number(offset)))
    for(const item of chunk){
      const bar=numeric(item)
      assert.equal(bar.length,7)
      assert.ok(bar[0]>=open && bar[1]<=current.bar[1] && bar[0]<bar[1] && (!group.bars.length||bar[0]>group.bars.at(-1)[0]))
      group.bars.push(bar)
      group.text.push(item)
    }
  }
  for(const row of results.values())for(const child of codes)assert.equal(row.children[child].bars.length,row.children[child].size)
  return results
}

function lower(rows,time){
  let left=0,right=rows.length
  while(left<right){
    const mid=(left+right)>>>1
    if(rows[mid][0]<time)left=mid+1
    else right=mid
  }
  return left
}
const within=(rows,open,end)=>rows.slice(lower(rows,open),lower(rows,end))

function minuteInputs(raw,spec,site,reference){
  const opens=raw.calendar.filter(r=>r.market==='twse' && r.is_open && r.date>=day(reference.earliest) && r.date<=spec.through)
  const schedule=opens.flatMap(r=>{
    const open=Date.parse(r.date+'T09:00:00+08:00')
    return Array.from({length:265},(_,i)=>[open+i*60000])
  }).sort((a,b)=>a[0]-b[0])
  const officialDays=new Set(raw.official_minute_days.map(r=>r.symbol+'/'+r.date))
  return Object.fromEntries(codes.map(code=>{
    const rows=[...raw.official_minutes,...raw.sampled_minutes.filter(r=>!officialDays.has(r.symbol+'/'+r.date))]
    const observed=new Set(),silent=[]
    for(const r of rows){
      if(r.symbol!==code || r.session!=='regular' || r.minute.slice(11,16)>='13:25' || r.missing || r.volume==null)continue
      const open=Date.parse(r.minute)
      observed.add(open)
      if(!officialDays.has(code+'/'+r.date) && r.volume===0 && r.high===r.low && r.open===r.low && r.close===r.low)silent.push(open)
    }
    const local=site.charts[code+'/1'].bars
    const native=reference[code+'/1']
    return [code,{schedule,observed,silent,local,native,
      unknown:schedule.filter(([open])=>!observed.has(open))}]
  }))
}

function compareChart(code,frame,rows,site,sources,spec,totals){
  const chart=site.charts[code+'/'+frame], symbol='TWSE_DLY:'+code
  const output=groups(chart.logs,symbol,frame), prices=chart.bars
  const first=Math.max(0,prices.length-spec.calcBarsCount)
  const evaluated=prices.slice(first).filter(b=>day(b[0])>=spec.verificationStart &&
    day(b[0])<=spec.through && day(b[1])>=spec.minuteWindowStart)
  assert.deepEqual([...output.keys()],evaluated.map(b=>b[0]),symbol+'/'+frame+' declared chart window')
  const checks={}, hostCoverage={}, samples=[]
  let preceding, comHosts=0
  for(const native of rows.values()){
    const [open,end]=native.bar, i=lower(prices,open), bar=prices[i], actual=output.get(open)
    const why=bar?.[0]!==open?'siteBarUnavailable':i<first?'beforeSiteDeclaration':
      !native.confirmed||day(end)>spec.through||bar[7]==='forming'?'unconfirmedHost':
      bar[7]==='missing'||!same(bar.slice(0,7),native.bar)?'differentHostValues':
      prices.at(-1)[0]!==native.last?'differentChartEnd':
      i===first||native.previous.includes(null)||!same(prices[i-1]?.slice(0,2),native.previous)?'previousHostUnavailable':'comparable'
    cover(hostCoverage,why,open,preceding)
    if(why==='comparable'){
      comHosts++
      for(const child of codes){
        const src=sources[child], wanted=native.children[child], check=checks[child]??={coverage:{},compared:0,empty:0,minutes:0,differences:0}
        let reason='comparable'
        if(open<src.native[0][0])reason='beforeIndependentNativeMinutes'
        else if(within(src.unknown,open,end).length)reason='siteMinutesNotObserved'
        else {
          const independent=within(src.native,open,end), local=within(src.local,open,end)
          if(!same(independent,wanted.bars))reason='nativeRequestedFeedDiffersFromMinuteChart'
          else if(local.some(b=>b[7]!==null)||!same(independent,local.map(b=>b.slice(0,7))))reason='differentSourceMinutes'
        }
        cover(check.coverage,reason,open,preceding)
        if(reason!=='comparable')continue
        check.compared++
        check.minutes+=wanted.size
        if(!wanted.size)check.empty++
        if(!actual || actual.host!==native.host || actual.state!==native.state || !same(actual.children[child].text,wanted.text)){
          check.differences++
          if(samples.length<3)samples.push({open,child,wanted:wanted.text.slice(0,2),got:actual?.children[child].text.slice(0,2),
            expectedState:native.state,siteState:actual?.state})
        }
      }
    }
    preceding=open
  }
  for(const check of Object.values(checks))for(const field of ['compared','empty','minutes','differences'])totals[field]+=check[field]
  return {symbol,frame,nativeBars:rows.size,siteLogs:output.size,nativeEnd:[...rows.keys()].at(-1),siteEnd:prices.at(-1)[0],
    comparableHosts:comHosts,hostCoverage,checks,samples}
}

function compareDepth(spec,files,site,reference){
  const result=[], allSame={}
  for(const [key,source] of Object.entries(spec.sources)){
    assert.equal(sha(source.text),source.sha256)
    assert.equal(fnv(Buffer.from(source.text)),source.editorFNV)
    for(const tf of ['1D','1']){
      const exports=spec.captures.filter(c=>c.case===key&&c.timeframe===tf)
      assert.ok(exports.length)
      for(const c of exports)assert.equal(sha(files[c.csv_sha256]),c.csv_sha256)
      if(exports.length>1)allSame[tf]=exports.every(c=>c.csv_sha256===exports[0].csv_sha256)
      const native=messagesFromCSV(files[exports[0].csv_sha256]), logs=site.depth.cases[key+'/'+tf]
      const host=site.charts['2330/'+tf].bars, independent=reference['2330/'+tf]
      const history=independent.slice(-17), local=host.slice(-17)
      assert.equal(native.length,exports[0].rows)
      const values=new Map(logs.map(line=>[Number(line.split('|')[4].split(',')[0]),line]))
      assert.equal(values.size,logs.length)
      const sameWindow=same(history.map(row=>row.slice(0,2)),local.map(row=>row.slice(0,2)))
      const matched=byTime(local.filter((b,i)=>b[7]===null&&same(b.slice(0,7),history[i])))
      let compared=0,differences=0,missing=0
      const excluded=[]
      for(const line of native){
        const [tag,caseID,symbol,frame,bar,state,requested]=line.split('|')
        assert.deepEqual([tag,caseID,symbol,frame],['TD6',key,spec.chartSymbol,tf])
        const b=numeric(bar)
        assert.ok(day(b[0])>=spec.verificationStart && day(b[1])<=spec.through)
        assert.equal(Number(state.split(',')[0]),independent.at(-1)[0])
        const source=requested?numeric(requested):[]
        if(!sameWindow || !matched.has(b[0]) || source.length && !matched.has(source[0])){
          excluded.push(b[0]);continue
        }
        compared++
        if(!requested)missing++
        if(line!==values.get(b[0]))differences++
      }
      result.push({key,timeframe:tf,nativeBars:native.length,siteBars:logs.length,compared,missing,differences,excluded,
        extraSiteBars:logs.filter(line=>!native.some(n=>n.split('|')[4].split(',')[0]===line.split('|')[4].split(',')[0])).length})
    }
  }
  return {cases:result,repeatIdentical:allSame}
}

export function tradeMinutesReport(read){
  function bytes(file,hash){
    const b=read(file,hash)
    assert.ok(b,file)
    assert.equal(sha(b),hash,file)
    return b
  }
  const load=(file,hash)=>JSON.parse(file.endsWith('.gz')?gunzipSync(bytes(file,hash)):bytes(file,hash))
  const from=ref=>load(ref.file,ref.sha256)
  const spec=load(...references.native), depth=load(...references.depth), closed=load(...references.closed)
  const before=load(...references.before), site=load(...references.workspace), legacy=load(...references.closedWorkspace)
  assert.deepEqual(legacy.build,site.build)
  assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.marketState,spec.barReplay,spec.calcBarsCount,spec.sourceCalcBarsCount],
    [6,'2021-01-01','2026-12-02','closed',false,4500,20000])
  assert.equal(fnv(bytes(spec.source.file,spec.source.sha256)),spec.verifiedEditorFNV)
  for(const shot of [before,site]){
    assert.deepEqual([shot.fixture_sha256,shot.source,shot.inputs,shot.through,shot.verificationStart],
      [references.native[1],spec.source,spec.siteInputs,spec.through,spec.verificationStart])
  }
  assert.deepEqual(depth.siteInputs,spec.siteInputs)
  assert.equal(site.depth.fixture_sha256,references.depth[1])
  const raw=from(spec.siteInputs), archive=from(spec.exports), closedLogs=from(closed.exports)
  const native={},reference={}
  for(const code of codes){
    const sequence=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+code)
    assert.deepEqual(sequence.map(c=>c.timeframe),[...frames,'1D'])
    for(const c of sequence){
      const csv=archive[c.csv_sha256], key=code+'/'+c.timeframe
      assert.equal(sha(csv),c.csv_sha256)
      const messages=messagesFromCSV(csv), rows=groups(messages,c.symbol,c.timeframe)
      assert.deepEqual([messages.length,rows.size,[...rows.keys()][0],[...rows.keys()].at(-1)],[c.rows,c.hostBars,c.first,c.last])
      assert.ok([...rows.values()].every(r=>r.last===c.last && day(r.bar[0])>=spec.verificationStart && day(r.bar[0])<=spec.through))
      if(native[key])assert.equal(c.csv_sha256,sequence[0].csv_sha256)
      native[key]=rows
      assert.equal(site.charts[key].csv_sha256,c.csv_sha256)
    }
    for(const tf of ['1','1D']){
      const c=closed.captures.find(c=>c.symbol==='TWSE_DLY:'+code && c.timeframe===tf)
      const csv=closedLogs[c.csv_sha256]
      assert.equal(sha(csv),c.csv_sha256)
      reference[code+'/'+tf]=messagesFromCSV(csv).map(line=>numeric(line.split('|')[3]))
    }
  }
  reference.earliest=Math.min(...Object.values(native).map(m=>m.keys().next().value))
  const inputs=minuteInputs(raw,spec,site,reference),totals={compared:0,empty:0,minutes:0,differences:0}
  const cases=codes.flatMap(code=>frames.map(tf=>compareChart(code,tf,native[code+'/'+tf],site,inputs,spec,totals)))
  const sampled=inputs['3321'], prior=byTime(before.charts['3321/1'].bars), next=byTime(sampled.local)
  const disabled=sampled.silent.filter(t=>prior.has(t)&&!next.has(t))
  const lastDay='2026-12-02T', late=from=>Date.parse(lastDay+from+'+08:00')
  const quiet=raw.sampled_minutes.filter(r=>r.symbol==='3321'&&Date.parse(r.minute)>=late('13:18:00') && Date.parse(r.minute)<late('13:25:00'))
  const nativeLast=within(sampled.native,late('13:10:00'),late('13:25:00'))
  const localLast=within(sampled.local,late('13:10:00'),late('13:25:00'))
  return {references:Object.fromEntries(Object.entries(references).map(([k,[file,sha256]])=>[k,{file,sha256}])),...site.build,
    verificationStart:spec.verificationStart,through:spec.through,source:spec.source,inputs:spec.siteInputs,
    sampled:{before:prior.size,after:next.size,silent:sampled.silent.length,removed:disabled.length,
      unknownVolume:sampled.local.filter(b=>b[6]===null).length,
      quiet:quiet.map(r=>({minute:r.minute,volume:r.volume,lastTotal:r.last_total,observations:r.observations})),
      nativeLast,localLast,previousEnds:Object.fromEntries(frames.map(tf=>[tf,before.charts['3321/'+tf].bars.at(-1)[0]]))},
    totals,cases,depth:compareDepth(depth,from(depth.exports),site,reference),closed:replayClosedFeed(read,legacy)}
}

export function verifyTradeMinutes(report,read){
  try{
    if(report?.references?.native?.sha256!==references.native[1])return
    const measured=tradeMinutesReport(read)
    if(same(measured,report) && measured.totals.compared>0 && !measured.totals.differences &&
      !measured.closed.totals.differences && measured.depth.cases.every(c=>c.compared>0 && !c.differences && !c.extraSiteBars))return measured
  }catch{return}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const packed=new URL('../testdata/',import.meta.url)
  const dir=existsSync(packed)?packed:new URL('../../testdata/',import.meta.url)
  const report=tradeMinutesReport(file=>readFileSync(new URL(file,dir)))
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n')
  console.log(report.totals,report.closed.totals)
}
