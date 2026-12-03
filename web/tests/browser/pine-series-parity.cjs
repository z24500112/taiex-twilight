// Usage: node tests/browser/pine-series-parity.cjs <OpenPineScript/conformance> <preview-dist> <report.json>
const { readFile, writeFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { build } = require('esbuild')
const { withPineBrowser, executeChart } = require('./pine-test-browser.cjs')
const { replayNativeSyntheticCharts } = require('./pine-native-synthetic-charts.cjs')

async function main() {
  const [directory, dist, output] = process.argv.slice(2)
  if (!output) throw Error('Pass the conformance directory, preview build and report path.')
  const files = ['core','bands','builtins','control','loops','state','loopargs']
  const captures = []
  const tickerSource = path.resolve(__dirname,'../../src/pine-tickers.ts')
  const {outputFiles}=await build({entryPoints:[tickerSource],bundle:true,platform:'node',format:'esm',write:false})
  const {confirmedAtr}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
  const digest=input=>createHash('sha256').update(input).digest('hex')
  const atrSource=digest((await readFile(tickerSource,'utf8')).replaceAll('\r\n','\n'))
  let gridAtr
  const market = {symbol:'BINANCE:BTCUSDT',timeframe:'1D',symbolInfo:{ticker:'BTCUSDT',tickerid:'BINANCE:BTCUSDT',prefix:'BINANCE',
    currency:'USDT',type:'crypto',timezone:'Etc/UTC',session:'24x7',mintick:0.01,pointvalue:1}}
  await withPineBrowser(dist,async (page,hash) => {
    for (const name of files) {
      const base = 'v5/golden/harness_'+name
      const original = await readFile(path.join(directory,base+'.pine'),'utf8')
      const reference=await readFile(path.join(directory,base+'.BTCUSDT.1D.log'),'utf8')
      const records = reference.trim()
        .split(/\r?\n/).slice(1).map(l=>l.slice(l.indexOf(',')+1).replace(/^"|"$/g,''))
      const columns = records.find(l=>l.startsWith('OPSHEAD|')).slice(8).split(',').slice(6)
      const rows = records.filter(l=>l.startsWith('OPS|')).map(l=>l.slice(4).split(',').map(x=>x===''?NaN:Number(x)))
      const vars = [...original.matchAll(/str\.tostring\((_v\d+),/g)].map(m=>m[1])
      if (vars.length!==columns.length || !rows.length || rows.some(r=>r.length!==6+vars.length)) throw Error('Incomplete capture '+base)
      const bars = rows.map(([time,open,high,low,close,volume])=>({time,closeTime:time+86400000,open,high,low,close,volume}))
      if(name==='core'){
        const expected=6+columns.indexOf('atr_14'), source=bars.map(bar=>({...bar,forming:false}))
        if(expected<6)throw Error('Missing ATR reference column')
        gridAtr={length:14,compared:0,differences:0,firstValid:null,actualFirstValid:null,implementation_sha256:atrSource,
          source_sha256:digest(original.replaceAll('\r\n','\n')),reference_sha256:digest(reference.replaceAll('\r\n','\n'))}
        for(const [i,row] of rows.entries()){
          const value=confirmedAtr(source.slice(0,i+1),gridAtr.length), want=row[expected]
          gridAtr.compared++
          if(Number.isFinite(want))gridAtr.firstValid??=i
          if(value!==undefined)gridAtr.actualFirstValid??=i
          if(Number.isNaN(want)?value===undefined:value!==undefined && Math.abs(value-want)<=1e-9+1e-8*Math.abs(want))continue
          gridAtr.differences++
          gridAtr.first??={bar:i,time:row[0],expected:Number.isFinite(want)?want:null,actual:value??null}
        }
      }
      const {status:originalStatus,message} = await executeChart(page,original,bars,market)
      // The saved Pine Logs harness writes these very variables to the corresponding
      // columns. Retain the original body and append read-only plots to observe them.
      const probes = vars.map((v,i)=>'plot('+v+', "'+columns[i]+'")').join('\n')
      const run = await executeChart(page,original+'\n'+probes,bars,market,false,columns)
      const summary = {script:base+'.pine',reference:base+'.BTCUSDT.1D.log',bars:bars.length,originalStatus,
        observedStatus:run.status,...((message||run.message)&&{message:message||run.message}),series:{}}
      if (run.status==='model') for (const [i,column] of columns.entries()) {
        const points = run.plots[column] || []
        const field = {compared:0,differences:0,expectedFirstValid:null,actualFirstValid:null}
        summary.series[column]=field
        for (const [j,row] of rows.entries()) {
          const expected=row[i+6], p=points[j], actual=p?.value
          if (Number.isFinite(expected)) field.expectedFirstValid ??= j
          if (Number.isFinite(actual)) field.actualFirstValid ??= j
          field.compared++
          if (p?.time===row[0] && (actual===null && Number.isNaN(expected) ||
            Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual-expected)<=1e-9+1e-8*Math.abs(expected))) continue
          field.differences++
          field.first ||= {bar:j,time:row[0],expected:Number.isFinite(expected)?expected:null,actual:actual??null,pointPresent:!!p}
        }
      }
      captures.push(summary)
    }
    const fields = captures.flatMap(c=>Object.values(c.series))
    const nativeSyntheticCharts=await replayNativeSyntheticCharts(page)
    const report = {runtime_sha256:hash,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      absoluteTolerance:1e-9,relativeTolerance:1e-8,series:fields.length,comparisons:fields.reduce((a,f)=>a+f.compared,0),
      differences:fields.reduce((a,f)=>a+f.differences,0),captures,gridAtr,nativeSyntheticCharts}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({captures:captures.length,series:report.series,compared:report.comparisons,differences:report.differences,gridAtr}))
    console.log(JSON.stringify({syntheticChartCaptures:nativeSyntheticCharts.captures.length,
      compared:nativeSyntheticCharts.comparisons,differences:nativeSyntheticCharts.differences}))
    if(!gridAtr||gridAtr.differences)process.exitCode=1
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('series',report,hash)
  })
}
main().catch(error=>{ console.error(error);process.exitCode=1 })
