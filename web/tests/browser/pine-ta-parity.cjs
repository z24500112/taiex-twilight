// Compare the saved TradingView plots with the unmodified source in the site worker.
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {executeChart,withPineBrowser} = require('./pine-test-browser.cjs')

const revision='7b6a48e1abbb3a15768fdb7978cec09fb3f6e299'
const fixtures={
  'local-block-btcusdt':'e7984842a963812a49c8b440988ce3bd3d138cc30e69c5d74567b11bca46667b',
  'ta-contexts-btcusdt':'53461e1b6d4eff74290417b47a08726ae2b8ccb7df79560b4ffb39834aed4697',
  'ta-coverage-btcusdt':'47947217948e39c9634c821ae47bf719d34fd03283685587c534b07428a5ddcd',
  'tv-synthetic-sources':'df06c5003701261d92c572eec3a47336ee28018742ec97a71f6f42cc0cb7235b',
  'varlen-btcusdt':'c46accb23be1cb1343ca5d5ef1bb9c1350cb3f18c4a4a868fb2ba3b00a6ddada',
}
const digest=s=>createHash('sha256').update(s).digest('hex')
const hour=3_600_000
const market={symbol:'BINANCE:BTCUSDT',timeframe:'60',symbolInfo:{ticker:'BTCUSDT',prefix:'BINANCE',tickerid:'BINANCE:BTCUSDT',
  session:'24x7',currency:'USDT',basecurrency:'BTC',type:'crypto',timezone:'Etc/UTC',mintick:0.01,pointvalue:1,mincontract:0.00001}}

async function main(){
  const [directory,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the PineTS tests/namespaces/ta/data directory, preview build and report path.')
  await withPineBrowser(dist,async(page,hash)=>{
    const captures=[]
    for(const [name,sha] of Object.entries(fixtures)){
      const reference=name+'.json',raw=(await readFile(path.join(directory,reference),'utf8')).replaceAll('\r\n','\n')
      if(digest(raw)!==sha)throw Error('Unexpected reference revision: '+reference)
      const fixture=JSON.parse(raw)
      for(const [id,probe] of Object.entries(fixture.probes)){
        const synthetic=Array.isArray(probe.times)
        const bars=synthetic?probe.times.map(t=>({time:t*1000,closeTime:t*1000+hour,open:1,high:1,low:1,close:1,volume:1})):
          fixture.candles.map(b=>({...b,time:b.openTime,closeTime:b.openTime+hour}))
        const start=probe.checkFrom??fixture.checkFrom, tolerance=synthetic?1e-9:1e-6, names=Object.keys(probe.tv)
        if(!names.length || !Number.isInteger(start) || names.some(k=>probe.tv[k].length!==bars.length-start))throw Error('Incomplete capture '+id)
        const run=await executeChart(page,probe.script,bars,market,false,names)
        const functions=[...new Set(probe.script.match(/\b(?:ta|math)\.[a-z_]+/g)??[])].sort()
        const capture={reference,reference_sha256:sha,script:id,source_sha256:digest(probe.script),functions,bars:bars.length,
          firstReferenceTime:bars[start].time,tolerance,status:run.status,...(run.message&&{message:run.message}),checks:{}}
        for(const title of names){
          const field={compared:0,differences:0,firstExpectedValid:null,firstActualValid:null}
          capture.checks[title]=field
          const points=new Map((run.plots?.[title]??[]).map(p=>[p.time,p.value]))
          for(const [i,want] of probe.tv[title].entries()){
            const time=bars[start+i].time, got=points.get(time)
            if(want!==null)field.firstExpectedValid??=time
            if(Number.isFinite(got))field.firstActualValid??=time
            field.compared++
            if(got===want || Number.isFinite(got)&&Number.isFinite(want)&&Math.abs(got-want)<=tolerance*Math.max(1,Math.abs(want)))continue
            field.differences++
            field.first??={time,expected:want,actual:got??null,pointPresent:points.has(time)}
          }
        }
        captures.push(capture)
      }
    }
    const fields=captures.flatMap(c=>Object.values(c.checks))
    const report={source:'https://github.com/LuxAlgo/PineTS/tree/'+revision+'/tests/namespaces/ta',runtime_sha256:hash,
      series:fields.length,comparisons:fields.reduce((n,f)=>n+f.compared,0),differences:fields.reduce((n,f)=>n+f.differences,0),captures}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log({scripts:captures.length,series:report.series,comparisons:report.comparisons,differences:report.differences})
  })
}
main().catch(e=>{console.error(e);process.exitCode=1})
