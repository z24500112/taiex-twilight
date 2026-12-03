// Replay the saved v5 Pine Logs and, where available, their v3/v4 counterparts.
// Keep the source and reference versions separate in every result.
const {readFile,writeFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const path=require('node:path')
const assert=require('node:assert/strict')
const {parseLogs,messagesFromCSV,pineMessages}=require('./pine-logs.cjs')
const {executeChart,withPineBrowser}=require('./pine-test-browser.cjs')
const {replayNativeLegacy}=require('./pine-native-legacy.cjs')
const {replayNativeMonthly}=require('./pine-native-monthly.cjs')
const sha=s=>createHash('sha256').update(s.replaceAll('\r\n','\n')).digest('hex')
const market={symbol:'BINANCE:BTCUSDT',timeframe:'1D',symbolInfo:{ticker:'BTCUSDT',prefix:'BINANCE',tickerid:'BINANCE:BTCUSDT',
  session:'24x7',currency:'USDT',basecurrency:'BTC',type:'crypto',timezone:'Etc/UTC',mintick:0.01,pointvalue:1}}
const near=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-9+1e-9*Math.abs(b)
function eagerBranch(bars,i){
  const length=bars[i].close>bars[i].open?5:50
  if(i+1<length)return NaN
  let sum=0
  for(let j=i+1-length;j<=i;j++)sum+=bars[j].close
  return sum/length
}

async function main(){
  const [directory,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass conformance, preview build and output report.')
  const cases=[[3,'core'],[3,'bands'],[3,'control'],[3,'loops'],[3,'state'],[4,'builtins'],[3,'strategy'],[5,'strategy'],[5,'exits'],
    [5,'loops'],[5,'loopargs']]
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const rejectedV1Loops=[]
    const sourceV1='study("First version")\ns = for i = 1 to 2\n    i\nplot(s)'
    for(const declaration of ['', '//@version=1\n']){
      const source=declaration+sourceV1
      const result=await executeChart(page,source,[],market)
      assert.equal(result.status,'diagnostic')
      assert.match(result.message,/^for requires Pine Script v2 or later\b/)
      rejectedV1Loops.push({explicitVersion:Boolean(declaration),source_sha256:sha(source),...result})
    }
    const captures=[]
    for(const [version,name] of cases){
      const script='v'+version+'/golden/harness_'+name+'.pine',reference='v5/golden/harness_'+name+'.BTCUSDT.1D.log'
      const [source,text]=await Promise.all([script,reference].map(f=>readFile(path.join(directory,f),'utf8')))
      const ref=parseLogs(messagesFromCSV(text)),rows=[...ref.rows.values()]
      assert.ok(rows.length && rows.every(r=>r.length===ref.header.length))
      const cols=ref.header.slice(6)
      const bars=rows.map(r=>{
        const [time,open,high,low,close,volume]=r.slice(0,6).map(Number)
        return {time,closeTime:time+86400000,open,high,low,close,volume}
      })
      // Match the account capital recorded on the first bar of the v5 strategy.
      const props=name==='strategy'&&version===3?{initial_capital:1000000}:{}
      const run=await executeChart(page,source,bars,market,false,version===5?[]:cols,[],[],'static',props,[],{logs:version===5})
      const messages=pineMessages(run.logs,/^OPS(?:HEAD)?\|/)
      const logged=parseLogs(messages),checks={}
      for(const [colIndex,col] of cols.entries()){
        const expectedIndex=colIndex+6, loggedIndex=logged.header.indexOf(col)
        const metric=checks[col]={compared:0,differences:0,firstReferenceTime:null,firstActualTime:null}
        const eager=version===3 && name==='control' && col==='probe_ternary_both_arms'
        if(eager)Object.assign(metric,{basis:'v3 documented eager branches',v5ReferenceDifferences:0,
          rule:'https://www.tradingview.com/pine-script-docs/v4/release-notes/'})
        for(const [i,row] of rows.entries()){
          const time=bars[i].time,recorded=Number(row[expectedIndex])
          const expected=eager?eagerBranch(bars,i):recorded
          if(eager && !(Number.isNaN(expected)&&Number.isNaN(recorded) || near(expected,recorded)))metric.v5ReferenceDifferences++
          const raw=version===5?logged.rows.get(time)?.[loggedIndex]:null
          const point=version===5?{time,value:raw===undefined?undefined:raw==='NaN'?null:Number(raw)}:run.plots?.[col]?.[i]
          if(Number.isFinite(expected))metric.firstReferenceTime??=time
          if(Number.isFinite(point?.value))metric.firstActualTime??=time
          metric.compared++
          if(point?.time===time && (Number.isNaN(expected)&&point.value===null ||
            near(point.value,expected)))continue
          metric.differences++
          metric.first??={time,expected:Number.isNaN(expected)?null:expected,actual:point?.value??null,present:point?.value!==undefined}
        }
      }
      captures.push({version,referenceVersion:5,script,reference,source_sha256:sha(source),reference_sha256:sha(text),
        status:run.status,message:run.message,bars:rows.length,properties:props,...(version===5&&{loggedBars:logged.rows.size}),checks})
    }
    const fields=captures.flatMap(c=>Object.values(c.checks))
    const nativeLegacy=await replayNativeLegacy(page)
    const nativeMonthly=await replayNativeMonthly(page)
    const report={runtime_sha256,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      comparisons:fields.reduce((n,f)=>n+f.compared,0),differences:fields.reduce((n,f)=>n+f.differences,0),captures,
      nativeLegacy,nativeMonthly,rejectedV1Loops,loopVersionReference:'https://www.tradingview.com/pine-script-docs/v3/language/expressions-declarations-and-statements/#for-statement'}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    for(const c of captures)console.log(c.script,c.status,c.message??'',Object.entries(c.checks).filter(([,m])=>m.differences).map(([k,m])=>k+'='+m.differences).join(','))
    console.log(report.comparisons,report.differences,nativeLegacy.comparisons,nativeLegacy.differences,
      nativeMonthly.comparisons,nativeMonthly.differences)
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('legacy',report,runtime_sha256)
  })
}
main().catch(e=>{console.error(e);process.exitCode=1})
