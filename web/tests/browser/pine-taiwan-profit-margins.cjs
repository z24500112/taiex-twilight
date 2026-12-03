// node --experimental-strip-types web/tests/browser/pine-taiwan-profit-margins.cjs <preview> <report> [--costs] [--before]
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,verified,sha,siteMarkets}=require('./pine-taiwan-market.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {readRows,compare,sameBar,byTime}=require('./pine-taiwan-financial-precision.cjs')
const {messagesFromCSV}=require('./pine-logs.cjs')

const operands={GROSS_MARGIN:'GROSS_PROFIT',OPERATING_MARGIN:'OPER_INCOME',NET_MARGIN:'NET_INCOME'}
const fourClocks=['Chart end','Share volume','Bar ordinal','First chart open']

function dailyHistory(control,visible,capture) {
  const bars=byTime(control)
  for(const {bar} of visible){
    if(bars.has(bar.time))assert.ok(sameBar(bar,bars.get(bar.time)),capture.id+' overlapping daily controls')
    bars.set(bar.time,bar)
  }
  return [...bars.values()].filter(bar=>bar.time>=capture.firstChartOpen && bar.time<=capture.last)
    .sort((a,b)=>a.time-b.time)
}

async function main() {
  const [preview,out,...flags]=process.argv.slice(2)
  assert.ok(preview && out && flags.every(s=>s==='--before'||s==='--costs'))
  const costs=flags.includes('--costs')
  const fixture=costs?'pine-tv-taiwan-revenue-costs-20261128.json':'pine-tv-taiwan-profit-margins-20261128.json'
  const stage=flags.includes('--before')?'before':'after'
  const raw=await input(fixture), spec=JSON.parse(raw)
  const sources={}
  for(const [name,ref] of Object.entries(spec.sources))sources[name]=(await verified(ref)).toString('utf8')
  const financial=JSON.parse(gunzipSync(await verified(spec.siteFinancials)))
  assert.equal(financial.cutoff,spec.through)
  assert.equal(financial.registered_overrides,0)
  const receipt=spec.api[stage], bytes=gunzipSync(await verified(receipt))
  assert.equal(sha(bytes),receipt.response_sha256)
  const events=JSON.parse(bytes).filter(q=>q.end===spec.through).map(q=>({kind:'financial',ticker:q.ticker,
    field:q.field,period:q.period,...(q.status===200?{dataset:q.body}:{error:{status:q.status,message:q.body.error}})}))
  const minuteBytes=gunzipSync(await verified(spec.minuteAPI)), minutes=JSON.parse(minuteBytes)
  assert.equal(sha(minuteBytes),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true}
  const feeds=await siteMarkets(spec,spec.site,undefined,frames.map(timeframe=>({timeframe,symbol:spec.chart})),options)
  const site=new Map(feeds.map(f=>[f.timeframe,f]))
  const longBars=(await readRows(spec.longMinuteControl,fourClocks)).map(r=>r.bar)
  const daily=spec.dailyControl?messagesFromCSV((await verified(spec.dailyControl)).toString('utf8'))
    .filter(s=>s.startsWith('COMPANY6|')).map(s=>{
      const [time,closeTime,open,high,low,close,volume]=s.split('|').slice(1,8).map(Number)
      assert.ok([time,closeTime,open,high,low,close,volume].every(Number.isFinite))
      return {time,closeTime,open,high,low,close,volume}
    }):[]
  const weekly=(await readRows(spec.weeklyControl,['bar_close_time','volume_shares'])).map(r=>r.bar)
  const {requestHistoryDepth}=await import('../../src/pine-request-history.ts')
  const report={fixture,fixture_sha256:sha(raw),api:receipt,siteFinancials:spec.siteFinancials,
    cases:[],diagnostics:[],dailyFields:[]}
  await withPineBrowser(preview,async(page,hash)=>{
    report.runtime_sha256=hash
    const keys={}
    for(const [name,source] of Object.entries(sources)){
      const chart=site.get('1D')
      const form=await executeChart(page,source,chart.bars,chart,false,[],feeds,events,'static',{},[],{inputs:true})
      keys[name]=Object.fromEntries(form.inputs.map(i=>[i.title,i.key]))
      assert.ok(keys[name].Issuer && keys[name]['計算根數'])
    }
    function run(c,bars,chart,available){
      const k=keys[c.source], params={[k.Issuer]:c.ticker,[k['計算根數']]:c.calculatedBars}
      if(c.source==='strict')Object.assign(params,{[k.Field]:c.field,[k['Fiscal period']]:c.period,[k['Ignore invalid symbol']]:c.ignore})
      return executeChart(page,sources[c.source],bars,chart,false,spec.columns[c.source],available,events,'static',{},[],
        {initialInputs:params,seriesTitles:true,fullDiagnostic:true})
    }
    for(const c of spec.captures){
      const cols=spec.columns[c.source], rows=await readRows(c,cols)
      if(c.repeatOf)assert.equal(c.csv_sha256===spec.captures.find(p=>p.id===c.repeatOf).csv_sha256,c.byteIdentical)
      if(c.priorExport){
        const prior=await readRows(c.priorExport,cols)
        assert.equal(c.csv_sha256===c.priorExport.csv_sha256,c.priorByteIdentical)
        if(c.priorByteIdentical)assert.deepEqual(rows,prior)
      }
      const chart=site.get(c.timeframe), siteWindow=chart.bars.slice(-c.calculatedBars)
      let native=rows.map(r=>r.bar)
      if(c.firstOrdinal)native=c.timeframe==='1D'?dailyHistory(daily,rows,c):longBars.slice(-c.calculatedBars)
      assert.equal(native.length,c.calculatedBars,c.id)
      assert.equal(native[0].time,c.firstChartOpen,c.id)
      assert.ok(rows.every((r,i)=>sameBar(r.bar,native[i+c.firstOrdinal])),c.id)
      const byStamp=byTime(siteWindow), eligible=[], firstInput={}
      if(c.source==='precision'){
        const depth=requestHistoryDepth(undefined,Infinity,c.calculatedBars,c.timeframe,'1W')
        const a=weekly.slice(-depth), b=site.get('1W').bars.slice(-depth)
        if(a.length!==depth || b.length!==depth || a.some((bar,i)=>!sameBar(bar,b[i])))
          firstInput.weekly={depth,native:a.length,site:b.length,first:a.find((bar,i)=>!sameBar(bar,b[i]))??null}
      }
      for(const row of rows){
        const n=row.values[2], local=byStamp.get(row.bar.time)
        if(siteWindow[0]?.time===c.firstChartOpen && siteWindow[n]?.time===row.bar.time &&
           (n===0 || native[n-1]?.time===siteWindow[n-1]?.time) && sameBar(local,row.bar)){
          if(!firstInput.weekly)eligible.push(row)
        }else firstInput.primary??={ordinal:n,native:row.bar,site:local??null,nativeStart:c.firstChartOpen,siteStart:siteWindow[0]?.time??null}
      }
      const item={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        priceInputs:{nativeBars:rows.length,siteBars:siteWindow.length,eligible:eligible.map(r=>r.bar.time),firstInput}}
      const siteRun=await run(c,chart.bars,chart,feeds)
      item.site=compare(siteRun,cols,rows)
      item.samePrices=eligible.length===rows.length?{...item.site,columns:undefined}:compare(siteRun,cols,eligible)
      const nativeFeeds=c.source==='precision'?[{...site.get('1W'),bars:weekly}]:[]
      const nativeRun=await run(c,native,chart,[{...chart,bars:native},...nativeFeeds])
      item.nativePrices=compare(nativeRun,cols,rows)
      report.cases.push(item)
      if(c.source==='costs' && c.timeframe==='1D' && c.calculatedBars===300 && !c.repeatOf && item.site.status==='model'){
        for(const period of ['FQ','FH','FY','TTM']){
          const check=title=>item.site.columns[title]
          const filled=check('COST_OF_GOODS '+period+' off'), updates=check('COST_OF_GOODS '+period+' on')
          const differences=filled.differences+updates.differences
          const componentDifferences=check('TOTAL_REVENUE '+period+' off').differences+check('GROSS_PROFIT '+period+' off').differences
          const status=eligible.length!==rows.length || differences || componentDifferences?'pending':
            filled.missing===rows.length?'matched-missing':'matched-values'
          report.dailyFields.push({ticker:c.ticker,field:'COST_OF_GOODS',period,compared:filled.compared+updates.compared,
            differences,componentDifferences,missing:filled.missing,status})
        }
      }
      if(c.source==='matrix' && c.timeframe==='1D' && !c.repeatOf && item.site.status==='model'){
        for(const [field,num] of Object.entries(operands))for(const p of ['FQ','FH','FY','TTM']){
          const col=title=>item.site.columns[title]
          const required=['on','off'].map(gap=>col(field+' '+p+' '+gap))
          const components=[col('TOTAL_REVENUE '+p+' off'),col(num+' '+p+' off')]
          const differences=required.reduce((a,x)=>a+x.differences,0)
          const componentDifferences=components.reduce((a,x)=>a+x.differences,0)
          const missing=required[1].missing
          const status=eligible.length!==rows.length || differences || componentDifferences?'pending':
            missing===rows.length?'matched-missing':'matched-values'
          report.dailyFields.push({ticker:c.ticker,field,period:p,compared:rows.length*2,differences,componentDifferences,missing,status})
        }
      }
    }
    for(const d of spec.diagnostics??[]){
      const chart=site.get(d.timeframe), actual=await run(d,chart.bars,chart,feeds)
      report.diagnostics.push({...d,status:actual.status,actual:actual.message,matched:actual.status==='diagnostic' && actual.message===d.message})
    }
  })
  report.totals={exports:report.cases.length,diagnosticsMatched:report.diagnostics.filter(d=>d.matched).length}
  for(const lane of ['site','samePrices','nativePrices']){
    const runs=report.cases.map(c=>c[lane])
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,
      compared:runs.reduce((a,r)=>a+(r.compared??0),0),differences:runs.reduce((a,r)=>a+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if(report.diagnostics.some(d=>!d.matched)||report.cases.some(c=>c.nativePrices.status!=='model'||c.nativePrices.differences||
     c.site.status!=='model'||c.site.differences||c.priceInputs.eligible.length!==c.priceInputs.nativeBars))process.exitCode=1
}
main().catch(e=>{console.error(e);process.exitCode=1})
