import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'
import {pathToFileURL} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {day,cover} from './pine-adjusted-weeks.mjs'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const stem='pine-tv-taiwan-color-channels-20261203'
const fixture={file:stem+'.json',sha256:'c66302bd784bbedc74411a66d19e26950535364279519cf031581d72b026cf54'}
const prices={file:'pine-site-taiwan-trade-minutes-20261203-workspace.json.gz',sha256:'d7646978ee09184e10109f465c8b08fddfdd9754b715bccef101e862e90585d7'}
const before={file:'pine-site-taiwan-color-channels-20261203-workspace-before.json.gz',sha256:'f43f9f137225ba9df1956ba7ce3a66e346275492b352e78f826945115bcb79d2'}
const receipts=[
  {file:'pine-site-taiwan-color-channels-20261203-workspace.json.gz',sha256:'99025ac54139e7047956816c0b59f995162d8ff2c82bfd551e49b3bec54df07c'},
  {file:'pine-site-taiwan-color-channels-20261203-workspace-oca.json.gz',sha256:'23399a99f025d359b1e96e6654893bee797df7ab7ccb219a888ff8ee36e3d1d7'},
]
const frames=['1D','1W','1M','1','5','10','15','30','60']
const names='aqua black blue fuchsia gray green lime maroon navy olive orange purple red silver teal white yellow'.split(' ')
const sha=b=>createHash('sha256').update(b).digest('hex')
const fnv=b=>[...b].reduce((v,x)=>Math.imul(v^x,16777619)>>>0,2166136261).toString(16)
const host=text=>text.split(',').map(n=>n==='NaN'?null:Number(n))
const keyOf=c=>[c.source,c.symbol.split(':')[1],c.timeframe].join('/')
const blank=()=>({compared:0,beforeDifferences:0,differences:0})
function compare(check,expected,prior,actual){
  check.compared++
  if(expected!==prior)check.beforeDifferences++
  if(expected!==actual)check.differences++
}

function comparePalette(c,native,previous,now,bars,spec,named,dynamic){
  const bounds=/^\d+$/.test(c.timeframe)?spec.minuteWindowStart:spec.verificationStart
  const expectedBars=bars.filter(b=>day(b[0])>=bounds&&day(b[0])<=spec.through)
  const map=logs=>{
    assert.equal(logs.length,expectedBars.length)
    return new Map(logs.map((line,i)=>{
      const p=line.split('|'),b=expectedBars[i]
      assert.deepEqual(p.slice(0,3),['PC6',c.symbol,c.timeframe])
      assert.equal(host(p[3])[0],b[0])
      return [b[0],p]
    }))
  }
  const prev=map(previous),next=map(now),local=new Map(bars.map(b=>[b[0],b])),nativeTimes=new Set()
  let preceding,compared=0,beforeDifferences=0,differences=0
  const coverage={}
  for(const line of native){
    const p=line.split('|'),values=host(p[3]),[open,end]=values
    assert.deepEqual(p.slice(0,3),['PC6',c.symbol,c.timeframe])
    assert.equal(values.length,7)
    assert.ok((preceding===undefined||open>preceding)&&end>open&&day(open)>=bounds&&day(open)<=spec.through)
    nativeTimes.add(open)
    const b=local.get(open)
    const reason=!b?'missingSiteBar':p[4]!=='true'||day(end)>spec.through||b[7]==='forming'?'unconfirmed':
      b[7]==='missing'||!equal(b.slice(0,7),values)?'differentInputs':'comparable'
    cover(coverage,reason,open,preceding)
    preceding=open
    if(reason!=='comparable')continue
    const a=prev.get(open),v=next.get(open),palette=p[5].split(';'),colors=p[6].split(';')
    const prevPalette=a[5].split(';'),nextPalette=v[5].split(';'),prevColors=a[6].split(';'),nextColors=v[6].split(';')
    assert.equal(palette.length,names.length)
    assert.equal(colors.length,4)
    assert.ok([...palette,...colors].every(x=>/^\d+,\d+,\d+,\d+$/.test(x)))
    compared++
    if(a.join('|')!==line)beforeDifferences++
    if(v.join('|')!==line)differences++
    for(const [i,name] of names.entries())compare(named[name],palette[i],prevPalette[i],nextPalette[i])
    for(const [i,name] of ['missing','rgb','new','from_gradient'].entries())compare(dynamic[name],colors[i],prevColors[i],nextColors[i])
  }
  let previousSiteTime
  for(const [open] of expectedBars){
    if(!nativeTimes.has(open))cover(coverage,'missingNativeBar',open,previousSiteTime)
    previousSiteTime=open
  }
  assert.ok(compared>0,c.symbol+' '+c.timeframe)
  return {coverage,compared,beforeDifferences,differences}
}

function compareGrid(c,native,prior,now,bars,through,groups){
  const expected=host(native[0].split('|')[3]),last=bars.at(-1),result=blank()
  const reason=expected[0]!==last[0]?'differentLastBar':day(expected[1])>through||last[7]==='forming'?'unconfirmed':
    last[7]==='missing'||!equal(last.slice(0,7),expected)?'differentInputs':'comparable'
  assert.equal(prior.length,native.length)
  assert.equal(now.length,native.length)
  for(const [i,line] of native.entries()){
    const p=line.split('|')
    assert.deepEqual(p.slice(1,3),[c.symbol,c.timeframe])
    assert.deepEqual(host(p[3]),expected)
    if(reason==='comparable'){
      compare(result,line,prior[i],now[i])
      compare(groups[c.source+'/'+p[4]]??=blank(),line,prior[i],now[i])
    }
  }
  return {reason,open:expected[0],...result}
}

