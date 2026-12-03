// Usage: node tests/browser/pine-corpus.cjs <OpenPineScript examples folder> <pine-preview dist> <result.json>
// Runs published documentation examples as text in the same opaque, offline browser
// worker as the app. The corpus is never imported as a JavaScript or Node module.
const { readFile, writeFile, readdir } = require('node:fs/promises')
const path = require('node:path')
const {createHash}=require('node:crypto')
const { withPineBrowser, executeChart, replayInputs } = require('./pine-test-browser.cjs')
const {oldSourceMarket}=require('./pine-corpus-market.cjs')
const documentedDiagnostics=new Map([
  ['arrays-29',/Index 3 is out of bounds, array size is 3/],
  ['arrays-31',/pop\(\).*array is empty/],
  ['arrays-33',/array\.push\(\).*array ID that is 'na'/],
  ['arrays-36',/Slice is out of bounds of the parent array/],
  ['matrices-36',/Row index 2 is out of bounds, matrix has 2 rows/],
  ['matrices-37',/array size must match the 2 existing elements/],
  ['matrices-38',/matrix\.copy\(\).*matrix ID that is 'na'/],
  ['matrices-39',/100000 element limit/],
  ['matrices-40',/Invalid row range/],
  ['matrices-41',/matrix\.sum requires matrices with the same dimensions/],
  ['matrices-42',/column count in id1.*row or element count in id2/],
  ['matrices-43',/matrix\.det requires a square matrix/],
].map(([id,expected])=>['v5/v5-language-'+id+'.pine',expected]))
documentedDiagnostics.set('v5/v5-concepts-other-timeframes-and-data-08.pine',/^Failed to transpile Pine Script version 5:.*expression 不能依賴迴圈變數 i$/)
const cramerExample='v5/v5-language-matrices-33.pine'
// TradingView's own run of this example (v6, 2026-12-03) keeps the rounding of
// the pivoted determinants instead of the documented 1, 2 and 3.
const cramerSolution={x0:1.0000000000000002,x1:2,x2:2.999999999999999}
const unusedLoopExample='v5/v5-writing-profiling-and-optimization-17.pine'

