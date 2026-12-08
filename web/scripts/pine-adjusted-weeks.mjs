import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {basename,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

export const fixture='pine-tv-taiwan-adjusted-weeks-20261203.json'
export const fixtureHash='f8426293c7cc8f2adc08cb16af2175a13365350feb0b2a8e1be37ce6f20e12e5'
export const ticker=mode=>'='+JSON.stringify({adjustment:mode,session:'regular',symbol:'TWSE:3321'})
export const day=t=>new Date(t+8*3600000).toISOString().slice(0,10)
const sha=b=>createHash('sha256').update(b).digest('hex')
const verifiedFrames=['1D','1W','1M','1','5','10','15','30','60']
const key=c=>c.symbol.split(':').at(-1)+'/'+c.timeframe

export function components(line) {
  const [tag,symbol,frame,...groups]=line.split('|')
  assert.equal(tag,'CW6')
  assert.equal(groups.length,8)
  const sizes=[7,7,7,8,8,2,2,3]
  const numbers=groups.map((g,i)=>{
    // Older site workers emitted the literal "NaN" for a missing string.
    // Preserve both strings in groups, including the empty native value.
    if(i>=1 && i<=4 && (g===''||g==='NaN'))return []
    const a=g.split(',').map(s=>s==='NaN'?null:s===''?NaN:Number(s))
    assert.ok(a.length===sizes[i] && a.every(x=>x===null||Number.isFinite(x)),line)
    return a
  })
  return {symbol,frame,groups,numbers}
}

export function nativeCases(spec,archive) {
  assert.equal(spec.verificationStart,'2021-01-01')
  assert.equal(spec.through,'2026-11-24')
  assert.equal(spec.version,6)
  const cases=new Map()
  for(const id of ['2330','3321']){
    const group=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+id)
    assert.deepEqual(group.map(c=>c.timeframe),[...verifiedFrames,'1D'])
    assert.equal(group[0].csv_sha256,group.at(-1).csv_sha256)
    for(const c of group.slice(0,-1)){
      const csv=archive[c.csv_sha256]
      assert.equal(sha(csv),c.csv_sha256)
      const rows=messagesFromCSV(csv).map(components)
      let previous=-Infinity
      for(const {frame,symbol,numbers:[b]} of rows){
        assert.ok(symbol===c.symbol && frame===c.timeframe && b[0]>previous && b[1]>b[0] &&
          day(b[0])>=spec.verificationStart && day(b[1])<=spec.through)
        previous=b[0]
      }
      assert.deepEqual([rows.length,rows[0].numbers[0][0],previous],[c.rows,c.first,c.last])
      cases.set(key(c),{c,rows})
    }
  }
  assert.equal(spec.captures.length,20)
  assert.equal(Object.keys(archive).length,cases.size)
  return cases
}

export function nativeSources(cases) {
  const series={}
  for(const [frame,raw,adj] of [['1D',1,2],['1W',3,4]]){
    for(const [symbol,chart,i] of [[ticker('none'),'3321',raw],[ticker('splits'),'3321',adj],['TWSE:2330','2330',0]]){
      series[symbol+'|'+frame]=cases.get(chart+'/'+frame).rows.map(({numbers})=>{
        const b=numbers[i].slice(0,7)
        assert.equal(b[0],numbers[0][0])
        assert.equal(b[1],numbers[0][1])
        return b
      })
    }
  }
  return series
}

function indexByTime(rows,stamp) {
  const map=new Map(rows.map((r,i)=>[stamp(r),i]))
  assert.equal(rows.length,map.size,'duplicate bar')
  return map
}

