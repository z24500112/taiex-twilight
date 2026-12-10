import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {components,cover,day,fixtureHash,nativeSources,ticker,weeklyWindows} from './pine-adjusted-weeks.mjs'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const fixture='pine-tv-taiwan-week-replay-20261203.json'
const hash='3da338ec919088278ada17d07481e15fcbdf648716fed52955634c52726512fd'
const workerFiles={
  before:['pine-site-taiwan-week-replay-20261203.json','e420f0c4c1072fb6703d25e03f9c9cebbbe20ddde663540ddc549fd00732f39c'],
  after:['pine-site-taiwan-week-replay-20261203-after.json','f054ad5ba39339e911d611803180a3c79285515fa772fb6f915fefa4acb3929f'],
}
const workspaceProof={file:'pine-site-taiwan-week-replay-20261203-workspace.json',sha256:'37a05605e5633e83d053f66d46ad88a7c607794a7ea79f1b9c6d5f2dfe79f909'}
const history={...workerFiles,view:workspaceProof,
  plots:['pine-site-taiwan-adjusted-weeks-20261203-after.json.gz','6a31c4d45628fc911e8363252acb4a116024dfe129466b23c7bb6f2cdab907e2']}
// The current build repeats the replay on its own stock page capture and
// worker run. The run before the fix stays the 2026-12-03 one, verified with
// that capture by the history report.
export const currentReplayFiles={before:workerFiles.before,
  after:['pine-site-taiwan-week-replay-20261208-after.json','b87cdb5e4ef3a64cfd281d70a233787af1e33741744e8d8271f7bade8d91e288'],
  view:{file:'pine-site-taiwan-week-replay-20261208-workspace.json',sha256:'f940d65b0bdb7e1f800aec206944bd1b907aa443215746e06c28adf66b32ff28'},
  plots:['pine-site-taiwan-adjusted-weeks-20261208-after.json.gz','df58d9ebc006507d66813645b06f130ce16b7ed342a693b01ae79594eba33b31']}
const digest=data=>createHash('sha256').update(data).digest('hex')
const editorHashes={
  values:'0985c019c71b745613d71724b748a3d234d7c104c519c2f48c1c528f698dc29f',
  bounds:'0641e7c663cf3af52f739d02e452d4ca6a3c78aeab446be44384f51d65a29a96',
}
// These two saved .pine files have a final file newline beyond the selection
// copied from TradingView's editor. Recover exactly the verified editor text.
export function replayEditorText(file,kind,spec){
  const source=String(file)
  assert.ok(source.endsWith('\n'))
  const text=source.slice(0,-1)
  const fnv=[...text].reduce((h,c)=>Math.imul(h^c.charCodeAt(0),16777619)>>>0,2166136261)
  assert.equal(fnv.toString(16),spec.editorFNV[kind])
  assert.equal(digest(text),editorHashes[kind])
  return text
}
const frames=['1D','1W','1M','1','5','10','15','30','60']
const targets=[
  {name:'tsmc',symbol:'TWSE:2330',group:7,bound:4,close:1},
  {name:'raw',symbol:ticker('none'),group:3,bound:2,close:5},
  {name:'adjusted',symbol:ticker('splits'),group:4,bound:3,close:5},
]

function bounds(line){
  const [tag,symbol,frame,host,...sources]=line.split('|')
  assert.equal(tag,'WB6')
  assert.equal(sources.length,5)
  const [open,close,last,confirmed]=host.split(',')
  assert.ok(['true','false'].includes(confirmed))
  const clocks=[open,close,last].map(Number)
  assert.ok(clocks.every(Number.isSafeInteger) && clocks[1]>clocks[0] && clocks[2]>=clocks[0])
  const windows=sources.map(s=>{
    if(s==='' || s==='NaN')return null
    const tuple=s.split(',').map(Number)
    assert.ok(tuple.length===3 && tuple.every(Number.isSafeInteger) && tuple[0]<=tuple[1] && tuple[2]>0)
    return tuple
  })
  return {symbol,frame,time:clocks[0],close:clocks[1],last:clocks[2],confirmed:confirmed==='true',sources,windows}
}

