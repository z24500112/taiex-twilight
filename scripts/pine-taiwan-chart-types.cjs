// node --experimental-strip-types scripts/pine-taiwan-chart-types.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {capture,input,sha,sameOHLC} = require('./pine-taiwan-price-sources.cjs')
const {clockBars,verified} = require('./pine-taiwan-window-momentum.cjs')
const {siteFeed} = require('./pine-taiwan-true-range.cjs')
const {sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {withPineBrowser,executeChart,compareChartSeries} = require('../web/tests/browser/pine-test-browser.cjs')

async function main(){
  const [preview,destination]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const fixture='pine-tv-taiwan-chart-types-20261127.json', bytes=await input(fixture)
  const spec=JSON.parse(bytes), ref=JSON.parse(await verified(spec.dailyReference.file,spec.dailyReference.sha256))
  for(const field of ['symbol','timezone','session','adjustForDividends','cutoff'])assert.equal(spec[field],ref[field])
  const daily=await clockBars(ref.clock)
  const minuteRef=JSON.parse(await verified(spec.minuteReference.file,spec.minuteReference.sha256)).captures.find(c=>c.timeframe==='30')
  const minute=(await capture(minuteRef.clock)).map(({bar,values:[closeTime,volume]})=>({...bar,closeTime,volume}))
  const clocks={'1D':new Map(daily.map(b=>[b.time,b])),'30':new Map(minute.map(b=>[b.time,b]))}
  const source=async(v,kind)=>{
    const ref=(kind==='direct'?spec.directPrograms:spec.programs)[v]
    return (await verified(ref.file,ref.sha256)).toString('utf8')
  }
  const feed=await siteFeed(JSON.parse(await verified(ref.site.file,ref.site.sha256)),ref.instrumentReference)
  const {nativePineTickerID}=await import('../web/src/pine-tickers.ts')
  const symbol=spec.symbol,ha=nativePineTickerID(symbol+';heikinashi')
  const report={fixture,fixture_sha256:sha(bytes),cutoff:spec.cutoff,site:ref.site,cases:[],diagnostics:[],nativeOnly:[]}
  try{
    await withPineBrowser(preview,async(page,hash)=>{
      report.runtime_sha256=hash
      const market={symbol,session:spec.session,symbolInfo:await feed.lookupSymbolInfo(symbol)}
      await page.exposeFunction('readPineSiteData',async(resource,[ticker,timeframe,range])=>({
        value:resource==='symbol'?await feed.lookupSymbolInfo(ticker):
          await feed.loadRange({symbol:ticker,timeframe,session:spec.session},range),
      }))
      const data=new Map()
      for(const timeframe of ['1D','30']){
        const load=symbol=>feed.loadRange({...market,symbol,timeframe},{})
        const [plain,synthetic]=await Promise.all([load(symbol),load(ha)])
        data.set(timeframe,{standard:plain,heikinashi:synthetic})
      }
      for(const ref of spec.captures){
        const {timeframe,version,chartStyle}=ref, rows=await capture(ref), columns=ref.columns.slice(1)
        const program=await source(version,ref.kind)
        if(!['standard','heikinashi'].includes(chartStyle)){
          const observed=rows.map(r=>r.values.slice(1,10))
          const unique=Array.from(new Set(observed.map(row=>JSON.stringify(row))),s=>JSON.parse(s))
          report.nativeOnly.push({version,chartStyle,timeframe,csv_sha256:ref.csv_sha256,bars:rows.length,uniqueFlags:unique,
            reason:'No verified matching site chart construction, trading span and raw inputs for this capture.'})
          continue
        }
        const series=data.get(timeframe), priceMap=s=>new Map(s.map(b=>[b.time,b]))
        const chart=priceMap(series[chartStyle]),plain=priceMap(series.standard),clock=clocks[timeframe]
        const paired=[],excluded={},excludedBars=[]
        for(const r of rows){
          const b=chart.get(r.bar.time), raw=plain.get(r.bar.time), clockBar=clock.get(r.bar.time)
          const why=r.bar.time>Date.parse(spec.cutoff+'T23:59:59.999+08:00')?'afterCutoff':
            !b||!raw?'noSiteBar':!clockBar?'noNativeClock':!sameBar(clockBar,raw)||raw.forming?'rawInputMismatch':
            !sameOHLC(r.bar,b)||b.forming||b.volume!==r.values.at(-1)||b.closeTime!==clockBar.closeTime?'chartInputMismatch':null
          if(why){
            excluded[why]=(excluded[why]??0)+1
            const difference=why==='rawInputMismatch'?Object.fromEntries(
              ['open','high','low','close','volume','closeTime'].filter(k=>clockBar[k]!==raw[k]).map(k=>[k,{native:clockBar[k],site:raw[k]}])):undefined
            excludedBars.push({time:r.bar.time,reason:why,...(difference&&{difference})})
            continue
          }
          paired.push(r)
        }
        assert.ok(paired.length>0,chartStyle+timeframe)
        const start=paired[0].bar.time,last=paired.at(-1).bar.time
        const chartBars=series[chartStyle].filter(b=>b.time>=start&&b.time<=last)
        const run=await executeChart(page,program,chartBars,{...market,timeframe,chartStyle},false,columns,[],[],'static',{},[],{reads:true,hostData:true,fullDiagnostic:true})
        const result={version,kind:ref.kind??'function',timeframe,chartStyle,csv_sha256:ref.csv_sha256,bars:paired.length,first:start,last,excluded,excludedBars,status:run.status,reads:run.reads}
        if(run.status==='model'){
          result.checks=Object.fromEntries(columns.map((name,i)=>{
            const points=priceMap(run.plots[name]??[])
            return [name,compareChartSeries(paired.map(r=>points.get(r.bar.time)),paired,i+1,(a,b)=>a===b)]
          }))
          result.totals=totals(Object.values(result.checks))
        }else result.message=run.message
        report.cases.push(result)
      }
      for(const d of spec.diagnostics){
        const run=await executeChart(page,await source(d.version),daily,{...market,timeframe:'1D'},false,[],[],[],'static',{},[],{fullDiagnostic:true,reads:true})
        const expected='第 '+d.line+' 行，第 '+d.column+' 欄：'+d.message
        report.diagnostics.push({version:d.version,status:run.status,prepared:run.prepared,actual:run.message??null,expected,
          matched:run.status==='diagnostic'&&!run.prepared&&run.reads?.length===0&&run.message===expected})
      }
    })
    report.passed=report.cases.length===7 && report.cases.every(r=>r.status==='model'&&r.totals.compared===r.bars*(r.kind==='direct'?8:12)&&r.totals.differences===0)&&report.diagnostics.every(r=>r.matched)
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({cases:report.cases.map(r=>[r.chartStyle,r.timeframe,r.bars,r.totals??r.message,r.excluded]),diagnostics:report.diagnostics}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
