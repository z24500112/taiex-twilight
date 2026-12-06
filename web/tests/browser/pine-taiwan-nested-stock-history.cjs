const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {sameBar,byTime}=require('./pine-taiwan-financial-precision.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const volume=require('./pine-taiwan-signed-volume.cjs')

const fixture='pine-tv-taiwan-nested-history-20261128.json'
async function data(){
  const raw=await input(fixture),spec=JSON.parse(raw),signed=await volume.data()
  assert.equal(spec.signedFixture.file,volume.fixture)
  assert.equal(spec.signedFixture.sha256,sha(signed.raw))
  for(const key of ['through','session','chartType','layout','timezone','adjustForDividends'])assert.equal(spec[key],signed.spec[key])
  const sources={},captures=new Map(),markets=new Map(signed.nativeMarkets)
  for(const [key,source] of Object.entries(spec.sources))sources[key]=(await verified(source)).toString('utf8')
  for(const [symbol,archive] of signed.archives)markets.set(volume.key(symbol,'1D'),[...archive.days.values()].map(d=>d.bar))
  for(const ref of spec.captures){
    const rows=await volume.observations(ref,spec.titles[ref.titles])
    captures.set(ref.id,rows)
    const market=byTime(markets.get(volume.key(ref.symbol,ref.timeframe)))
    assert.ok(rows.every(r=>sameBar(r.bar,market.get(r.bar.time))),ref.id)
    if(ref.repeatOf){
      const original=(ref.titles==='signed'?signed.spec:spec).captures.find(c=>c.id===ref.repeatOf)
      assert.equal(ref.csv_sha256===original.csv_sha256,ref.byteIdentical)
      assert.equal(spec.sources[ref.source].sha256,(ref.titles==='signed'?signed.spec:spec).sources[original.source].sha256)
    }
  }
  return {spec,raw,sources,captures,markets,signed}
}

async function execute(page,state,ref,lane){
  const {signed,spec,markets,sources}=state
  const barsFor=(symbol,frame)=>{
    const key=volume.key(symbol,frame)
    return lane==='native'?markets.get(key):signed.feeds.get(key).bars
  }
  const key=volume.key(ref.symbol,ref.timeframe),{bars,...market}=signed.feeds.get(key)
  const feeds=[...new Set([ref.timeframe,'1'])].map(frame=>({
    ...signed.feeds.get(volume.key(ref.requested,frame)),bars:barsFor(ref.requested,frame),
  }))
  return executeChart(page,sources[ref.source],barsFor(ref.symbol,ref.timeframe),market,false,
    spec.titles[ref.titles],feeds,[],'static',{},[],{libraries:signed.libs,calendars:signed.calendars,reads:true,seriesTitles:true,fullDiagnostic:true,timeout:120_000,
      plotRange:[ref.first,ref.last]})
}

// A time grid establishes an index independently of any value plotted by the
// worker. The OHLCV check is local to each operand. CVD needs the complete
// signed-minute sequence back to the daily reset, including its starting side.
function historyInputs(state,ref){
  if(ref.titles==='signed')return volume.eligibleInputs(state.signed,state.signed.spec.captures.find(c=>c.id===ref.repeatOf))
  const {spec,captures,markets,signed}=state,rows=captures.get(ref.id)
  const titles=spec.titles[ref.titles],selected=new Map(titles.map(t=>[t,[]]))
  const unmatched={},firstUnmatched={}
  const depth=ref.lastOrdinal+1
  function history(symbol){
    const key=volume.key(symbol,ref.timeframe),native=markets.get(key),site=signed.feeds.get(key).bars
    const n0=Math.max(0,native.length-depth),s0=Math.max(0,site.length-depth)
    let equalUntil=0
    while(n0+equalUntil<native.length && s0+equalUntil<site.length){
      const n=native[n0+equalUntil],s=site[s0+equalUntil]
      if(n.time!==s.time||n.closeTime!==s.closeTime)break
      equalUntil++
    }
    return {native,site,n0,s0,equalUntil}
  }
  const chart=history(ref.symbol),target=ref.requested===ref.symbol?chart:history(ref.requested)
  function at(h,time){
    const n=volume.lowerBound(h.native,time),s=volume.lowerBound(h.site,time),nb=h.native[n],sb=h.site[s]
    const present=n>=h.n0&&s>=h.s0&&nb?.time===time&&sb?.time===time&&!nb.forming&&!sb.forming
    return {n,s,nb,present,same:present&&sameBar(nb,sb),index:present&&n-h.n0===s-h.s0&&n-h.n0<h.equalUntil}
  }
  for(const row of rows){
    const t=row.bar.time,host=at(chart,t),peer=at(target,t)
    const matches=host.same&&peer.same&&row.values[4]===t&&peer.nb.closeTime===row.values[5]&&peer.nb.volume===row.values[6]
    const allow=[host.same&&host.index,host.same,host.same,host.same,matches,matches,matches,matches&&peer.index]
    if(ref.titles==='ordinary'){
      allow.push(matches,matches,matches&&peer.index)
    }else{
      let direction=matches&&volume.sharesDirection(target.native,target.site,peer.n,peer.s)
      if(direction&&ref.source==='libdelta'){
        const taipeiDay=time=>Math.floor((time+8*3_600_000)/86_400_000)
        const date=taipeiDay(t)
        let n=peer.n,s=peer.s
        while(n>=0&&s>=0&&taipeiDay(target.native[n].time)===date){
          if(!sameBar(target.native[n],target.site[s])){direction=false;break}
          n--;s--
        }
        direction=direction&&n>=0&&s>=0&&target.native[n].time===target.site[s].time&&
          volume.sharesDirection(target.native,target.site,n+1,s+1)
      }
      allow.push(direction,direction,direction)
    }
    for(const [i,title] of titles.entries()){
      if(allow[i])selected.get(title).push(row)
      else {unmatched[title]=(unmatched[title]??0)+1;firstUnmatched[title]??=t}
    }
  }
  return {selected,inputs:{eligible:Object.fromEntries([...selected].map(([t,r])=>[t,r.map(row=>row.bar.time)])),unmatched,firstUnmatched}}
}

function entry(state,ref,native,site){
  const {selected,inputs}=historyInputs(state,ref),titles=state.spec.titles[ref.titles],rows=state.captures.get(ref.id)
  return {id:ref.id,csv_sha256:ref.csv_sha256,source_sha256:state.spec.sources[ref.source].sha256,inputs,
    native:volume.compare(native,titles,rows),site:volume.compare(site,titles,rows),sameInputs:volume.compare(site,titles,rows,selected)}
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out,'Pass a preview directory and report path')
  const state=await data(),report={fixture,fixture_sha256:sha(state.raw),cases:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    for(const ref of state.spec.captures){
      const native=await execute(page,state,ref,'native'),site=await execute(page,state,ref,'site')
      report.cases.push(entry(state,ref,native,site))
    }
  })
  report.totals=volume.totals(report.cases)
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.cases.some(c=>[c.native,c.sameInputs].some(r=>r.status!=='model'||r.differences)))process.exitCode=1
}
module.exports={fixture,data,execute,entry}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