function nativeReplays(spec,archive){
  const values=new Map(),diagnostics=new Map()
  for(const [kind,parse,map] of [['values',components,values],['bounds',bounds,diagnostics]]){
    for(const stock of ['2330','3321']){
      const symbol='TWSE_DLY:'+stock,group=spec.captures.filter(c=>c.kind===kind && c.symbol===symbol)
      assert.deepEqual(group.map(c=>c.timeframe),[...frames,'1D'])
      assert.equal(group[0].csv_sha256,group.at(-1).csv_sha256)
      for(const c of group.slice(0,-1)){
        const csv=archive[c.csv_sha256]
        assert.equal(digest(csv),c.csv_sha256)
        const rows=messagesFromCSV(csv).map(parse)
        let previous=-Infinity
        for(const r of rows){
          const replay=JSON.parse(r.symbol.slice(1))
          assert.ok(r.symbol.startsWith('=') && replay.replay && replay.symbol===symbol && r.frame===c.timeframe)
          const time=kind==='values'?r.numbers[0][0]:r.time
          assert.ok(time>previous && day(time)>=spec.verificationStart && day(time)<=spec.through)
          if(kind==='values')assert.ok(day(r.numbers[0][1])<=spec.through)
          previous=time
        }
        assert.equal(rows.length,c.rows)
        assert.equal(kind==='values'?rows[0].numbers[0][0]:rows[0].time,c.first)
        assert.equal(previous,c.last)
        if(kind==='bounds'){
          assert.equal(rows.length,3)
          assert.equal(rows.at(-1).confirmed,false)
          assert.ok(rows.every(r=>r.last===c.last))
        }
        map.set(stock+'/'+c.timeframe,{c,rows})
      }
    }
  }
  assert.equal(Object.keys(archive).length,36)
  return {values,diagnostics}
}

function measureChart({id,c,rows,original,site,plots,nativeBounds,localBounds,beforeBounds,series,spec}){
  const hosts=new Map(site.bars.map(b=>[b[0],b]))
  const replayHosts=new Map(rows.map(r=>[r.numbers[0][0],r.numbers[0]]))
  const actual=new Map(site.logs.map(line=>{const row=components(line);return [row.numbers[0][0],row]}))
  const tsmcPlot=new Map(plots[0])
  const native=nativeBounds.at(-1),local=localBounds.at(-1)
  const sameEnd=native.last===local.last && native.close===local.close
  const openRange=v=>({open:v.time,close:v.close,confirmed:v.confirmed,sources:v.windows})
  const coverage={host:{},tsmc:{},raw:{},adjusted:{}},checks={}
  let previous=null,matched=0,priorOverlap=0,priorChanged=0,firstPriorChange
  for(const row of rows){
    const host=row.numbers[0],t=host[0],bar=hosts.get(t),siteRow=actual.get(t)
    const why=!bar?'siteUnavailable':bar[7]==='forming'?'unconfirmed':
      bar[7]==='missing'||!same(host,bar.slice(0,7))?'differentHostValues':'comparable'
    cover(coverage.host,why,t,previous)
    if(why==='comparable')matched++
    const earlier=original.get(t)
    if(earlier){
      priorOverlap++
      if(!same(earlier.groups,row.groups)){
        priorChanged++
        firstPriorChange??={time:t,groups:row.groups.flatMap((v,i)=>v===earlier.groups[i]?[]:[i])}
      }
    }
    for(const {name,group,bound,close} of targets){
      const expected=row.numbers[group],srcTime=expected[0],src=series[name]
      const index=src.byTime.get(srcTime),windowStart=src.native[index-19]?.[0]
      const nativeFirst=native.windows[bound]?.[0],siteFirst=local.windows[bound]?.[0]
      let reason=why
      if(reason==='comparable'){
        if(!sameEnd)reason='differentChartEnd'
        else if(index===undefined || nativeFirst===undefined || siteFirst===undefined)reason='sourceUnavailable'
        else if(src.windows.get(srcTime)!=='comparable')reason=src.windows.get(srcTime)
        else if(windowStart<nativeFirst || windowStart<siteFirst)reason='declarationWarmup'
        else if(!Number.isFinite(expected.at(-1)))reason='nativeValueMissing'
      }
      cover(coverage[name],reason,t,previous)
      if(reason!=='comparable')continue
      const values=siteRow?.numbers[group]??[]
      const check=checks[name]??={compared:0,differences:0}
      check.compared++
      const wanted=[srcTime,expected[close],expected.at(-1)]
      const received=[values[0],values[close],values.at(-1)]
      if(name==='tsmc'){wanted.push(expected.at(-1));received.push(tsmcPlot.get(t))}
      if(!same(wanted,received)){check.differences++;check.firstDifference??={time:t,expected:wanted,actual:received}}
    }
    previous=t
  }
  // A 4,500-bar one-minute declaration has no requested weeks on either engine.
  // Restrict comparisons to confirmed host bars also present in the value export.
  const strings={compared:0,beforeDifferences:0,afterDifferences:0}
  if(c.timeframe==='1' && sameEnd)for(const [i,n] of nativeBounds.entries()){
    const a=localBounds[i],b=beforeBounds[i],bar=hosts.get(n.time),nativeHost=replayHosts.get(n.time)
    if(!n.confirmed || !a.confirmed || n.time!==a.time || n.time!==b.time ||
      n.close!==a.close || !bar || bar[7] || !same(bar.slice(0,7),nativeHost))continue
    for(const pos of [2,3,4]){
      assert.equal(n.sources[pos],'')
      assert.equal(a.windows[pos],null)
      strings.compared++
      if(b.sources[pos]!==n.sources[pos])strings.beforeDifferences++
      if(a.sources[pos]!==n.sources[pos])strings.afterDifferences++
    }
  }
  return {id,nativeRows:rows.length,matchedHosts:matched,nativeEnd:openRange(native),siteEnd:openRange(local),sameEnd,
    priorExport:{shared:priorOverlap,changed:priorChanged,priorOnly:original.size-priorOverlap,replayOnly:rows.length-priorOverlap,firstChange:firstPriorChange},
    futureNativeSourceEnds:native.windows.flatMap((w,i)=>w && day(w[1])>spec.through?[i]:[]),coverage,checks,strings}
}