// Only the timestamps and closes of the 20 actual source weeks enter the SMA.
// A suspension can remove an entire week, so align both ordered windows.
export function weeklyWindows(native,local,spec) {
  const site=indexByTime(local,r=>r[0]), result=new Map()
  native.forEach((row,i)=>{
    const j=site.get(row[0])
    let reason
    if(j===undefined)reason='sourceUnavailable'
    else if(i<19 || j<19)reason='warmup'
    else for(let back=19;back>=0;back--){
      const a=native[i-back],b=local[j-back]
      if(day(a[0])<spec.verificationStart || day(b[0])<spec.verificationStart ||
         day(a[1])>spec.through || day(b[1])>spec.through || b[7]==='forming'){reason='sourceOutsideWindow';break}
      if(a[0]!==b[0]||a[1]!==b[1]||!Number.isFinite(a[5])||a[5]!==b[5]){reason='differentSourceBars';break}
    }
    result.set(row[0],reason??'comparable')
  })
  return result
}

function byOutput(run) {
  const rows=run.logs.map(components)
  const index=indexByTime(rows,r=>r.numbers[0][0])
  const plots=run.plots.map(points=>{
    const m=new Map(points)
    assert.equal(m.size,points.length)
    return m
  })
  assert.equal(plots.length,2)
  return t=>({row:rows[index.get(t)],plots:plots.map(p=>p.get(t))})
}

// Ranges are inclusive and consecutive in the original host CSV. Each
// timestamp remains recoverable even when two rows span an exchange closure.
export function cover(groups,name,time,previous) {
  const group=groups[name]??={count:0,ranges:[]}, last=group.ranges.at(-1)
  group.count++
  if(last && last[1]===previous)last[1]=time
  else group.ranges.push([time,time])
}

function equalFields(expected,actual) {
  return expected.length===actual.length&&expected.every((v,i)=>v===actual[i])
}

