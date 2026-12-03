// node --experimental-strip-types scripts/pine-taiwan-strategy-account.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {sameBar,record,totals} = require('./pine-taiwan-earnings.cjs')
const {parseTrades,localTradeTime} = require('./pine-taiwan-legacy-stop-limit.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {withPineBrowser,executeChart} = require('../web/tests/browser/pine-test-browser.cjs')

async function source(ref){
  const bytes=await input(ref.program)
  assert.equal(sha(bytes),ref.source_sha256)
  return bytes.toString('utf8')
}
async function csv(ref){
  const packed=await input(ref.file),raw=gunzipSync(packed)
  assert.equal(sha(packed),ref.packed_sha256)
  assert.equal(sha(raw),ref.csv_sha256)
  return raw
}
async function rowsOf(ref){
  const prefix=Array(ref.leadingPlots??1).fill('Plot')
  const rows=await capture({...ref,columns:[...prefix,...ref.columns]})
  return rows.map(({bar,values})=>{
    assert.deepEqual(values.slice(0,prefix.length),prefix.map(()=>null))
    return {bar,values:values.slice(prefix.length)}
  })
}
const equal=(actual,expected)=>actual===expected||typeof actual==='number'&&typeof expected==='number'&&Math.abs(actual-expected)<=1e-10
const sameTitles=(titles,columns)=>Array.isArray(titles)&&titles.length===columns.length&&columns.every((name,i)=>titles[i]===name)

function chartPlots(columns,run){
  const seen=new Map()
  return columns.map(title=>{
    const occurrence=seen.get(title)??0
    seen.set(title,occurrence+1)
    const points=run.series?run.series.filter((_,i)=>run.seriesTitles[i]===title)[occurrence]:run.plots[title]
    return {key:occurrence?title+'#'+(occurrence+1):title,values:new Map(points?.map(p=>[p.time,p.value]))}
  })
}
async function replay(page,ref,market,bars,rows,trades,code){
  const duplicateTitles=new Set(ref.columns).size!==ref.columns.length
  const run=await executeChart(page,code,bars,market,true,ref.columns,[],[],'static',{},[],{fullDiagnostic:true,series:duplicateTitles,seriesTitles:duplicateTitles})
  if(run.status!=='model')return {status:run.status,message:run.message}
  const matches=['positions','history'].includes(ref.kind)?(a,b)=>a===b:equal
  const plots=chartPlots(ref.columns,run)
  const checks={},tradeChecks={}
  for(const {bar,values} of rows){
    for(const [i,plot] of plots.entries()){
      record(checks,plot.key,bar.time,values[i],plot.values.get(bar.time),matches)
    }
  }
  const index=new Map(bars.map((b,i)=>[b.time,i]))
  record(tradeChecks,'count',bars.at(-1).time,trades.length,run.fills.length)
  for(const [i,expected] of trades.entries()){
    const t=run.fills[i],actual={side:t?.side,open:t?.open,qty:t?.qty,entryId:t?.entry?.id,entryDate:localTradeTime(t?.entry?.time),
      entryPrice:t?.entry?.price,exitId:t?.exit?.id,exitDate:localTradeTime(t?.exit?.time),exitPrice:t?.exit?.price,
      duration:index.get(t?.open?bars.at(-1).time:t?.exit?.time)-index.get(t?.entry?.time),pnl:t?.pnl,commission:t?.commission}
    for(const [key,value] of Object.entries(expected))record(tradeChecks,key,i+1,value,actual[key],matches)
  }
  return {status:run.status,...(duplicateTitles&&{seriesTitles:run.seriesTitles}),checks,tradeChecks,
    totals:totals(Object.values(checks)),ledger:totals(Object.values(tradeChecks))}
}

async function main(){
  const [dist,out,variant]=process.argv.slice(2)
  assert.ok(dist&&out)
  assert.ok(!variant||['fees','sizing','positions'].includes(variant))
  const fixture='pine-tv-taiwan-strategy-'+(variant??'account')+'-20261127.json'
  const bytes=await input(fixture),f=JSON.parse(bytes),siteBytes=await input(f.site.file)
  assert.equal(sha(siteBytes),f.site.sha256)
  const feed=await siteFeed(JSON.parse(siteBytes))
  try{
    const market={symbol:f.symbol,timeframe:f.timeframe,session:f.session,symbolInfo:await feed.lookupSymbolInfo(f.symbol)}
    const control=f.captures.find(ref=>ref.columns[0]==='End')
    const bars=(await rowsOf(control)).map(({bar,values:[closeTime,volume]})=>({...bar,closeTime,volume}))
    const local=(await feed.loadRange(market,{})).filter(b=>b.time>=control.first&&b.time<=control.last)
    assert.equal(local.length,bars.length)
    assert.ok(bars.every((bar,i)=>sameBar(bar,local[i])&&!local[i].forming),'Strategy state requires the full matching OHLCV history')
    const report={fixture,fixture_sha256:sha(bytes),site:f.site,bars:local.length,first:control.first,last:control.last,cases:[]}
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      for(const ref of f.captures){
        const rows=await rowsOf(ref),code=await source(ref),trades=parseTrades(await csv(ref.trades),'day',!!variant)
        assert.equal(rows.length,bars.length)
        for(const [i,{bar,values}] of rows.entries()){
          assert.ok(Object.entries(bar).every(([k,v])=>bars[i][k]===v))
          assert.deepEqual(values.slice(0,2),[ref.version<4?bars[i].time:bars[i].closeTime,bars[i].volume])
        }
        if(ref.repeat)assert.deepEqual(await csv(ref.repeat),await csv(ref))
        if(ref.trades.repeat)assert.deepEqual(await csv(ref.trades.repeat),await csv(ref.trades))
        const native=await replay(page,ref,market,bars,rows,trades,code)
        const independent=await replay(page,ref,market,local,rows,trades,code)
        report.cases.push({program:ref.program,version:ref.version,kind:ref.kind,native,independent})
      }
      report.diagnostics=[]
      for(const ref of [f.diagnostic,...f.field_diagnostics??[]].filter(Boolean)){
        const expected=ref.errors.map(e=>'第 '+e.line+' 行，第 '+e.column+' 欄：'+e.message).join('\n')
        const timeframe=ref.timeframe??market.timeframe
        const run=await executeChart(page,await source(ref),timeframe===market.timeframe?local:[],{...market,timeframe},
          true,[],[],[],'static',{},[],{fullDiagnostic:true})
        report.diagnostics.push({program:ref.program,timeframe,status:run.status,prepared:run.prepared,message:run.message,
          matched:run.status==='diagnostic'&&run.prepared===false&&(ref.firstOnly?run.message?.split('\n')[0]:run.message)===expected})
      }
      if(f.literal_probes){
        report.literalProbes=[]
        for(const ref of f.literal_probes){
          const code=await source(ref),result={program:ref.program,version:ref.version,time:ref.time}
          for(const [lane,inputBars] of Object.entries({native:bars,independent:local})){
            assert.equal(inputBars.at(-1).time,ref.time)
            const run=await executeChart(page,code,inputBars,market,false,ref.columns,[],[],'static',{},[],{series:true,seriesTitles:true,fullDiagnostic:true})
            const values=run.status==='model'?chartPlots(ref.columns,run).map(plot=>plot.values.get(ref.time)):undefined
            result[lane]={status:run.status,seriesTitles:run.seriesTitles,values,message:run.message,
              matched:sameTitles(run.seriesTitles,ref.columns)&&!!values&&ref.values.every((v,i)=>values[i]===v)}
          }
          report.literalProbes.push(result)
        }
      }
    })
    report.totals=Object.fromEntries(['native','independent'].map(lane=>[lane,Object.fromEntries(['totals','ledger'].map(key=>
      [key,totals(report.cases.filter(c=>c[lane].status==='model').map(c=>c[lane][key]))]))]))
    report.passed=report.diagnostics.every(d=>d.matched)&&report.cases.every(c=>['native','independent'].every(k=>c[k].status==='model'&&c[k].totals.differences===0&&c[k].ledger.differences===0))
    if(variant==='sizing')report.passed&&=report.cases.every((c,i)=>['native','independent'].every(k=>sameTitles(c[k].seriesTitles,f.captures[i].columns)))
    if(report.literalProbes)report.passed&&=report.literalProbes.every(p=>p.native.matched&&p.independent.matched)
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({totals:report.totals,diagnostics:report.diagnostics.length,mismatches:report.diagnostics.filter(d=>!d.matched),passed:report.passed}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