export function weekReplayReport(read,files=history){
  function bytes(file,sha){
    const data=read(file,sha)
    assert.ok(data,file);assert.equal(digest(data),sha,file)
    return data
  }
  const json=(file,sha)=>JSON.parse(file.endsWith('.gz')?gunzipSync(bytes(file,sha)):bytes(file,sha))
  const get=ref=>json(ref.file,ref.sha256)
  const spec=json(fixture,hash),prior=get(spec.parent)
  assert.equal(spec.parent.sha256,fixtureHash)
  assert.deepEqual([spec.verificationStart,spec.through,spec.replaySelectDate,spec.replaySelectTime],['2021-01-01','2026-11-24','2026-11-25','00:00'])
  assert.deepEqual(spec.sources.values,prior.source)
  for(const [kind,ref] of Object.entries(spec.sources))replayEditorText(bytes(ref.file,ref.sha256),kind,spec)
  for(const ref of [prior.siteInputs,prior.site.calendar])bytes(ref.file,ref.sha256)
  const {values,diagnostics}=nativeReplays(spec,get(spec.exports)),markets=nativeSources(values)
  const before=json(...files.before),after=json(...files.after)
  const view=get(files.view)
  const saved=get(after.workspace)
  const sameCapture=files===history
  assert.equal(saved.fixture_sha256,fixtureHash)
  assert.deepEqual(saved.inputs,prior.siteInputs)
  if(sameCapture){
    assert.deepEqual(before.workspace,after.workspace)
    assert.equal(before.runtime_sha256,saved.build.runtime_sha256)
  }
  for(const r of [before,after,view]){
    assert.equal(r.fixture_sha256,hash)
    assert.deepEqual(r.editor_sha256,editorHashes)
  }
  assert.equal(view.runtime_sha256,after.runtime_sha256)
  assert.equal(view.renderer_sha256,saved.build.renderer_sha256)
  assert.deepEqual(Object.keys(view.charts).sort(),[...values.keys()].sort())
  const plotCapture=json(...files.plots)
  assert.deepEqual(plotCapture.workspace,after.workspace)
  const priorNative=get(prior.exports),cases=[],totals={nativeBars:0,minuteBars:0,matchedMinuteHosts:0,minuteMeans:{tsmc:0,raw:0,adjusted:0},
    differences:0,strings:0,beforeStringDifferences:0,afterStringDifferences:0}
  const series={}
  for(const {name,symbol} of targets){
    const key=symbol+'|1W',native=markets[key]
    series[name]={native,byTime:new Map(native.map((bar,i)=>[bar[0],i])),windows:weeklyWindows(native,saved.sources[key],spec)}
  }
  for(const [id,{c,rows}] of values){
    const chart=saved.charts[id],plots=plotCapture.outputs[id].site.plots
    const logsDigest=digest(JSON.stringify(chart.logs)),plotsDigest=digest(JSON.stringify(plots))
    for(const entry of sameCapture?[after.charts[id],before.charts[id]]:[after.charts[id]]){
      assert.deepEqual([entry.rows,entry.logs_sha256,entry.plots_sha256],[chart.logs.length,logsDigest,plotsDigest])
    }
    assert.deepEqual(view.charts[id],{bounds:after.charts[id].bounds,rows:chart.logs.length,logs_sha256:logsDigest})
    const csv=priorNative[chart.csv_sha256]
    assert.equal(digest(csv),chart.csv_sha256)
    const original=new Map(messagesFromCSV(csv).map(line=>{const r=components(line);return [r.numbers[0][0],r]}))
    const one=measureChart({id,c,rows,original,site:chart,plots,nativeBounds:diagnostics.get(id).rows,
      localBounds:after.charts[id].bounds.map(bounds),beforeBounds:before.charts[id].bounds.map(bounds),series,spec})
    cases.push(one)
    totals.nativeBars+=rows.length
    const minute=/^\d+$/.test(c.timeframe)
    if(minute){totals.minuteBars+=rows.length;totals.matchedMinuteHosts+=one.matchedHosts}
    for(const [name,check] of Object.entries(one.checks)){
      if(minute)totals.minuteMeans[name]+=check.compared
      totals.differences+=check.differences
    }
    totals.strings+=one.strings.compared
    totals.beforeStringDifferences+=one.strings.beforeDifferences
    totals.afterStringDifferences+=one.strings.afterDifferences
  }
  return {fixture,fixture_sha256:hash,verificationStart:spec.verificationStart,through:spec.through,
    runtime_sha256:after.runtime_sha256,renderer_sha256:view.renderer_sha256,prior_runtime_sha256:before.runtime_sha256,
    workspace:files.view,editor_sha256:editorHashes,totals,cases}
}