function measure(spec,cases,site,before,after) {
  const sources=nativeSources(cases),sets={},result=[],totals={nativeBars:0,siteLogged:0,matchedHosts:0,
    sameTSMCWindows:0,tsmcDifferences:0,sameRawWindows:0,rawDifferences:0,sameAdjustedWindows:0,adjustedDifferences:0,
    matchedMinuteEmptyStrings:0,priorEmptyStringDifferences:0,emptyStringDifferences:0}
  for(const [name,symbol] of [['tsmc','TWSE:2330'],['raw',ticker('none')],['adjusted',ticker('splits')]]){
    const s=symbol+'|1W'
    sets[name]=weeklyWindows(sources[s],site.sources[s],spec)
  }
  let resumption
  for(const [id,{c,rows}] of cases){
    const chart=site.charts[id], saved=after.outputs[id], old=before.outputs[id]
    assert.equal(c.csv_sha256,chart.csv_sha256)
    assert.equal(sha(JSON.stringify(saved.site.logs)),sha(JSON.stringify(chart.logs)),id)
    const hostIndex=indexByTime(chart.bars,b=>b[0]), readSite=byOutput(saved.site), readBefore=byOutput(old.site)
    const readNative=byOutput(saved.control), readOldControl=byOutput(old.control)
    const coverage={host:{},tsmc:{},raw:{},adjusted:{}},checks={},examples={}
    const check=(field,time,expected,actual)=>{
      const fieldResult=checks[field]??={compared:0,differences:0}
      fieldResult.compared++
      if(expected!==actual){fieldResult.differences++;examples[field]??={time,expected,actual:actual??null}}
      return expected===actual
    }
    let previous=null
    for(const expected of rows){
      const [host,,,raw,adjusted,,,tsmc]=expected.numbers,time=host[0],i=hostIndex.get(time),bar=chart.bars[i]
      const reason=!bar?'siteUnavailable':bar[7]==='forming'?'unconfirmed':
        bar[7]==='missing'||!equalFields(host,bar.slice(0,7))?'differentHostValues':'comparable'
      cover(coverage.host,reason,time,previous)
      const control=readNative(time), local=readSite(time), earlier=readBefore(time)
      assert.ok(control.row&&control.row.symbol===c.symbol&&control.row.frame===c.timeframe,id)
      assert.deepEqual(control.row.numbers[0],host)
      // The intraday export was taken after the selected analysis day.
      // Its nonzero declaration-bounded request windows end at a different
      // chart bar. Preserve these observations without certifying their SMA.
      for(const [name,idx,series] of [['tsmc',7,tsmc],['raw',3,raw],['adjusted',4,adjusted]]){
        const scope=reason!=='comparable'?reason:/^\d+$/.test(c.timeframe)?'intradayCalculationEnd':
          !series.length || !sets[name].has(series[0])?'sourceUnavailable':sets[name].get(series[0])
        cover(coverage[name],scope,time,previous)
        if(scope!=='comparable')continue
        const observed=local.row?.numbers[idx]??[],mean=series.length-1
        check(name+' source time',time,series[0],observed[0])
        check(name+' weekly SMA 20',time,series[mean],observed[mean])
        if(name==='tsmc'){
          check('tsmc close',time,series[1],observed[1])
          check('tsmc plot',time,series[mean],local.plots[0])
        }
      }
      if(c.timeframe==='1'){
        // 4500 one-minute bars provide no source week under this declaration.
        for(const idx of [3,4]){
          assert.equal(expected.groups[idx],'')
          check('native input missing week string',time,'',control.row.groups[idx])
          if(reason==='comparable'){
            check('prior site missing week string',time,'',earlier.row?.groups[idx])
            check('site missing week string',time,'',local.row?.groups[idx])
          }
        }
      }
      if(id==='3321/1D' && day(time)==='2023-08-31'){
        assert.equal(day(previous),'2023-08-23')
        assert.equal(chart.bars[i-1][0],previous)
        assert.deepEqual(bar.slice(0,2),host.slice(0,2))
        const [sourceTime,mean]=expected.numbers[6]
        assert.equal(sets.raw.get(sourceTime),'comparable')
        assert.equal(sourceTime,raw[0])
        const read=r=>[r.row.numbers[6][0],r.row.numbers[6][1],r.plots[1]]
        resumption={time,previous,sourceTime,sourceClose:raw[1],hostOHLCV:reason,expected:[sourceTime,mean,mean],
          nativeInputBefore:read(readOldControl(time)),nativeInputAfter:read(control),siteBefore:read(earlier),siteAfter:read(local)}
        assert.deepEqual(resumption.siteAfter,resumption.expected)
        assert.deepEqual(resumption.nativeInputAfter,resumption.expected)
        assert.deepEqual(resumption.siteBefore,[null,null,null])
        assert.deepEqual(resumption.nativeInputBefore,resumption.siteBefore)
      }
      previous=time
    }
    const count=(field,prop)=>checks[field]?.[prop]??0
    totals.nativeBars+=rows.length
    totals.siteLogged+=chart.logs.length
    totals.matchedHosts+=coverage.host.comparable?.count??0
    for(const [name,sum] of [['tsmc','sameTSMCWindows'],['raw','sameRawWindows'],['adjusted','sameAdjustedWindows']]){
      totals[sum]+=count(name+' weekly SMA 20','compared')
      totals[name+'Differences']+=Object.entries(checks).filter(([field])=>field.startsWith(name+' ')).reduce((n,[,v])=>n+v.differences,0)
    }
    totals.matchedMinuteEmptyStrings+=count('site missing week string','compared')
    totals.priorEmptyStringDifferences+=count('prior site missing week string','differences')
    totals.emptyStringDifferences+=count('site missing week string','differences')
    result.push({id,nativeRows:rows.length,siteRows:chart.logs.length,csv_sha256:c.csv_sha256,coverage,checks,examples})
  }
  assert.ok(resumption && totals.matchedMinuteEmptyStrings && totals.sameTSMCWindows)
  return {totals,resumption,cases:result}
}

