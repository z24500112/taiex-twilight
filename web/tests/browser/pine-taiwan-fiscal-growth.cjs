// node --experimental-strip-types web/tests/browser/pine-taiwan-fiscal-growth.cjs DIST REPORT [--before]
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input,verified,sha} = require('./pine-taiwan-market.cjs')
const {siteData} = require('./pine-taiwan-resolution-units.cjs')
const {withPineBrowser,executeChart} = require('./pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('./pine-logs.cjs')

const fixture='pine-tv-taiwan-fiscal-growth-20261129.json'
const fields=['REVENUE_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH','EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH']
const barKeys=['time','closeTime','open','high','low','close','volume']
const baseKeys=['base','growth','baseOn','growthOn','usd']
const sameBar=(a,b)=>a&&b&&barKeys.every(k=>a[k]===b[k])

async function exportRows(c){
  const bytes=gunzipSync(await verified(c))
  assert.equal(sha(bytes),c.csv_sha256,c.id)
  const lines=messagesFromCSV(bytes.toString('utf8')), rows=lines.map(x=>x.split('|'))
  assert.equal(rows.length,c.rows,c.id)
  if(c.source==='v6'){
    rows.forEach((r,i)=>{
      assert.deepEqual(r.slice(0,7),['YG',String(c.inputs.caseNo),c.ticker,c.period,'TWSE_DLY:2330',c.timeframe,String(i)])
      assert.equal(r.length,29)
    })
  }
  return {lines,rows}
}

function mainChart(rows){
  return rows.map(row=>Object.fromEntries(barKeys.map((key,i)=>[key,Number(row[7+i])])))
}

function compare(c,reference,run,native,site){
  const offset=c.source==='v6'?7:5
  const lines=pineMessages(run.logs,c.source==='v6'?/^YG\|/:/^AVAIL\|/)
  const got=lines.map(l=>l.split('|')), actualTime=new Map(got.map(a=>[Number(a[offset]),a]))
  assert.equal(actualTime.size,got.length,c.id)
  const index=new Map(site.map((b,i)=>[b.time,i])), eligible=[], differences=[], missingInputs=[]
  const metrics=Object.fromEntries(fields.map(f=>[f,Object.fromEntries(baseKeys.map(k=>[k,{same:0,missing:0,different:0}]))]))
  let equalMessages=0
  for(const [i,r] of reference.rows.entries()){
    const bar=native[i], pos=index.get(bar.time), other=actualTime.get(bar.time)
    const inputs=site.length===native.length && pos===i && site[0]?.time===native[0].time && sameBar(site[pos],bar) &&
      (!i || site[pos-1]?.time===native[i-1].time && site[pos-1]?.closeTime===native[i-1].closeTime)
    if(inputs)eligible.push(i)
    else missingInputs.push(i)
    if(other?.join('|')===reference.lines[i]){
      if(inputs)equalMessages++
    }else if(run.status==='model'){
      const columns=r.flatMap((x,j)=>other?.[j]===x?[]:[[j,other?.[j]??null]])
      differences.push([i,columns])
    }
    if(!inputs||!other||c.source!=='v6')continue
    for(const [f,field] of fields.entries())for(const [k,key] of baseKeys.entries()){
      const j=14+5*f+k, metric=metrics[field][key]
      if(other[j]!==r[j])metric.different++
      else{
        metric.same++
        if(r[j]==='~')metric.missing++
      }
    }
  }
  return {status:run.status,message:run.message??null,actualRows:got.length,eligible,missingInputs,
    equalMessages,differences,metrics:c.source==='v6'?metrics:undefined}
}

// These controls use the native EPS operands only. The derived percentage
// events come independently from the production endpoint in a test database.
// Limit the comparison to weeks for which both prior-year operands exist.
async function signedControl(page,c,spec,sources,exports,candles,data){
  const reference=exports.get(c.id), code=c.ticker.split(':')[1]
  const operands=exports.get('sign-'+code+'-1W').rows
  const bars=candles.get('1W/300'),market=await data.market(spec.chart,'1W')
  const receipt=spec.api['native-operands'],bytes=gunzipSync(await verified(receipt))
  assert.equal(sha(bytes),receipt.response_sha256)
  const queries=JSON.parse(bytes).filter(q=>q.ticker===c.ticker)
  assert.equal(queries.length,2)
  const events=[],starts=[]
  for(const [i,field] of fields.slice(1).entries()){
    const base=field.replace('_ONE_YEAR_GROWTH',''),column=5+i*2
    const points=operands.flatMap((r,n)=>r[column]==='~'?[]:[{time:bars[n].time+1,value:Number(r[column])}])
    events.push({kind:'financial',ticker:c.ticker,field:base,period:'FQ',dataset:{items:points,unit:'TWD/share'}})
    const q=queries.find(q=>q.field===field)
    assert.ok(q?.status===200&&q.body.unit==='percent')
    events.push({kind:'financial',ticker:c.ticker,field,period:'FQ',dataset:q.body})
    starts.push(q.body.items.find(p=>p.value!==null).time)
  }
  const run=await executeChart(page,sources[c.source],bars,market,false,[],[],events,'static',{},[],
    {initialInputs:c.inputs,logs:true,fullDiagnostic:true,calendars:data.calendars})
  const lines=pineMessages(run.logs,c.source==='signed'?/^BASE\|/:/^DENSE\|/)
  const first=bars.findIndex(b=>b.closeTime>Math.max(...starts))
  assert.ok(first>0)
  const differences=[]
  for(let n=first;n<bars.length;n++){
    assert.equal(Number(reference.rows[n][4]),bars[n].time)
    if(lines[n]!==reference.lines[n])differences.push([n,lines[n]??null])
  }
  return {id:c.id,source:c.source,api_sha256:receipt.response_sha256,status:run.status,first,
    compared:bars.length-first,differences}
}

async function main(){
  const [dist,out,...flags]=process.argv.slice(2)
  assert.ok(dist&&out&&flags.every(v=>v==='--before'))
  const bytes=await input(fixture), spec=JSON.parse(bytes), sources={}
  for(const [name,ref] of Object.entries(spec.sources))sources[name]=(await verified(ref)).toString('utf8')
  const stage=flags.includes('--before')?'before':'after'
  const api=spec.api[stage], apibytes=gunzipSync(await verified(api))
  assert.equal(sha(apibytes),api.response_sha256)
  const financials=JSON.parse(gunzipSync(await verified(spec.siteFinancials)))
  assert.equal(financials.cutoff,spec.through)
  assert.equal(financials.registered_overrides,0)
  const events=JSON.parse(apibytes).filter(q=>q.end===spec.through).map(q=>({kind:'financial',ticker:q.ticker,field:q.field,
    period:q.period,...(q.status===200?{dataset:q.body}:{error:{status:q.status,message:q.body.error}})}))
  const candles=new Map(), exports=new Map()
  for(const c of spec.captures){
    const ref=await exportRows(c)
    exports.set(c.id,ref)
    if(c.source!=='v6')continue
    const bars=mainChart(ref.rows)
    const window=c.timeframe+'/'+c.calculatedBars
    if(candles.has(window))assert.deepEqual(candles.get(window),bars,c.id+' host bars')
    else candles.set(window,bars)
    if(c.repeatOf)assert.equal(spec.captures.find(x=>x.id===c.repeatOf).csv_sha256===c.csv_sha256,c.byteIdentical)
  }
  const data=await siteData(spec)
  const report={fixture,fixture_sha256:sha(bytes),api,siteFinancials:spec.siteFinancials,cases:[],diagnostics:[],signedControls:[]}
  try{
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const c of [...spec.captures,...spec.diagnostics]){
        if(c.source==='signed'||c.source==='dense'){
          if(stage==='after')report.signedControls.push(await signedControl(page,c,spec,sources,exports,candles,data))
          continue
        }
        const market=await data.market(spec.chart,c.timeframe), bars=market.bars.slice(-(c.calculatedBars??12))
        const initialInputs={...c.inputs,...(c.calculatedBars&&{'@pine/calc_bars_count':c.calculatedBars})}
        const go=candles=>executeChart(page,sources[c.source],candles,market,false,[],[],events,'static',{},[],
          {initialInputs,logs:true,fullDiagnostic:true,calendars:data.calendars})
        const local=await go(market.bars)
        if(c.source==='strict'){
          report.diagnostics.push({...c,actual:local.message??null,matched:local.status==='diagnostic'&&local.message===c.message})
          continue
        }
        const ref=exports.get(c.id), controls=candles.get(c.timeframe+'/'+c.calculatedBars)
        if(c.source==='operands')assert.deepEqual(ref.rows.map(r=>Number(r[5])),controls.map(b=>b.time),c.id)
        const site=compare(c,ref,local,controls,bars)
        const native=bars.length===controls.length&&bars.every((b,i)=>sameBar(b,controls[i]))?
          site:compare(c,ref,await go(controls),controls,controls)
        report.cases.push({id:c.id,csv_sha256:c.csv_sha256,site,native})
      }
    })
  }finally{data.close()}
  await writeFile(out,JSON.stringify(report)+'\n')
  const sum=f=>report.cases.reduce((n,c)=>n+f(c.site),0)
  console.log(JSON.stringify({exports:report.cases.length,models:sum(s=>Number(s.status==='model')),sameChartBars:sum(s=>s.eligible.length),
    matchedMessages:sum(s=>s.equalMessages),diagnostics:report.diagnostics.filter(d=>d.matched).length}))
  // Publish every discrepancy; use a non-zero exit for the still-open parity run.
  if(report.cases.some(c=>c.site.equalMessages!==exports.get(c.id).rows.length||c.native.equalMessages!==exports.get(c.id).rows.length)||
    report.diagnostics.some(d=>!d.matched)||report.signedControls.some(c=>c.differences.length||!c.compared))process.exitCode=1
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
