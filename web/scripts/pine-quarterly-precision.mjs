import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {gunzipSync} from 'node:zlib'
import {messagesFromCSV} from '../tests/browser/pine-logs.cjs'

const receipt='pine-site-taiwan-quarterly-precision-20261203.json'
const receiptHash='fc763e82cb2300eb0904f02fb7012b0fb05fffc2b1587ab3557a314406b5b1c6'
const digest=data=>createHash('sha256').update(data).digest('hex')
const frameList=['1D','1W','1M','1','5','10','15','30','60']
const body=({runtime_sha256,renderer_sha256,...rest})=>rest

// The stock page view comes from the build the financial regressions were
// replayed on, or from a later build whose replay and view bodies, without
// their build hashes, are the ones recorded on that build.
function sameStockPage(report,view,proof,regressions){
  if(view.renderer_sha256===regressions.renderer_sha256)return true
  const later=proof.rebound
  return later?.previous_renderer_sha256===regressions.renderer_sha256 && view.renderer_sha256===later.renderer_sha256 &&
    digest(JSON.stringify(body(report)))===later.replay_body_sha256 && digest(JSON.stringify(body(view)))===later.workspace_body_sha256
}

function correctedPair(previous,current,symbol,time,values){
  const onPoint=d=>d.symbol===symbol && d.time===time
  const fields=previous.differences.filter(onPoint).map(d=>[d.field,d.native])
  return same(fields,[['value',values[0]],['fractionalResidual',values[1]]]) && !current.differences.some(onPoint)
}

export function verifyQuarterlyPrecision(report,view,read){
  const bytes=read(receipt,receiptHash)
  if(!report || !view || !bytes)return
  const proof=JSON.parse(bytes)
  const load=ref=>{
    const data=read(ref.file,ref.sha256)
    if(data)return JSON.parse(ref.file.endsWith('.gz')?gunzipSync(data):data)
  }
  if(digest(JSON.stringify(report))!==proof.replay.observation_sha256 || digest(JSON.stringify(view))!==proof.workspace.observation_sha256 ||
      !same(report.native,proof.native) || !same(report.site,proof.site) || report.runtime_sha256!==view.runtime_sha256 ||
      report.verificationStart!==proof.verificationStart || report.through!==proof.through)return
  const native=load(proof.native), site=load(proof.site), before=load(proof.before), history=load(proof.historyAfter), regressions=load(proof.regressions)
  if(!native || !site || !before || !history || !regressions || native.version!==6 || !same(native.previous,site.native) ||
      !same(native.source,report.source) || !read(native.source.file,native.source.sha256) ||
      !sameStockPage(report,view,proof,regressions) || !same(report.cases.map(c=>c.timeframe),frameList))return
  const data=load(site.api), archive=load(native.exports)
  if(!data || !archive || native.captures.some(c=>typeof archive[c.csv_sha256]!=='string' || digest(archive[c.csv_sha256])!==c.csv_sha256))return

  // Verify the native fractional input independently of the plotted string.
  // A correction must remove both original differences on every chart.
  const daily=native.captures.find(c=>c.timeframe==='1D'&&c.tag==='QP')
  const rows=messagesFromCSV(archive[daily.csv_sha256]).map(m=>m.split('|'))
  const quarters=[]
  for(const r of rows.filter(r=>r[0]==='QPR')){
    const key=/^FUND:(TWSE|TPEX);(\d+);((?:BASIC|DILUTED)_SHARES_OUTSTANDING)_FQ$/.exec(r[4])
    if(!key)continue
    const q=data.find(q=>q.ticker===key[1]+':'+key[2] && q.field===key[3] && q.period==='FQ' && q.end===proof.through)
    if(q?.status!==200 || q.body.unit!=='shares')return
    const series=new Map(r[5].split(';').map(point=>{const [time,v,residual]=point.split('~');return [Number(time),[v,residual]]}))
    for(const p of q.body.items.filter(p=>Number.isFinite(p.value)&&!Number.isInteger(p.value))){
      const pair=series.get(p.time)
      if(!pair || p.value===Number(pair[0]))return
      quarters.push({id:r[4],ticker:q.ticker,field:q.field,time:p.time,values:pair})
    }
  }
  if(quarters.length!==9 || view.charts.length!==3)return
  for(const [i,c] of report.cases.entries()){
    const prior=before.cases[i]
    if(c.status!=='model' || !same(c.sources.series,prior.sources.series) || c.literals.checks!==8 || c.literals.differences.length ||
       c.sources.checks!==prior.sources.checks || c.financial.checks!==prior.financial.checks)return
    if(i<3 && (view.charts[i].normalizedLogs_sha256!==c.siteLogs_sha256 || view.charts[i].native_csv_sha256!==c.csv_sha256 ||
               view.charts[i].siteRows!==c.siteRows))return
    const direct=i<3 ? messagesFromCSV(archive[c.csv_sha256]).map(m=>m.split('|')).filter(r=>r[0]==='QPF') : undefined
    for(const q of quarters){
      if(!correctedPair(prior.sources,c.sources,q.id,q.time,q.values))return
      if(direct){
        const events=direct.filter(r=>r[10]===q.ticker && r[11]===q.field && r[12]===q.values.join('~'))
        if(events.length!==1)return
        const time=Number(events[0][3])
        if(!c.financial.matchingHosts.includes(time) || !correctedPair(prior.financial,c.financial,q.ticker+' '+q.field,time,q.values))return
      }
    }
  }
  const closes=history.cases.find(c=>c.tag==='QH' && c.timeframe==='1D')
  if(!closes?.series.length)return
  return {quarters:quarters.length,frames:report.cases.length,runtime:report.runtime_sha256,renderer:view.renderer_sha256,
    remainingCloses:closes.differences.filter(d=>d.field==='close').reduce((n,d)=>n+d.dates.length,0),
    remaining:report.cases.some(c=>c.sources.differences.length || c.sources.series.some(s=>s.missing.length||s.extra.length) ||
      c.financial.differences.length || c.financial.missing.length || c.financial.extra.length),
    // What remains, exactly, for a release exception to name.
    closeDifferences:closes.differences.filter(d=>d.field==='close').map(({id,native,site,dates})=>({id,native,site,dates})),
    remainingCases:report.cases.map(c=>({timeframe:c.timeframe,sources:c.sources.differences,
      sourceGaps:c.sources.series.filter(s=>s.missing.length||s.extra.length),
      financial:{differences:c.financial.differences,missing:c.financial.missing,extra:c.financial.extra}}))}
}
