import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {pathToFileURL} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {cover,day,ticker,weeklyWindows} from './pine-adjusted-weeks.mjs'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const fixture='pine-tv-taiwan-closed-windows-20261203.json'
const manifestHash='baed461cb1a248c1d921a34317bbd6790b84a67691abf567b45617e9cf49a8ae'
const workspaces=[
  ['pine-site-taiwan-closed-windows-20261203-workspace-before.json.gz','fdcc0f4b6309cba0870d6f40bb0fd2ec122d41206239edcc3aad06a1f4bd7614'],
  ['pine-site-taiwan-closed-windows-20261203-workspace.json.gz','b83f329552e6b54f60eaf6be0dcf88b58d32d18f802dc9e0eaad7278f10ed650'],
]
const frames=['1D','1W','1M','1','5','10','15','30','60']
const names=['rawDay','rawWeek','adjustedWeek','tsmcWeek','carryAtOpen','onlyAtOpen','onlyAtClose']
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const sourceIndex=i=>i<4?i:1
const indexBy=rows=>new Map(rows.map((row,i)=>[row.bar[0],i]))

function parse(line){
  const [tag,symbol,frame,host,state,...groups]=line.split('|')
  assert.equal(tag,'CE6')
  assert.equal(groups.length,names.length)
  const bar=host.split(',').map(v=>v==='NaN'?null:Number(v)),[end,confirmed]=state.split(',')
  assert.ok(bar.length===7 && bar.slice(0,2).every(Number.isSafeInteger) &&
    bar.slice(2).every(v=>v===null||Number.isFinite(v)) && ['true','false'].includes(confirmed))
  const slots=groups.map(group=>{
    const cells=group.split(',')
    if(cells.length===2){
      assert.ok((cells[0]===''||cells[0]==='NaN') && cells[1]==='NaN')
      return null
    }
    assert.equal(cells.length,6)
    const fields=cells.slice(0,5).map(Number)
    assert.ok(fields.every(Number.isFinite) && fields[1]>=1 && fields[3]>fields[2])
    assert.ok(cells[5]==='NaN'||Number.isFinite(Number(cells[5])))
    return fields
  })
  return {bar,last:Number(end),confirmed:confirmed==='true',symbol,frame,groups,slots}
}

function nativeCharts(spec,archive){
  const charts=new Map()
  for(const id of ['2330','3321']){
    const captures=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+id)
    assert.deepEqual(captures.map(c=>c.timeframe),[...frames,'1D'])
    assert.equal(captures[0].csv_sha256,captures.at(-1).csv_sha256)
    for(const c of captures.slice(0,-1)){
      const csv=archive[c.csv_sha256]
      assert.equal(digest(csv),c.csv_sha256)
      const rows=messagesFromCSV(csv).map(parse)
      assert.deepEqual([rows.length,rows[0].bar[0],rows.at(-1).bar[0]],[c.rows,c.first,c.last])
      assert.ok(rows.every((r,i)=>r.symbol===c.symbol && r.frame===c.timeframe && r.last===c.last &&
        day(r.bar[0])>=spec.verificationStart && day(r.bar[0])<=spec.through &&
        (!i||r.bar[0]>rows[i-1].bar[0]) && (i===rows.length-1 || day(r.bar[1])<=spec.through)))
      charts.set(id+'/'+c.timeframe,{capture:c,rows})
    }
  }
  assert.equal(spec.captures.length,20)
  assert.equal(Object.keys(archive).length,charts.size)
  return charts
}

function sourceBars(charts,site,spec){
  const keys=[ticker('none')+'|1D',ticker('none')+'|1W',ticker('splits')+'|1W','TWSE:2330|1W']
  return ['3321/1D','3321/1W','3321/1W','2330/1W'].map((chart,i)=>{
    const native=charts.get(chart).rows.map(row=>{
      const [, ,open,end,close]=row.slots[i]
      assert.deepEqual([open,end],row.bar.slice(0,2))
      // window() reads only these three source inputs.
      return [open,end,null,null,null,close]
    })
    const local=site.sources[keys[i]]
    return {native,local,windows:weeklyWindows(native,local,spec),
      warmupStarts:new Map(native.map((b,i)=>[b[0],native[i-19]?.[0]]))}
  })
}