export function colorChannelsReport(read,receipt=receipts[0].file){
  const current=receipts.find(r=>r.file===receipt)
  assert.ok(current,'Unknown stock-page color capture')
  const bytes=ref=>{
    const b=read(ref.file,ref.sha256)
    assert.ok(b,ref.file)
    assert.equal(sha(b),ref.sha256,ref.file)
    return b
  }
  const json=ref=>JSON.parse(ref.file.endsWith('.gz')?gunzipSync(bytes(ref)):bytes(ref))
  const spec=json(fixture),stored=json(prices),prior=json(before),fixed=json(current)
  assert.deepEqual([spec.version,spec.verificationStart,spec.through,spec.marketState,spec.barReplay],
    [6,'2021-01-01','2026-12-02','closed',false])
  bytes(spec.siteInputs)
  for(const shot of [prior,fixed]){
    assert.deepEqual(shot.inputs,spec.siteInputs)
    assert.deepEqual(shot.prices,prices)
    assert.deepEqual([shot.fixture_sha256,shot.through],[fixture.sha256,spec.through])
  }
  assert.deepEqual(stored.inputs,spec.siteInputs)
  assert.equal(prior.build.renderer_sha256,fixed.build.renderer_sha256)
  assert.notEqual(prior.build.runtime_sha256,fixed.build.runtime_sha256)
  const archive=json(spec.exports), named=Object.fromEntries(names.map(n=>[n,blank()]))
  const dynamic=Object.fromEntries(['missing','rgb','new','from_gradient'].map(n=>[n,blank()]))
  const cases={},grid={},repeats=[],seen=new Map()
  for(const [key,source] of Object.entries(spec.sources)){
    const b=bytes(source)
    assert.equal(fnv(b),source.editorFNV)
    assert.ok(b.toString('utf8').startsWith('//@version=6\n'))
    if(key==='channels')assert.deepEqual(b.toString().match(/var string palette = ([^\n]+)/)[1].match(/color\.\w+/g),names.map(n=>'color.'+n))
  }
  for(const code of ['2330','3321'])for(const source of Object.keys(spec.sources)){
    const cohort=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+code && c.source===source)
    const expected=source==='channels'?[...frames,'1D']:source==='operands'&&code==='3321'?[]:['1D','1','1D']
    assert.deepEqual(cohort.map(c=>c.timeframe),expected)
  }
  for(const c of spec.captures){
    const key=keyOf(c),raw=archive[c.csv_sha256]
    assert.equal(sha(raw),c.csv_sha256,c.download)
    if(seen.has(key)){
      const original=seen.get(key)
      repeats.push({source:c.source,symbol:c.symbol,timeframe:c.timeframe,first:original,repeat:c.csv_sha256,identical:original===c.csv_sha256})
      continue
    }
    seen.set(key,c.csv_sha256)
    const native=messagesFromCSV(raw), bars=stored.charts[key.slice(key.indexOf('/')+1)].bars
    assert.equal(native.length,c.rows)
    assert.equal(host(native[0].split('|')[3])[0],c.first)
    assert.equal(host(native.at(-1).split('|')[3])[0],c.last)
    const prev=prior.cases[key], next=fixed.cases[key]
    cases[key]=c.source==='channels'?comparePalette(c,native,prev,next,bars,spec,named,dynamic):
      compareGrid(c,native,prev,next,bars,spec.through,grid)
  }
  assert.deepEqual(Object.keys(prior.cases).sort(),[...seen.keys()].sort())
  assert.deepEqual(Object.keys(fixed.cases).sort(),[...seen.keys()].sort())
  const totals=Object.fromEntries(['channels','rounding','alphaBytes','operands'].map(key=>{
    const out=blank()
    for(const [id,c] of Object.entries(cases))if(id.startsWith(key+'/'))for(const f of Object.keys(out))out[f]+=c[f]
    return [key,out]
  }))
  return {fixture,prices,before,current,inputs:spec.siteInputs,sources:spec.sources,verificationStart:spec.verificationStart,through:spec.through,
    ...fixed.build,previous_runtime_sha256:prior.build.runtime_sha256,captures:spec.captures.length,repeats,cases,totals,named,dynamic,grid}
}

export function verifiedColorChannels(report,read,hash,rendererHash){
  if(!report||hash&&report.runtime_sha256!==hash||rendererHash&&report.renderer_sha256!==rendererHash)return
  try{
    const result=colorChannelsReport(read,report.current?.file)
    if(equal(report,result)&&result.repeats.every(r=>r.identical)&&Object.values(result.totals).every(c=>c.compared>0&&!c.differences))return result
  }catch{return}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const packaged=new URL('../testdata/',import.meta.url)
  const dir=existsSync(packaged)?packaged:new URL('../../testdata/',import.meta.url)
  const result=colorChannelsReport(name=>readFileSync(new URL(name,dir)),process.argv[3])
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n')
  console.log(result.totals)
}