async function main() {
  const {pineSpellings}=await import('../../scripts/pine-spellings.mjs')
  const [examples, dist, output] = process.argv.slice(2)
  if (!output) throw Error('Pass the examples directory, preview build and report path.')
  const docs = JSON.parse(await readFile(path.join(examples, 'common/tradingview-docs/MANIFEST.json'), 'utf8'))
  const revision='https://github.com/be-thomas/OpenPineScript/blob/a796015632c9b1120fe55f285616adbb924f754e/'
  const refusalsFile='conformance/common/corpus_execution.test.ts'
  const inventory=await readFile(path.resolve(examples,'..',refusalsFile),'utf8')
  const section=/const REFUSED_BY_TRADINGVIEW:[^=]+=\s*\{([\s\S]*?)\n\};/.exec(inventory)
  if(!section)throw Error('Pinned upstream refusal inventory missing')
  const refusals=new Set(Array.from(section[1].matchAll(/^\s*"(conformance\/[^"]+\.pine)":/gm),match=>match[1]))
  if(refusals.size!==2)throw Error('Revalidate upstream refusal inventory')
  const manifest=docs.map(item=>({...item,suite:'documentation',
    disk:path.join(examples,'v'+item.version,'tradingview-docs',path.basename(item.file))}))
  for(const version of [1,2,3]){
    const dir='conformance/v'+version+'/corpus', location=path.resolve(examples,'..',dir)
    for(const file of (await readdir(location)).filter(f=>f.endsWith('.pine')).sort()){
      manifest.push({version,file:dir+'/'+file,source:revision+dir+'/'+file,suite:'old-source',disk:path.join(location,file)})
    }
  }
  const bars = Array.from({length:96}, (_,i) => {
    const time = Date.UTC(2024,0,i+1,1)
    const close = 100 + Math.round(12 * Math.sin(i/5)) + i/16
    return {time,closeTime:time+16200000,open:close-1,high:close+2,low:close-2,close,volume:1000+i}
  })
  const market = {symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',timezone:'Asia/Taipei',currency:'TWD',mintick:0.01,session:'0900-1330'}}
  const calendar=await readFile(path.join(replayInputs,'pine-site-calendar-multiples-20261124.json'))
  const calendars=Object.groupBy(JSON.parse(calendar),row=>row.date.slice(0,4))
  const secondary=await oldSourceMarket(bars,market)
  const atrExamples=new Set(['v4/v4-essential-non-standard-chart-types-data-03.pine','v4/v4-essential-non-standard-chart-types-data-06.pine',
    'v5/v5-concepts-non-standard-charts-data-03.pine','v5/v5-concepts-non-standard-charts-data-06.pine',
    'v5/v5-concepts-other-timeframes-and-data-35.pine'])
  await withPineBrowser(dist,async (page, hash) => {
    const results = new Array(manifest.length)
    let finished = 0
    async function consume(queue) {
      for (const [i,item] of queue) {
        const source = await readFile(item.disk, 'utf8')
        const feeds=atrExamples.has(item.file)?secondary.atrFeeds:item.suite==='old-source' && /\bsecurity\s*\(/.test(source)?secondary.feeds:[]
        const events=item.file==='v5/v5-faq-data-structures-05.pine'?[{kind:'earnings',ticker:market.symbol,
          field:'actual',dataset:{unit:'TWD/share',items:[{time:bars[10].time,value:2},{time:bars[72].time,value:3}]}}]:[]
        const verifySolution=item.file===cramerExample
        const verifyLoop=item.file===unusedLoopExample
        const outcome = await executeChart(page,source,bars,market,false,verifySolution?Object.keys(cramerSolution):[],feeds,events,
          'static',{},[],{series:verifyLoop,inputs:verifyLoop,calendars})
        const expectedDiagnostic=documentedDiagnostics.get(item.file)
        const {plots,series,inputs,...status}=outcome
        const documentedValues=verifySolution?Object.fromEntries(Object.entries(cramerSolution).map(([title,expected])=>{
          const points=plots?.[title]??[]
          const differences=bars.filter((bar,i)=>points[i]?.time!==bar.time || points[i].value!==expected).length
          return [title,{expected,compared:points.length,differences}]
        })):undefined
        const documentedUnusedLoop=verifyLoop?{
          compared:series?.[0]?.length??0,
          differences:bars.filter((bar,i)=>series?.[0]?.[i]?.time!==bar.time || series[0][i].value!==bar.close).length,
          inputVisible:inputs?.some(input=>input.title==='Length'&&input.defval===100&&input.type==='int')===true,
        }:undefined
        results[i] = {file:item.file,version:item.version,reference:item.source,suite:item.suite,...status,
          source_sha256:createHash('sha256').update(source.replaceAll('\r\n','\n')).digest('hex'),spellings:pineSpellings(source),
          ...(documentedValues&&{documentedValues}),
          ...(documentedUnusedLoop&&{documentedUnusedLoop}),
          ...(expectedDiagnostic&&{documentedDiagnostic:{matched:outcome.prepared && !outcome.rendered &&
            outcome.status==='diagnostic' && expectedDiagnostic.test(outcome.message??'')}}),
          ...(refusals.has(item.file)?{upstreamClassification:'REFUSED_BY_TRADINGVIEW',upstreamReference:revision+refusalsFile+'#L236-L244'}:{})}
        if (++finished % 100 === 0) console.log(finished + '/' + manifest.length)
      }
    }
    // These documentation examples exercise Pine's wall-clock loop limit.
    // Run them without CPU competition from the other scripts in this suite.
    const timed=[],regular=[]
    for(const entry of manifest.entries()){
      const file=entry[1].file
      const queue=/^v5\/v5-error-messages-(?:08|09)\.pine$/.test(file)?timed:regular
      queue.push(entry)
    }
    const shared=regular.values()
    await Promise.all(Array.from({length:4},()=>consume(shared)))
    await consume(timed)
    const counts = {}
    for (const item of results) counts[item.status] = (counts[item.status] || 0) + 1
    const matchedDiagnostics=results.filter(item=>item.documentedDiagnostic?.matched).length
    const unexpected=results.filter(item=>item.documentedDiagnostic && !item.documentedDiagnostic.matched)
    const solution=results.find(item=>item.file===cramerExample)
    const solutionFields=Object.values(solution?.documentedValues??{})
    const solutionCompared=solutionFields.reduce((n,f)=>n+f.compared,0)
    const solutionDifferences=solutionFields.reduce((n,f)=>n+f.differences,0)
    const unusedLoop=results.find(item=>item.file===unusedLoopExample)
    const report = {runtime_sha256:hash, inputs:'96 synthetic daily bars. The v5 earnings-map example receives two synthetic EPS disclosures on bars 10 and 72. Old-source security requests and the five ATR examples use the listed secondary feeds.',
      renderCalendarSHA256:createHash('sha256').update(calendar).digest('hex'),
      oldSourceInputs:secondary.description,
      source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e',
      prepared:results.filter(r=>r.prepared).length,counts,
      documentedDiagnostics:{expected:documentedDiagnostics.size,matched:matchedDiagnostics},
      documentedValues:{file:cramerExample,compared:solutionCompared,differences:solutionDifferences},
      documentedUnusedLoop:{file:unusedLoopExample,status:unusedLoop?.status,...unusedLoop?.documentedUnusedLoop},results}
    await writeFile(output, JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({prepared:report.prepared,...counts,documentedDiagnostics:report.documentedDiagnostics,
      documentedValues:report.documentedValues,documentedUnusedLoop:report.documentedUnusedLoop}))
    for(const item of unexpected)console.error(item.file,item.status,item.message??'')
    if(matchedDiagnostics!==documentedDiagnostics.size || solutionCompared!==bars.length*3 || solutionDifferences ||
      unusedLoop?.status!=='model' || unusedLoop.documentedUnusedLoop?.compared!==bars.length ||
      unusedLoop.documentedUnusedLoop.differences || !unusedLoop.documentedUnusedLoop.inputVisible)process.exitCode=1
  })
}
main().catch(e => {console.error(e.message);process.exitCode=1})