function intradaySources(minutes,sources,rows,calcBarsCount){
  return sources.map(({native,local},s)=>{
    const limit=Math.floor(calcBarsCount*minutes/(s===0?1440:10080))
    const tail=bars=>limit?bars.slice(-limit).map(b=>[b[0],b[1],b[5]]):[]
    const expected=tail(native),received=tail(local)
    // Test the proposed window against the native first bar and running count
    // for every available request, including all four weekly merge modes.
    for(const r of rows)for(const [i,tuple] of r.slots.entries()){
      if(sourceIndex(i)!==s)continue
      if(!expected.length){assert.equal(r.groups[i],',NaN');continue}
      if(!tuple)continue
      assert.equal(tuple[0],expected[0][0])
      assert.deepEqual(tuple.slice(2),expected[tuple[1]-1])
    }
    return {limit,first:expected[0]?.[0]??null,last:expected.at(-1)?.[0]??null,
      comparable:expected.length===limit && same(expected,received)}
  })
}

function measure(key,{capture,rows},before,after,sources,spec,totals){
  const old=before.charts[key],chart=after.charts[key],minutes=/^\d+$/.test(capture.timeframe)
  assert.deepEqual(chart.bars,old.bars)
  assert.equal(old.csv_sha256,capture.csv_sha256)
  assert.equal(chart.csv_sha256,capture.csv_sha256)
  const observed=chart.logs.map(parse),prior=old.logs.map(parse),byTime=indexBy(observed)
  assert.equal(byTime.size,observed.length)
  const siteBars=chart.bars.slice(-spec.calcBarsCount)
  assert.deepEqual(observed.map(r=>r.bar[0]),siteBars.map(b=>b[0]))
  assert.deepEqual(prior.map(r=>r.bar),observed.map(r=>r.bar))
  assert.ok(observed.every((r,i)=>r.symbol===capture.symbol.replace('_DLY','') && r.frame===capture.timeframe &&
    same(r.bar,siteBars[i].slice(0,7)) && r.last===siteBars.at(-1)[0]))
  const windows=minutes?intradaySources(Number(capture.timeframe),sources,rows,spec.calcBarsCount):null
  const checks=Object.fromEntries(names.map(name=>[name,{compared:0,beforeDifferences:0,differences:0,missing:0}]))
  const hostCoverage={},sourceCoverage=Object.fromEntries(names.map(n=>[n,{}]))
  let comparableHosts=0
  for(const [i,r] of rows.entries()){
    const [open,end]=r.bar,at=byTime.get(open),actual=observed[at],previous=rows[i-1]?.bar[0]
    const reason=!actual?'siteBarUnavailable':r.last!==actual.last?'differentChartEnd':
      !r.confirmed||!actual.confirmed||day(end)>spec.through||siteBars[at][7]==='forming'?'unconfirmedHost':
      siteBars[at][7]==='missing'||!same(r.bar,actual.bar)?'differentHostValues':
      minutes && (!i||!at||!same(rows[i-1].bar.slice(0,2),observed[at-1].bar.slice(0,2)))?'differentPreviousHost':'comparable'
    cover(hostCoverage,reason,open,previous)
    if(reason!=='comparable')continue
    comparableHosts++
    for(const [j,name] of names.entries()){
      const s=sourceIndex(j),tuple=r.slots[j],src=sources[s]
      let why='comparable'
      if(tuple && day(tuple[3])>spec.through)why='unconfirmedSource'
      else if(minutes){if(!windows[s].comparable)why='differentSourceWindow'}
      else if(j>3)why='sparseCalendarMergePending'
      else if(!tuple)why='nativeSourceUnavailable'
      else {
        why=src.windows.get(tuple[2])??'sourceUnavailable'
        const localFirst=observed.at(-1).slots[j]?.[0],start=src.warmupStarts.get(tuple[2])
        if(why==='comparable' && (start===undefined||localFirst===undefined||start<localFirst||
          start<tuple[0]||tuple[1]<20))why='declarationWarmup'
      }
      cover(sourceCoverage[name],why,open,previous)
      if(why!=='comparable')continue
      const check=checks[name]
      // The calendar charts start with different pre-2021 histories.
      // Compare the source timestamps, close and SMA once 20 inputs agree.
      const fields=row=>minutes?row.groups[j]:row.groups[j].split(',').slice(2).join(',')
      const wanted=fields(r),got=fields(actual),was=fields(prior[at])
      check.compared++
      if(minutes)totals.minuteTuples++
      else totals.calendarMeans++
      if(minutes && r.groups[j]===',NaN'){check.missing++;totals.missingMinuteTuples++}
      if(was!==wanted){check.beforeDifferences++;totals.beforeDifferences++}
      if(got!==wanted){
        check.differences++;totals.differences++
        check.firstDifference??={open,wanted,got}
      }
    }
  }
  totals.nativeBars+=rows.length
  if(minutes)totals.minuteHosts+=comparableHosts
  return {key,nativeBars:rows.length,siteBars:chart.bars.length,nativeFirst:rows[0].bar[0],siteFirst:chart.bars[0][0],
    nativeEnd:capture.last,siteEnd:observed.at(-1).last,comparableHosts,windows,hostCoverage,sourceCoverage,checks,
    nativeLast:rows.at(-1).groups,siteLast:observed.at(-1).groups}
}

