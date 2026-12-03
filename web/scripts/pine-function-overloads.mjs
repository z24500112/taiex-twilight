import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'
import {fields,observations} from '../tests/browser/pine-function-logs.cjs'

const fixture='pine-tv-taiwan-function-history-20261203.json'
const nativeHash='26f8546e6fb7c0b257b45f522d5690482717591ff829053d29218ef5c7112aee'
const hourlyRef={file:'pine-tv-taiwan-function-history-20261203-hourly.json',sha256:'bc69d29dfee07d6ef20975661a728335ee3e059658cf84dcfb575bcd0b47baf8'}
const beforeFile='pine-site-taiwan-function-history-20261203-before.json.gz'
const beforeHash='1ce6f0e78fd6017f4e72d30ba037ef6239cb45117f9bb9dac1e2cd4ea98d8f39'
const frames=['1D','1W','1M','1','5','10','15','30','60']
const histories=new Set(['FCH','FSH'])
const sha=data=>createHash('sha256').update(data).digest('hex')
const logHash=lines=>sha(JSON.stringify(lines))

function matches(result,observed,compared,excluded){
  if(result?.status!=='model' || result.mismatches?.length!==0 || result.extra?.length!==0 ||
     !same(result.compared,compared) || !same(result.excluded,excluded))return false
  const stats={}
  let checks=0,missing=0
  for(const time of compared){
    const {bar,values}=observed.get(time)
    for(const [name,value] of [['plot(close)',bar.close],...fields.map(f=>['host.'+f,bar[f]]),...values]){
      const s=stats[name]??={checks:0,missing:0,firstValid:null,differences:0}
      s.checks++
      checks++
      if(value==='na'){s.missing++;missing++}
      else s.firstValid??=time
    }
  }
  return result.checks===checks && result.missing===missing && same(result.stats,stats)
}

// The original stock-feed replay records all seven independent fields on
// every differing bar. Reuse that feed for each subsequent native export,
// including those where TradingView returned different market inputs.
function stockInputs(observed,differences){
  const changes=new Map(differences.map(d=>[d.time,d]))
  const inputs=new Map()
  for(const [time,{bar}] of observed){
    const d=changes.get(time)
    const reason=d?.fields.find(f=>['absent','forming','missing'].includes(f))
    inputs.set(time,{site:d?d.site:bar,reason})
  }
  return inputs
}

function compareStockInputs(observed,inputs){
  const differences=[]
  for(const [time,{bar}] of observed){
    const {site,reason}=inputs.get(time)
    const unequal=reason?[reason]:fields.filter(f=>bar[f]!==site[f])
    if(unequal.length)differences.push({time,fields:unequal,site})
  }
  return differences
}

function recordedOutputsMatch(entry,view,observed,lines,included,excluded){
  const times=[...observed.keys()],keep=new Set(included)
  const eligible=lines.filter((_,i)=>keep.has(times[i]))
  return matches(entry.native,observed,times,[]) && entry.native.inputDifferences?.length===0 &&
    entry.native.rows===lines.length && entry.native.log_sha256===logHash(lines) &&
    matches(entry.site,observed,included,excluded) && entry.site.rows===view.rows &&
    view.sha256===entry.site.log_sha256 && view.matchedRows===included.length && view.matched_sha256===logHash(eligible)
}

