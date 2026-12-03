// Usage: node tests/browser/pine-volume-parity.cjs <OpenPineScript/conformance> <preview-dist> <report.json>
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {parseLogs,messagesFromCSV}=require('./pine-logs.cjs')
const {withPineBrowser,executeChart} = require('./pine-test-browser.cjs')

const names = ['accdist','iii','nvi','obv','pvi','pvt','wad','wvad']
const reference = 'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance'
const tolerance = 1e-9
const market = {symbol:'BINANCE:BTCUSDT',timeframe:'1D',symbolInfo:{ticker:'BTCUSDT',tickerid:'BINANCE:BTCUSDT',
  type:'crypto',currency:'USDT',timezone:'Etc/UTC',session:'24x7',mintick:0.01,pointvalue:1}}

async function table(dir,file) {
  const text=(await readFile(path.join(dir,'v5/parity',file),'utf8')).replaceAll('\r\n','\n')
  assert.equal(createHash('sha256').update(text).digest('hex'), file.includes('expected')?
    'd2e0729dbff040b1a77f1831a8517b9cc1b5d86f401e7e55d49701f4eed1887b':'52bac9bca830c673a241b0098356c76dad45fac8c2cbb16f6df232d3d7a21e37')
  const [header,...rows]=text.trim().split('\n')
  return {header:header.split(','),rows:rows.map(row=>row.split(',').map(v=>v===''?NaN:Number(v)))}
}
async function main() {
  const [dir,dist,output] = process.argv.slice(2)
  if (!output) throw Error('Pass conformance directory, preview build and report path.')
  const inputFile='volume_builtins.BTCUSDT.1D.csv'
  const input=await table(dir,inputFile)
  const bars=input.rows.map(([t,open,high,low,close,volume])=>({time:t*1000,closeTime:t*1000+86400000,open,high,low,close,volume}))
  const byTime=new Map(bars.map((bar,i)=>[bar.time,i]))
  const historyFile='v5/parity/harness_release_notes_04.BTCUSDT.1D.csv'
  const historyText=(await readFile(path.join(dir,historyFile),'utf8')).replaceAll('\r\n','\n')
  const historyHash=createHash('sha256').update(historyText).digest('hex')
  assert.equal(historyHash,'b42647081646ec74bef199523dc58e9110a0dcc314940ecf996594cae47c9224')
  const history=parseLogs(messagesFromCSV(historyText)),revisions=[]
  for(const [time,row] of history.rows){
    const bar=bars[byTime.get(time)]
    assert.equal(bar?.time,time)
    assert.equal(Number(row[history.header.indexOf('bar_index')]),byTime.get(time))
    for(const field of ['open','high','low','close','volume']){
      const recorded=Number(row[history.header.indexOf(field)])
      if(bar[field]!==recorded){revisions.push({time,field,original:bar[field],recorded});bar[field]=recorded}
    }
  }
  assert.equal(history.rows.size,3368)
  await withPineBrowser(dist,async(page,hash)=>{
    const captures=[]
    for(const version of [1,2,3,4,5,6]) {
      // Upstream records that v1-v3 were equal over this window. Only the v4,
      // v5 and v6 CSV exports were published. Label the earlier evidence as a
      // cross-version comparison rather than an independent direct capture.
      const file='volume_builtins.v'+Math.max(4,version)+'.expected.csv'
      const selected=version<4?['accdist']:names
      const expected=await table(dir,file)
      const declaration=version<5?'study':'indicator'
      const annotation=version===1?'':'//@version='+version+'\n'
      const plots=selected.map(n=>'plot('+(version>=5?'ta.':'')+n+', title="'+n+'")').join('\n')
      const run=await executeChart(page,annotation+declaration+'("Volume comparison")\n'+plots,bars,market,false,selected)
      const capture={version,input:inputFile,reference:file,evidence:version<4?'v4 export, upstream reports identical accdist for this version':'same-version export',
        bars:expected.rows.length,status:run.status,series:{},...(run.message && {message:run.message})}
      if(expected.rows.length!==299 || !expected.rows.every(r=>byTime.has(r[0]*1000))) throw Error('Incomplete reference '+file)
      if(run.status==='model') for(const name of selected) {
        const col=expected.header.indexOf(name)
        if(col<1) throw Error('Missing column '+name)
        const series=run.plots[name] || []
        const metric={mode:'absolute',compared:0,differences:0}
        for(const row of expected.rows) {
          const time=row[0]*1000
          const p=series[byTime.get(time)]
          const actual=p?.value, want=row[col]
          metric.compared++
          if (p?.time===time && Number.isFinite(p?.value) && Number.isFinite(actual) && Math.abs(actual-want)<=tolerance*Math.max(1,Math.abs(want))) continue
          metric.differences++
          metric.first ||= {time,actual,expected:want}
        }
        capture.series[name]=metric
      }
      captures.push(capture)
    }
    const metrics=captures.flatMap(c=>Object.values(c.series))
    const report={runtime_sha256:hash,source:reference,relativeTolerance:tolerance,inputBars:bars.length,
      historyFile,history_sha256:historyHash,recordedInputBars:history.rows.size,revisions,
      historicalInputNote:'The independent daily strategy log supplies OHLCV from bar zero. The last seven days use the published exchange input. Every indicator comparison is on its original scale.',
      comparisons:metrics.reduce((n,v)=>n+v.compared,0),differences:metrics.reduce((n,v)=>n+v.differences,0),captures}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({captures:captures.length,compared:report.comparisons,differences:report.differences}))
    if(report.differences||captures.some(c=>c.status!=='model'))process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