export function closedWindowsReport(read){
  const bytes=(name,sha)=>{const b=read(name,sha);assert.ok(b,name);assert.equal(digest(b),sha,name);return b}
  const json=(name,sha)=>JSON.parse(name.endsWith('.gz')?gunzipSync(bytes(name,sha)):bytes(name,sha))
  const spec=json(fixture,manifestHash)
  assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.session,spec.barReplay,spec.marketState],
    [6,'2021-01-01','2026-12-02','regular',false,'closed'])
  const source=bytes(spec.source.file,spec.source.sha256)
  assert.equal([...source].reduce((h,b)=>Math.imul(h^b,16777619)>>>0,2166136261).toString(16),spec.verifiedEditorFNV)
  bytes(spec.exchangeActions.file,spec.exchangeActions.sha256)
  const inputs=json(spec.siteInputs.file,spec.siteInputs.sha256)
  assert.equal(inputs.through,spec.through)
  assert.equal(inputs.verificationStart,spec.verificationStart)
  const charts=nativeCharts(spec,json(spec.exports.file,spec.exports.sha256))
  const [before,after]=workspaces.map(([name,sha])=>json(name,sha))
  for(const site of [before,after]){
    assert.deepEqual([site.fixture_sha256,site.source_sha256,site.through,site.inputs],
      [manifestHash,spec.source.sha256,spec.through,spec.siteInputs])
    assert.deepEqual(Object.keys(site.charts).sort(),[...charts.keys()].sort())
  }
  assert.deepEqual(after.sources,before.sources)
  assert.deepEqual(after.symbolInfo,before.symbolInfo)
  assert.equal(after.build.renderer_sha256,before.build.renderer_sha256)
  const sources=sourceBars(charts,after,spec)
  const totals={nativeBars:0,minuteHosts:0,minuteTuples:0,missingMinuteTuples:0,calendarMeans:0,beforeDifferences:0,differences:0}
  const cases=[...charts].map(([key,c])=>measure(key,c,before,after,sources,spec,totals))
  return {fixture,fixture_sha256:manifestHash,verificationStart:spec.verificationStart,through:spec.through,
    ...after.build,previous_runtime_sha256:before.build.runtime_sha256,source:spec.source,exchangeActions:spec.exchangeActions,
    workspaces:workspaces.map(([file,sha256])=>({file,sha256})),totals,cases}
}

export function verifyClosedWindows(report,read){
  if(report?.fixture_sha256!==manifestHash)return
  try{
    const measured=closedWindowsReport(read)
    if(same(measured,report) && measured.totals.minuteTuples>0 && measured.totals.calendarMeans>0 &&
      measured.totals.beforeDifferences>0 && !measured.totals.differences)return measured
  }catch{return}
}

// Re-evaluate the same native exports when a feed correction changes the
// chart bars. The original before/after worker receipts retain their inputs.
export function replayClosedFeed(read,site){
  const bytes=read(fixture,manifestHash)
  assert.equal(digest(bytes),manifestHash)
  const spec=JSON.parse(bytes), archive=read(spec.exports.file,spec.exports.sha256)
  assert.equal(digest(archive),spec.exports.sha256)
  assert.equal(site.fixture_sha256,manifestHash)
  assert.equal(site.source_sha256,spec.source.sha256)
  assert.deepEqual(site.inputs,spec.siteInputs)
  const charts=nativeCharts(spec,JSON.parse(gunzipSync(archive)))
  const sources=sourceBars(charts,site,spec)
  const totals={nativeBars:0,minuteHosts:0,minuteTuples:0,missingMinuteTuples:0,calendarMeans:0,beforeDifferences:0,differences:0}
  const cases=[...charts].map(([key,c])=>measure(key,c,site,site,sources,spec,totals))
  return {totals,ends:cases.map(({key,nativeEnd,siteEnd,comparableHosts})=>({key,nativeEnd,siteEnd,comparableHosts}))}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const packaged=new URL('../testdata/',import.meta.url)
  const dir=existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url)
  const result=closedWindowsReport(file=>readFileSync(new URL(file,dir)))
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n')
  console.log(result.totals)
}