export function verifyFunctionOverloads(report,workspace,read){
  if(!report || !workspace || report.fixture!==fixture || report.fixture_sha256!==nativeHash ||
     workspace.fixture!==fixture || workspace.fixture_sha256!==nativeHash || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
     workspace.runtime_sha256!==report.runtime_sha256 || !/^[a-f0-9]{64}$/.test(workspace.renderer_sha256))return
  if(!same(report.hourly,hourlyRef) || !same(workspace.hourly,hourlyRef))return
  const manifest=read(fixture,nativeHash),prior=read(beforeFile,beforeHash),repeatManifest=read(hourlyRef.file,hourlyRef.sha256)
  if(!manifest || !prior || !repeatManifest)return
  const spec=JSON.parse(manifest),before=JSON.parse(gunzipSync(prior)),hourly=JSON.parse(repeatManifest)
  const raw=read(spec.exports.file,spec.exports.sha256),repeated=read(hourly.exports.file,hourly.exports.sha256)
  if(!raw || !repeated || !read(spec.site.file,spec.site.sha256) || !same(report.site,spec.site) || !same(workspace.site,spec.site) ||
     spec.chart!==workspace.nativeChart || workspace.siteChart!=='TWSE:2330' || spec.verificationStart!==report.verificationStart ||
     spec.through!==report.through || workspace.through!==spec.through || workspace.verificationStart!==spec.verificationStart ||
     !same(Object.keys(spec.sources),['FCH','FSH','FOR','FOB','FOG']) || spec.captures.length!==50)return
  if(!same(hourly.fixture,{file:fixture,sha256:nativeHash}) || !same(hourly.captures.map(c=>c.tag),['FCH','FOR','FCH']) ||
     hourly.captures.some(c=>c.timeframe!=='60') || hourly.captures[0].csv_sha256!==hourly.captures.at(-1).csv_sha256)return
  const archive={...JSON.parse(gunzipSync(raw)),...JSON.parse(gunzipSync(repeated))}
  const distinct=new Map([...spec.captures,...hourly.captures].map(c=>[c.csv_sha256,c]))
  if(report.cases?.length!==distinct.size || workspace.charts?.length!==distinct.size || before.fixture_sha256!==nativeHash ||
     before.cases?.length!==45)return
  const entries=new Map(report.cases.map(c=>[c.csv_sha256,c])),views=new Map(workspace.charts.map(c=>[c.native_csv_sha256,c]))
  const previous=new Map(before.cases.map(c=>[c.csv_sha256,c]))
  let nativeChecks=0,siteChecks=0,siteRows=0,excludedRows=0,failedBefore=0
  const independent=new Map(),originalHourly=new Map()
  const repeat={captures:hourly.captures.length,changes:[],nativeChecks:0,siteChecks:0,siteRows:0,excludedRows:0}
  for(const [tag,source] of Object.entries(spec.sources)){
    if(!read(source.file,source.sha256))return
    const captures=spec.captures.filter(c=>c.tag===tag)
    if(!same(captures.map(c=>c.timeframe),[...frames,'1D']) || captures[0].csv_sha256!==captures.at(-1).csv_sha256)return
    for(const c of [...distinct.values()].filter(c=>c.tag===tag)){
      const entry=entries.get(c.csv_sha256),view=views.get(c.csv_sha256),old=previous.get(c.csv_sha256)
      const csv=archive[c.csv_sha256]
      if(typeof csv!=='string' || sha(csv)!==c.csv_sha256 || entry?.tag!==tag || entry.timeframe!==c.timeframe ||
         entry.csv_sha256!==c.csv_sha256 || view?.tag!==tag || view.timeframe!==c.timeframe || view.native_csv_sha256!==c.csv_sha256 ||
         view.source_sha256!==source.sha256 || (old && (old.tag!==tag || old.timeframe!==c.timeframe)))return
      const lines=messagesFromCSV(csv),market={symbol:spec.chart,timeframe:c.timeframe}
      if(lines.length!==entry.rows || entry.rows!==c.rows || !lines.every(l=>l.startsWith([tag,spec.chart,c.timeframe,''].join('|'))) ||
         typeof entry.site?.log_sha256!=='string')return
      const observed=observations(lines,tag,market,true),times=[...observed.keys()]
      if(times[0]!==c.first || times.at(-1)!==c.last || times.some((t,i)=>{
        const day=new Date(t+28800000).toISOString().slice(0,10)
        return day<spec.verificationStart || day>spec.through || i>0&&t<=times[i-1]
      }))return
      if(tag==='FCH' && old)independent.set(c.timeframe,stockInputs(observed,old.site.inputDifferences))
      const inputs=independent.get(c.timeframe)
      if(!inputs || !same(times,[...inputs.keys()]))return
      const differences=compareStockInputs(observed,inputs)
      if(!same(entry.site.inputDifferences,differences))return
      if(c.timeframe==='60' && old)originalHourly.set(tag,observed)
      if(!old){
        const original=originalHourly.get(tag)
        if(!original || c.timeframe!=='60')return
        for(const [time,{bar,values}] of observed){
          const first=original.get(time)
          const changedFields=fields.filter(f=>bar[f]!==first.bar[f])
          const changedOutputs=[...values.keys()].filter(key=>values.get(key)!==first.values.get(key))
          if(changedFields.length || changedOutputs.length)repeat.changes.push({tag,time,fields:changedFields,outputs:changedOutputs})
        }
      }
      // Stateful programs use only the identical prefix from their very first
      // bar. The three overload programs depend only on the current candle.
      const different=new Set(differences.map(d=>d.time))
      const first=times.findIndex(t=>different.has(t))
      const usable=times.map((t,i)=>!different.has(t)&&(!histories.has(tag)||first<0||i<first))
      const included=times.filter((_,i)=>usable[i]),excluded=times.filter((_,i)=>!usable[i])
      if(!recordedOutputsMatch(entry,view,observed,lines,included,excluded))return
      if(!old){
        repeat.nativeChecks+=entry.native.checks
        repeat.siteChecks+=entry.site.checks
        repeat.siteRows+=included.length
        repeat.excludedRows+=excluded.length
        continue
      }
      if(histories.has(tag)){
        if(!same(old.native,entry.native) || !same(old.site,entry.site))return
      }else{
        if(![old.native,old.site].every(r=>r.status==='diagnostic' && r.diagnostic.includes('無法判定函式 classify() 的覆載')))return
        failedBefore++
      }
      nativeChecks+=entry.native.checks
      siteChecks+=entry.site.checks
      siteRows+=included.length
      excludedRows+=excluded.length
    }
  }
  return {runtime:report.runtime_sha256,renderer:workspace.renderer_sha256,frames:frames.length,failedBefore,nativeChecks,siteChecks,siteRows,excludedRows,repeat}
}

