// Exercise every documented v5/v6 data identifier through the shipped worker.
// Series below are controlled inputs. They measure argument routing and merge
// behavior; real issuers, regional availability and published values need their own captures.
const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const path=require('node:path')
const {executeChart,withPineBrowser}=require('./pine-test-browser.cjs')
const {replayNativeCashFlows}=require('./pine-native-cashflow.cjs')
const {replayNativeFiscalStatements}=require('./pine-native-fiscal-statements.cjs')
const {replayNativeCompanyEvents,companyEventsSucceeded}=require('./pine-native-company-events.cjs')
const {replayNativeActualEarnings}=require('./pine-native-earnings.cjs')
const {replayNativeCurrencyRates}=require('./pine-native-currency.cjs')
const {replayNativeEconomic}=require('./pine-native-economic.cjs')

const market={symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',prefix:'TWSE',
  type:'stock',currency:'TWD',timezone:'Asia/Taipei',session:'0900-1330',mintick:0.01,pointvalue:1}}
const bars=Array.from({length:5},(_,n)=>{
  const time=Date.UTC(2025,1,3+n,1)
  return {time,closeTime:time+16200000,open:100,high:101,low:99,close:100,volume:1000}
})
const requestLimit=40
const merges=['off','on']
const batchSize=requestLimit/merges.length

function requests(version,manual,help){
  const all=[]
  function add(category,kind,ticker,field,period){
    const name=kind==='financial'?field+'/'+period:category==='經濟地區'?ticker:field
    all.push({category,name,kind,ticker,field,period})
  }
  for(const [id,periods] of Object.entries(manual.financial))
    for(const p of periods)add('財報欄位與期間','financial',market.symbol,id,p)
  if(version===6){
    for(const [id,periods] of Object.entries(help.financial))
      for(const p of periods)if(!manual.financial[id]?.includes(p))add('支援中心財報欄位','financial',market.symbol,id,p)
    for(const [id,p] of help.examples)if(!manual.financial[id]?.includes(p))add('官方範例財報欄位','financial',market.symbol,id,p)
  }
  for(const field of manual.economic.fields)add('經濟欄位','economic','US',field)
  for(const region of manual.economic.regions)add('經濟地區','economic',region,'GDP')
  return all
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the preview build and output report path.')
  const text=(await readFile(path.resolve(__dirname,'../../pine-data-reference.json'),'utf8')).replaceAll('\r\n','\n')
  const reference=JSON.parse(text)
  const results=[]
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    for(const [v,manual] of Object.entries(reference.versions)){
      const version=Number(v), rows=requests(version,manual,reference.financialHelp)
      for(let start=0;start<rows.length;start+=batchSize){
        // Each gap setting is its own request even when it shares a feed.
        const batch=rows.slice(start,start+batchSize), events=[],titles=[],lines=[]
        const expected=new Map()
        for(const [i,entry] of batch.entries()){
          const {kind,ticker,field,period}=entry, value=start+i+1
          // The same field may be listed by more than one official source.
          // Repeated calls to that exact tuple must read the same values.
          const duplicate=events.find(e=>e.kind===kind&&e.ticker===ticker&&e.field===field&&e.period===period)
          const marginal=duplicate?.dataset.items[1].value??value
          if(!duplicate)events.push({kind,ticker,field,period,dataset:{unit:'count',items:[{time:bars[1].time,value:0},{time:bars[3].time,value:marginal}]}})
          for(const gaps of merges){
            const title='c'+i+'_'+gaps
            titles.push(title)
            const args=[ticker,field,...(kind==='financial'?[period]:[])].map(s=>JSON.stringify(s))
            lines.push('plot(request.'+kind+'('+args.join(',')+', gaps=barmerge.gaps_'+gaps+'), "'+title+'")')
            expected.set(title,[null,0,gaps==='on'?null:0,marginal,gaps==='on'?null:marginal])
          }
        }
        const program='//@version='+version+'\nindicator("Dataset syntax")\n'+lines.join('\n')
        const run=await executeChart(page,program,bars,market,false,titles,[],events)
        for(const [i,{category,name}] of batch.entries()){
          let matched=0
          for(const gaps of merges){
            const title='c'+i+'_'+gaps,points=run.plots?.[title]
            if(points?.length!==bars.length)continue
            for(const [n,point] of points.entries()){
              if(point.time===bars[n].time && point.value===expected.get(title)[n])matched++
            }
          }
          results.push({version,category,name,matched,...(run.status!=='model'&&{diagnostic:run.message||run.status})})
        }
      }
    }
    const nativeCashFlows=await replayNativeCashFlows(page)
    const nativeFiscalStatements=await replayNativeFiscalStatements(page)
    const nativeCompanyEvents=await replayNativeCompanyEvents(page)
    const nativeActualEarnings=await replayNativeActualEarnings(page)
    const nativeCurrencyRates=await replayNativeCurrencyRates(page)
    const nativeEconomic=await replayNativeEconomic(page)
    const report={runtime_sha256,reference_sha256:createHash('sha256').update(text).digest('hex'),
      inputs:'synthetic',bars:bars.length,requestLimit,merges:merges.map(gaps=>'gaps_'+gaps),items:results.length,
      comparisons:results.length*bars.length*2,differences:results.reduce((n,r)=>n+10-r.matched,0),results,
      nativeCashFlows,nativeFiscalStatements,nativeCompanyEvents,nativeActualEarnings,nativeCurrencyRates,nativeEconomic}
    await writeFile(output,JSON.stringify(report)+'\n')
    console.log(JSON.stringify({items:report.items,comparisons:report.comparisons,differences:report.differences,first:results.find(r=>r.matched!==10),
      nativeFiscalComparisons:nativeFiscalStatements.comparisons,nativeFiscalDifferences:nativeFiscalStatements.differences,
      nativeCompanyComparisons:nativeCompanyEvents.comparisons,nativeCompanyDifferences:nativeCompanyEvents.differences,
      nativeEarningsComparisons:nativeActualEarnings.comparisons,nativeEarningsDifferences:nativeActualEarnings.differences,
      nativeCurrencyComparisons:nativeCurrencyRates.comparisons,nativeCurrencyDifferences:nativeCurrencyRates.differences,
      nativeEconomic:nativeEconomic.totals,rateCandles:{comparisons:nativeEconomic.rateCandles.comparisons,
        differences:nativeEconomic.rateCandles.differences},blsMonthly:{comparisons:nativeEconomic.blsMonthly.comparisons,
        differences:nativeEconomic.blsMonthly.differences},dgbasMonthly:{sameInputs:nativeEconomic.dgbasMonthly.sameInputs,
        siteVsNative:nativeEconomic.dgbasMonthly.siteVsNative}}))
    if(!companyEventsSucceeded(nativeCompanyEvents))process.exitCode=1
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('dataset-syntax',report,runtime_sha256)
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