const unpack=b=>JSON.parse(gunzipSync(b))
const packed=(name,date='20261203')=>'pine-site-taiwan-adjusted-weeks-'+date+'-'+name+'.json.gz'
const captures={
  workspace:{file:packed('workspace'),sha256:'e4b6c2b91e404733e937d6c8998974a74681b79fa30430a176ac349c81af08c9'},
  before:{file:packed('before'),sha256:'b5a25361cc8836f6074c980a086e659c9519c1892be97f76d1257f661135a3cc'},
  after:{file:packed('after'),sha256:'6a31c4d45628fc911e8363252acb4a116024dfe129466b23c7bb6f2cdab907e2'},
}
// The current build is measured on a new stock page capture and worker
// replay. The run before the fix, on the 2026-12-03 capture, stays history.
export const currentCaptures={...captures,
  workspace:{file:packed('workspace','20261208'),sha256:'1eb63540ad8b37e7063817cac59bb353d9e83180a9ae68d99c67f59b258a7659'},
  after:{file:packed('after','20261208'),sha256:'335696a49165d7382450b6e124265bc017be8e36f0ce80c5c376c19f0183f879'},
}
const packaged=new URL('../testdata/',import.meta.url)
const root=fileURLToPath(existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url))
export function weekReport(read,set=captures) {
  const get=(file,hash)=>{
    const data=read(file,hash)
    const actual=sha(data)
    if(hash)assert.equal(actual,hash,file)
    return {data,ref:{file,sha256:actual}}
  }
  const spec=JSON.parse(get(fixture,fixtureHash).data)
  get(spec.siteInputs.file,spec.siteInputs.sha256)
  get(spec.site.calendar.file,spec.site.calendar.sha256)
  get(spec.source.file,spec.source.sha256)
  const refs={},runs={}
  for(const [name,{file,sha256}] of Object.entries(set)){
    const {data,ref}=get(file,sha256)
    refs[name]=ref
    runs[name]=unpack(data)
    assert.equal(runs[name].fixture_sha256,fixtureHash)
  }
  assert.deepEqual(runs.after.workspace,refs.workspace)
  assert.deepEqual(runs.before.workspace,captures.workspace)
  const cases=nativeCases(spec,unpack(get(spec.exports.file,spec.exports.sha256).data))
  assert.deepEqual(runs.workspace.inputs,spec.siteInputs)
  assert.equal(runs.workspace.build.runtime_sha256,runs.after.runtime_sha256)
  return {fixture,fixture_sha256:fixtureHash,verificationStart:spec.verificationStart,through:spec.through,
    prior_runtime_sha256:runs.before.runtime_sha256,...runs.workspace.build,evidence:refs,
    ...measure(spec,cases,runs.workspace,runs.before,runs.after)}
}

const measured=new WeakMap()
export function verifyAdjustedWeeks(report,read,set=captures) {
  if(report?.fixture!==fixture || report.fixture_sha256!==fixtureHash)return
  try{
    const spec=JSON.parse(read(fixture,fixtureHash))
    for(const r of [spec.siteInputs,spec.site.calendar,spec.source,spec.exports,...Object.values(set)])
      if(!read(r.file,r.sha256))return
    const byRead=measured.get(read)??new Map()
    measured.set(read,byRead)
    let observed=byRead.get(set)
    if(!observed){
      const full=weekReport(read,set)
      observed={digest:sha(JSON.stringify(full)),runtime:full.runtime_sha256,renderer:full.renderer_sha256,totals:full.totals}
      byRead.set(set,observed)
    }
    if(sha(JSON.stringify(report))!==observed.digest || observed.totals.emptyStringDifferences ||
      observed.totals.tsmcDifferences || observed.totals.rawDifferences || observed.totals.adjustedDifferences)return
    return observed
  }catch{return}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  // --current measures the current build's capture and replay.
  const report=weekReport(name=>readFileSync(resolve(root,basename(name))),process.argv.includes('--current')?currentCaptures:captures)
  const out=process.argv.slice(2).find(arg=>!arg.startsWith('--'))
  if(out)writeFileSync(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({totals:report.totals,resumption:report.resumption}))
}