export function verifyMethodDispatch(report,workspace,read){
  const file='pine-tv-taiwan-method-dispatch-20261203.json'
  const manifestHash='bf2ea053638c085660b9dbee2d1071ebf38e28834ac751adfc702ee738325f26'
  if(report?.fixture!==file || report.fixture_sha256!==manifestHash || workspace?.fixture!==file ||
     workspace.fixture_sha256!==manifestHash || !/^[a-f0-9]{64}$/.test(report.runtime_sha256) ||
     workspace.runtime_sha256!==report.runtime_sha256 || !/^[a-f0-9]{64}$/.test(workspace.renderer_sha256))return
  const raw=read(file,manifestHash)
  const prior=read('pine-site-taiwan-method-dispatch-20261203-before.json.gz','768d40f3c83e5e84da92c7b6316cb0baec53424fa90668f9fac745cad02358eb')
  if(!raw || !prior)return
  const spec=JSON.parse(raw),baseline=JSON.parse(gunzipSync(prior)),logs=read(spec.exports.file,spec.exports.sha256)
  if(!logs || !read(spec.site.file,spec.site.sha256) || baseline.fixture_sha256!==manifestHash ||
     ![baseline,report,workspace].every(r=>same(r.site,spec.site) && r.verificationStart===spec.verificationStart && r.through===spec.through) ||
     workspace.nativeChart!==spec.chart || workspace.siteChart!=='TWSE:2330')return
  const archive=JSON.parse(gunzipSync(logs))
  const tags=Object.keys(spec.sources)
  const chartCount=tags.length*frames.length
  if(!same(tags,['MOD','MOB','MOC']) || workspace.charts?.length!==chartCount ||
     report.cases?.length!==chartCount || baseline.cases?.length!==chartCount)return
  const totals={nativeChecks:0,siteChecks:0,siteRows:0,excludedRows:0,priorNativeDifferences:0,priorSiteDifferences:0}
  let index=0
  for(const [tag,source] of Object.entries(spec.sources)){
    if(!read(source.file,source.sha256))return
    const captures=spec.captures.filter(c=>c.tag===tag)
    if(!same(captures.map(c=>c.timeframe),[...frames,'1D']) || captures.at(-1).csv_sha256!==captures[0].csv_sha256)return
    for(const c of captures.slice(0,-1)){
      const entry=report.cases[index],old=baseline.cases[index],view=workspace.charts[index++],csv=archive[c.csv_sha256]
      if(typeof csv!=='string' || sha(csv)!==c.csv_sha256 || ![old,entry,view].every(r=>r?.tag===tag && r.timeframe===c.timeframe) ||
         old.csv_sha256!==c.csv_sha256 || entry.csv_sha256!==c.csv_sha256 || view.native_csv_sha256!==c.csv_sha256 ||
         view.source_sha256!==source.sha256 || entry.rows!==c.rows || old.rows!==c.rows)return
      const lines=messagesFromCSV(csv),observed=observations(lines,tag,{symbol:spec.chart,timeframe:c.timeframe},true)
      const times=[...observed.keys()]
      if(times.length!==c.rows || times[0]!==c.first || times.at(-1)!==c.last || times.some((time,i)=>{
        const date=new Date(time+28800000).toISOString().slice(0,10)
        return date<spec.verificationStart || date>spec.through || i>0 && time<=times[i-1]
      }))return
      // These three programs depend only on the current bar. Use the stored
      // independent feed for this particular export, including revised hours.
      const differences=old.site.inputDifferences
      if(!same(entry.site?.inputDifferences,differences) || !same(compareStockInputs(observed,stockInputs(observed,differences)),differences))return
      const different=new Set(differences.map(d=>d.time))
      const included=times.filter(t=>!different.has(t)),excluded=times.filter(t=>different.has(t))
      if(!same(included,old.site.compared) || !same(excluded,old.site.excluded) || !same(old.native.compared,times) ||
         !old.native.mismatches.length || !old.site.mismatches.length || !recordedOutputsMatch(entry,view,observed,lines,included,excluded))return
      totals.nativeChecks+=entry.native.checks
      totals.siteChecks+=entry.site.checks
      totals.siteRows+=included.length
      totals.excludedRows+=excluded.length
      totals.priorNativeDifferences+=old.native.mismatches.length
      totals.priorSiteDifferences+=old.site.mismatches.length
    }
  }
  return {runtime:report.runtime_sha256,renderer:workspace.renderer_sha256,frames:frames.length,charts:chartCount,...totals}
}