const cached=new WeakMap()
export function verifyWeekReplay(report,read,set=history){
  if(report?.fixture!==fixture || report.fixture_sha256!==hash)return
  try{
    const bySet=cached.get(read)??new Map()
    cached.set(read,bySet)
    let verified=bySet.get(set)
    if(verified){
      for(const [file,checksum] of verified.files){
        const data=read(file,checksum)
        if(!data || digest(data)!==checksum)return
      }
    }else{
      const files=new Map()
      const measured=weekReplayReport((file,checksum)=>{files.set(file,checksum);return read(file,checksum)},set),t=measured.totals
      if(t.differences || t.afterStringDifferences || !t.strings || t.beforeStringDifferences!==t.strings ||
        !targets.every(({name})=>t.minuteMeans[name]>0))return
      verified={digest:digest(JSON.stringify(measured)),runtime:measured.runtime_sha256,renderer:measured.renderer_sha256,
        priorRuntime:measured.prior_runtime_sha256,totals:t,files}
      bySet.set(set,verified)
    }
    if(digest(JSON.stringify(report))===verified.digest)return verified
  }catch{return}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const packaged=new URL('../testdata/',import.meta.url)
  const dir=fileURLToPath(existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url))
  // --current measures the current build's capture and replay.
  const report=weekReplayReport(file=>readFileSync(resolve(dir,file)),process.argv.includes('--current')?currentReplayFiles:history)
  const out=process.argv.slice(2).find(arg=>!arg.startsWith('--'))
  if(out)writeFileSync(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
}
